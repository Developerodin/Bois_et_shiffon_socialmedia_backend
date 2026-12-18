import sharp from "sharp";
import { ProviderError } from "@/server/integrations/providers";
import { PublishRefused, type PostPayload, type Published } from "@/server/integrations/publishers"; // used only inside calls: the import cycle is safe
import { X_API } from "@/server/integrations/x-api";
import { ReconnectNeeded } from "@/server/services/reconnect-needed";
import { xLinks } from "@/server/services/x-spend";
import { MediaTooLarge } from "@/server/storage/media";
import { CAPTION_LIMITS, postedLength, X_PAUSED } from "@/shared";

/**
 * Posts to an X account: text alone, or with 1 to 4 pictures. From docs.x.com (2026-12-18), not checked on a real account.
 *
 * Nothing is public before the one POST /tweets, so every failure up to there is a PublishRefused ("Nothing was posted").
 * That call carries an Idempotency-Key, which X calls best effort: an answer that says nothing sure (408, 409, 5xx, no
 * answer, no id) is a plain ProviderError, a person checks the account, and it is never sent again. Only a 401 is: it
 * says the post wasn't taken, so the login is renewed and the post sent once more. X's reason for refusing a post is
 * shown to the person, cut short; the rest is in our words.
 */

/** X's limit per picture. */
export const X_MAX_PICTURE_BYTES = 5 * 1024 * 1024;
const CALL_TIMEOUT_MS = 30_000;

/** Problem types (the last part of `type`) that stop every client's posts: our credits, our spending limit, our app's access. Their status isn't documented. */
const OURS = ["credits-depleted", "spend-cap-reached", "usage-capped", "client-forbidden"];

type Answer = { status: number; body: unknown };

/** One call. Any answer comes back as it is, a redirect is refused, and no answer throws. */
async function ask(path: string, token: string, init: RequestInit): Promise<Answer> {
  const res = await fetch(`${X_API}${path}`, { ...init, headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${token}` }, redirect: "error", signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
  return { status: res.status, body: await res.json().catch(() => null) };
}

/** What X says went wrong: its problem type's name and its words, from the answer or the first of its `errors`. */
function problemIn(body: unknown) {
  const b = (body ?? {}) as { type?: unknown; detail?: unknown; title?: unknown; message?: unknown; errors?: unknown };
  const nested = (Array.isArray(b.errors) ? b.errors[0] : null) as { type?: unknown; detail?: unknown; message?: unknown } | null;
  const name = (v: unknown) => /\/problems\/([a-z0-9-]+)\/?$/.exec(String(v ?? ""))?.[1];
  const said = [b.detail, nested?.detail, nested?.message, b.message, b.title].find((v): v is string => typeof v === "string" && v.trim() !== "") ?? "";
  return { type: name(b.type) ?? name(nested?.type) ?? null, said: said.replace(/https?:\/\/\S+/g, "…").replace(/\s+/g, " ").trim() };
}
const oursToFix = (a: Answer) => a.status === 402 || OURS.includes(problemIn(a.body).type ?? "");

/** Whether the account must be reconnected: its login isn't taken, or lacks a permission. */
export const xLoginRefused = (a: Answer) => a.status === 401 || problemIn(a.body).type === "missing-scopes";

/** X's refusal in our words, `what` being what it didn't take. */
function refusal(what: string, a: Answer): PublishRefused {
  const { type, said } = problemIn(a.body);
  console.warn("[x] refused", what, a.status, type, said.slice(0, 200));
  const none = (why: string, code?: string) => new PublishRefused(`Nothing was posted. ${why}`, a, code);
  if (oursToFix(a)) return none(X_PAUSED, "x.paused");
  if (xLoginRefused(a)) return none("X no longer accepts this account's login. Reconnect it, then publish again.");
  if (a.status === 429) return none("X asked us to slow down. Try again later.");
  return none(said ? `X says: ${said.length > 150 ? `${said.slice(0, 149)}…` : said}` : `X didn't take ${what} (${a.status}).`);
}

/** An unseen link's 23 characters at X, less the shortest one's own: the most our count can be short of X's per link. */
const LINK_SHORT = 20;
/** What may be behind X refusing a text without naming a reason, whatever we hold about the account (its X Premium may have ended since); else null. */
function lengthHint(text: string): string | null {
  const ours = postedLength("X_POST", text);
  if (ours > CAPTION_LIMITS.xMax) return "Over 280 characters may need X Premium. Shorten it to 280 or less, or upgrade.";
  return ours + xLinks(text) * LINK_SHORT > CAPTION_LIMITS.xMax ? "X may count this text as over 280 characters, as links count for more. Shorten it." : null;
}

async function uploadPicture(read: () => Promise<Uint8Array>, n: number, send: (run: (token: string) => Promise<Answer>) => Promise<Answer>): Promise<string> {
  const bytes = await read().catch((e) => {
    throw new PublishRefused(e instanceof MediaTooLarge ? `Nothing was posted: picture ${n} is too large for X (5 MB at most). Use a smaller one.` : `Nothing was posted: picture ${n} couldn't be read from storage. Try again.`);
  });
  const format = (await sharp(bytes, { limitInputPixels: false }).metadata().catch(() => null))?.format ?? "";
  if (!["jpeg", "png"].includes(format)) throw new PublishRefused(`Nothing was posted: picture ${n} isn't a picture X takes (JPG or PNG).`);
  const res = await send((token) => {
    const form = new FormData();
    form.set("media_category", "tweet_image");
    form.set("media", new Blob([bytes as BlobPart], { type: `image/${format}` }), `picture.${format === "png" ? "png" : "jpg"}`);
    return ask("/media/upload", token, { method: "POST", body: form });
  });
  if (res.status >= 300) throw refusal(`picture ${n}`, res);
  const id = (res.body as { data?: { id?: unknown } } | null)?.data?.id;
  if (typeof id !== "string" || !/^\d+$/.test(id)) throw new PublishRefused(`Nothing was posted: X's answer for picture ${n} wasn't one we can use. Try again.`);
  return id;
}

export async function postToX(p: PostPayload, account: { id: string; token: string }): Promise<Published> {
  const { attemptId, madeWithAi, renew } = p.x!;
  const pictures = p.pictures ?? [];
  // Never a post without the pictures that were approved with it.
  if (pictures.length !== p.imageUrls.length) throw new PublishRefused("Nothing was posted: the post's pictures couldn't be read from storage. Try again.");
  let token = account.token;
  /** One renewal per refused access, for all pictures together: its outcome, a failure too, is every waiting call's. */
  const renewals = new Map<string, Promise<string>>();
  /** A call, and once more with a renewed login when X refuses the one it was made with. */
  const send = async (run: (token: string, again: boolean) => Promise<Answer>): Promise<Answer> => {
    const used = token;
    const first = await run(used, false);
    if (first.status !== 401) return first;
    const renewal = renewals.get(used) ?? renew(used);
    renewals.set(used, renewal);
    const next = await renewal.catch((e) => {
      throw e instanceof ReconnectNeeded ? refusal("the login", first) : new PublishRefused("Nothing was posted: the account's access couldn't be renewed just now. Try again.");
    });
    if (token === used) token = next;
    return run(next, true);
  };

  // Together, and all of them finish before one failure counts: no upload is left running behind it.
  const made = await Promise.allSettled(pictures.map((read, i) => uploadPicture(read, i + 1, send)));
  const failed = made.flatMap((r) => (r.status === "rejected" ? [r.reason as unknown] : []));
  if (failed.length) {
    const refused = failed.filter((e): e is PublishRefused => e instanceof PublishRefused);
    // What stops every post first: the login, then our side.
    throw refused.find((e) => e.answer && xLoginRefused(e.answer)) ?? refused.find((e) => e.code) ?? refused[0] ?? new PublishRefused("Nothing was posted: X didn't answer while the pictures were sent. Try again.");
  }
  const ids = made.map((r) => (r as PromiseFulfilledResult<string>).value);
  const body = JSON.stringify({ text: p.text, ...(ids.length && { media: { media_ids: ids }, made_with_ai: madeWithAi }) });

  const res = await send(async (t, again) => {
    await p.beforePublish?.();
    // Another key the second time: X could answer the first one's again, the 401.
    return ask("/tweets", t, { method: "POST", headers: { "content-type": "application/json", "idempotency-key": again ? `${attemptId}-2` : attemptId }, body })
      .catch(() => { throw new ProviderError("X didn't answer"); });
  });
  if (res.status >= 300) {
    const { type, said } = problemIn(res.body);
    if (!oursToFix(res) && (res.status < 400 || res.status === 408 || res.status === 409 || res.status >= 500 || type === "idempotency-conflict")) throw new ProviderError(`X answered ${res.status}`);
    if (res.status === 403 && /duplicate/i.test(said)) throw new PublishRefused("X says this is already posted. Check the account", res);
    const refused = refusal("the post", res);
    // X documents no type for a text that is too long, and uses the same bare 403 for other things: its own words stand,
    // with what may be behind them. Nothing is concluded about the account.
    const hint = res.status === 403 && type === null ? lengthHint(p.text) : null;
    throw hint ? new PublishRefused(`${refused.message}${/[.…!?]$/.test(refused.message) ? "" : "."} ${hint}`, res, "x.mayBeTooLong") : refused;
  }
  const id = (res.body as { data?: { id?: unknown } } | null)?.data?.id;
  if (typeof id !== "string" || !/^\d+$/.test(id)) throw new ProviderError("X didn't name the post");
  return { externalId: id, externalUrl: `https://x.com/i/status/${id}` };
}
