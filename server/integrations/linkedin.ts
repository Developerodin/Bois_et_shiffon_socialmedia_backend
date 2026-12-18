import sharp from "sharp";
import { LINKEDIN_REST, linkedinHeaders } from "@/server/integrations/linkedin-api";
import { ProviderError } from "@/server/integrations/providers";
import { PublishRefused, type PostPayload, type Published } from "@/server/integrations/publishers"; // used only inside calls: the import cycle is safe
import { MediaTooLarge } from "@/server/storage/media";
import { hashtagSpans } from "@/shared";

/**
 * Posts to a LinkedIn company Page (Posts and Images APIs): text alone, or with 1 to 20 pictures.
 *
 * Nothing is public before the one POST /posts, so every failure up to there, even a timeout or a 5xx, is a
 * PublishRefused ("Nothing was posted"). LinkedIn documents no idempotency for that call, so one whose answer says
 * nothing sure (408, 409, 5xx, no answer, no id) is a plain ProviderError: a person checks the Page, and it is never
 * sent again. LinkedIn's own words go to the log only.
 *
 * Calls for 10 pictures, besides the uploads themselves: 10 starts, 1 or 2 status reads (one for all of them) and the
 * post, of the 100 a day LinkedIn gives one member in its Development tier. A picture that is never ready costs at most 7
 * reads (WAIT): 17 calls and no post. Asking about each picture alone would use the day up in a few posts.
 */

/** LinkedIn's "little text format" reserves these: each is sent with a backslash. */
const RESERVED = /[\\|{}@[\]()<>#*_~]/g;
const escaped = (text: string) => text.replace(RESERVED, "\\$&");
/** What LinkedIn takes as a tag's word. The rest of one of ours (an emoji) follows it as text; "#1" is no tag there. */
const TAG_WORD = /^[\p{L}\p{M}\p{N}_]+/u;

/**
 * The posted text as LinkedIn wants it, in one pass so nothing is escaped twice. Hashtags (found as the counters find
 * them: never inside a link) go as its template, whose ends are clear whatever follows. Only here: the preview, the
 * counters and the copied text keep the words as typed.
 */
export function commentary(text: string): string {
  let out = "";
  let at = 0;
  for (const [start, end] of hashtagSpans(text)) {
    const word = TAG_WORD.exec(text.slice(start + 1, end))?.[0];
    if (!word || !/\p{L}/u.test(word)) continue;
    out += `${escaped(text.slice(at, start))}{hashtag|\\#|${escaped(word)}}`;
    at = start + 1 + word.length;
  }
  return out + escaped(text.slice(at));
}

/** LinkedIn's limit per picture (Images API). */
const MAX_PIXELS = 36_152_320;
/** The most bytes read for one picture; three are held at once. Uploads here take 4 MB, generated pictures can be larger. */
export const MAX_PICTURE_BYTES = 20 * 1024 * 1024;
const AT_ONCE = 3;
const CALL_TIMEOUT_MS = 30_000;
/**
 * The wait before each status read doubles up to `maxMs`: 2, 4, 8, 16, 32, 60 and 60 seconds, so 7 reads in `totalMs`.
 * `totalMs`: the most everything before the post may take. It stays well under releaseState's 10 minutes (as
 * REEL_WAIT_MS) and the worker's stop_grace_period (docker-compose.yml). A field so the tests can zero the waits.
 */
export const WAIT = { firstMs: 2_000, maxMs: 60_000, totalMs: 4 * 60_000 };

const UPLOAD_HOSTS = ["www.linkedin.com", "api.linkedin.com"];
/** The upload address LinkedIn gave, only when it is LinkedIn's own: the login is sent with the picture. Never logged (it is signed). */
export function uploadAddress(raw: unknown): string | null {
  let u: URL;
  try {
    u = new URL(String(raw));
  } catch {
    return null;
  }
  return u.protocol === "https:" && !u.username && !u.password && !u.port && UPLOAD_HOSTS.includes(u.hostname) ? u.href : null;
}

type Answer = { status: number; body: unknown; id: string | null };

/** One call. Any answer comes back as it is, a redirect is refused, and no answer throws. */
async function ask(url: string, init: RequestInit, signal?: AbortSignal): Promise<Answer> {
  const timeout = AbortSignal.timeout(CALL_TIMEOUT_MS);
  const res = await fetch(url, { ...init, redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  return { status: res.status, body: await res.json().catch(() => null), id: res.headers.get("x-restli-id") };
}

/** LinkedIn's refusal in our words, `what` being what it didn't take; its own go to the log, without addresses. */
function refusal(what: string, { status, body }: Answer): PublishRefused {
  const b = (body ?? {}) as { message?: unknown; code?: unknown; serviceErrorCode?: unknown };
  const said = JSON.stringify(body ?? {});
  console.warn("[linkedin] refused", what, status, b.code ?? null, b.serviceErrorCode ?? null, String(b.message ?? "").replace(/https?:\/\/\S+/g, "…").slice(0, 200));
  const why =
    status === 401 ? "LinkedIn no longer accepts this account's login. Reconnect it, then publish again."
    // Both causes answer ACCESS_DENIED, so the account isn't marked for reconnect: our own app can be the cause.
    : status === 403 ? "LinkedIn doesn't let this login post to the Page. The person who connected it may have lost their role there, or our LinkedIn app lacks a permission."
    : status === 429 ? "LinkedIn's daily limit is reached. Try again tomorrow."
    : status === 426 || /"[A-Z_]*VERSION[A-Z_]*"/.test(said) ? "LinkedIn no longer takes the version our app uses. This is a problem on our side, not your account's."
    : said.includes("FIELD_LENGTH_TOO_LONG") ? "LinkedIn counts this text as too long. Shorten it, approve it, then publish again."
    : `LinkedIn didn't take ${what} (${status}).`;
  return new PublishRefused(`Nothing was posted: ${why}`, { status, body });
}

/** `n` pieces of work, three at a time. The first failure starts no more, and none is left running behind it. */
async function inThrees<T>(n: number, work: (i: number) => Promise<T>): Promise<T[]> {
  const out: T[] = [];
  const failed: unknown[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    while (next < n && !failed.length) {
      const i = next++;
      try {
        out[i] = await work(i);
      } catch (e) {
        failed.push(e);
      }
    }
  }));
  // The account's fault first: a login that ended stops every post.
  if (failed.length) throw failed.find((e) => e instanceof PublishRefused && e.answer?.status === 401) ?? failed[0];
  return out;
}

/** Rejects when `signal` does, whatever `work` (storage, a wait) is doing. */
const until = <T>(signal: AbortSignal, work: Promise<T>) =>
  new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });

/** Uploads the pictures and waits until LinkedIn has them all ready: their ids, in order. */
async function uploadPictures(pictures: (() => Promise<Uint8Array>)[], owner: string, token: string, signal: AbortSignal): Promise<string[]> {
  const read = (i: number) => until(signal, pictures[i]!()).catch((e) => {
    if (signal.aborted) throw e;
    if (e instanceof MediaTooLarge) throw new PublishRefused(`Nothing was posted: picture ${i + 1} is too large (${MAX_PICTURE_BYTES / 1024 / 1024} MB at most). Use a smaller one.`);
    throw new PublishRefused(`Nothing was posted: picture ${i + 1} couldn't be read from storage. Try again.`);
  });
  // Every picture is checked before LinkedIn is asked anything, then read again for its upload, so at most three are held.
  const types = await inThrees(pictures.length, async (i) => {
    const bytes = await read(i);
    const m = await sharp(bytes, { limitInputPixels: false }).metadata().catch(() => null);
    if (!m || !["jpeg", "png", "gif"].includes(m.format ?? "")) throw new PublishRefused(`Nothing was posted: picture ${i + 1} isn't a picture LinkedIn takes (JPG, PNG or GIF).`);
    if (m.width * m.height >= MAX_PIXELS) throw new PublishRefused(`Nothing was posted: picture ${i + 1} is too large for LinkedIn (36 million pixels at most). Use a smaller one.`);
    return `image/${m.format}`;
  });

  const json = { ...linkedinHeaders(token), "content-type": "application/json" };
  const ids = await inThrees(pictures.length, async (i) => {
    const what = `picture ${i + 1}`;
    const start = await ask(`${LINKEDIN_REST}/images?action=initializeUpload`, { method: "POST", headers: json, body: JSON.stringify({ initializeUploadRequest: { owner } }) }, signal);
    if (start.status >= 300) throw refusal(what, start);
    const { uploadUrl, image } = (start.body as { value?: { uploadUrl?: unknown; image?: unknown } } | null)?.value ?? {};
    const to = uploadAddress(uploadUrl);
    if (!to || typeof image !== "string" || !image.startsWith("urn:li:image:")) throw new PublishRefused(`Nothing was posted: LinkedIn's answer for ${what} wasn't one we can use. Try again.`);
    const sent = await ask(to, { method: "PUT", headers: { authorization: `Bearer ${token}`, "content-type": types[i]! }, body: (await read(i)) as BodyInit }, signal);
    if (sent.status >= 300) throw refusal(what, sent);
    return image;
  });

  for (let wait = WAIT.firstMs; ; wait = Math.min(wait * 2, WAIT.maxMs)) {
    await until(signal, new Promise((r) => setTimeout(r, wait)));
    const got = await ask(`${LINKEDIN_REST}/images?ids=List(${ids.map(encodeURIComponent).join(",")})`, { headers: linkedinHeaders(token) }, signal);
    if (got.status >= 300) throw refusal("the pictures", got);
    const results = (got.body as { results?: Record<string, { status?: string } | undefined> } | null)?.results ?? {};
    const bad = ids.findIndex((id) => results[id]?.status === "PROCESSING_FAILED");
    if (bad >= 0) throw new PublishRefused(`Nothing was posted: LinkedIn couldn't process picture ${bad + 1}. Use another one.`);
    if (ids.every((id) => results[id]?.status === "AVAILABLE")) return ids;
  }
}

export async function postToPage(p: PostPayload, account: { id: string; token: string }): Promise<Published> {
  const author = `urn:li:organization:${account.id}`;
  const pictures = p.pictures ?? [];
  // Never a post without the pictures that were approved with it.
  if (pictures.length !== p.imageUrls.length) throw new PublishRefused("Nothing was posted: the post's pictures couldn't be read from storage. Try again.");
  let images: string[] = [];
  if (pictures.length) {
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), WAIT.totalMs);
    try {
      images = await uploadPictures(pictures, author, account.token, deadline.signal);
    } catch (e) {
      if (e instanceof PublishRefused) throw e;
      throw new PublishRefused(deadline.signal.aborted
        ? "Nothing was posted: LinkedIn took too long with the pictures. Try again."
        : "Nothing was posted: LinkedIn didn't answer while the pictures were sent. Try again.");
    } finally {
      clearTimeout(timer);
    }
  }
  // No altText: CHANNEL_SPEC says LinkedIn gets none, so neither the editor nor the preview showed one to the approver.
  const content = images.length > 1 ? { multiImage: { images: images.map((id) => ({ id })) } } : images.length ? { media: { id: images[0] } } : null;
  const body = JSON.stringify({
    author,
    commentary: commentary(p.text),
    visibility: "PUBLIC",
    distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
    ...(content && { content }),
    lifecycleState: "PUBLISHED",
    isReshareDisabledByAuthor: false,
  });

  await p.beforePublish?.();
  const res = await ask(`${LINKEDIN_REST}/posts`, { method: "POST", headers: { ...linkedinHeaders(account.token), "content-type": "application/json" }, body })
    .catch(() => { throw new ProviderError("LinkedIn didn't answer"); });
  if (res.status === 408 || res.status === 409 || res.status >= 500) throw new ProviderError(`LinkedIn answered ${res.status}`);
  if (res.status >= 400) {
    // Not in LinkedIn's docs, but known: the same text posted twice.
    if (/duplicate/i.test(String((res.body as { message?: unknown } | null)?.message ?? ""))) throw new PublishRefused("LinkedIn says this same post is already on the Page, so it wasn't posted again. Check the Page.", res);
    throw refusal("the post", res);
  }
  if (!res.id) throw new ProviderError("LinkedIn didn't name the post");
  return { externalId: res.id, externalUrl: /^urn:li:(share|ugcPost):\d+$/.test(res.id) ? `https://www.linkedin.com/feed/update/${res.id}` : null };
}
