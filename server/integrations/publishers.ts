import type { ContentChannel, IntegrationProvider } from "@prisma/client";
import { classify as graphRefusal } from "@/server/data/post-metrics";
import { pinterestApi } from "@/server/integrations/pinterest-api";
import { isMetaProvider, META_APP_INACTIVE, META_APP_REFUSED, PINTEREST_TRIAL, type RefusalKind } from "@/shared/publish-refusal";
import { CHANNEL_SPEC } from "@/shared/channel-spec";
import { GRAPH, IG_GRAPH as IG, ProviderError, THREADS_GRAPH as THREADS } from "@/server/integrations/providers";
import { postToPage } from "@/server/integrations/linkedin";
import { postToX, xLoginRefused } from "@/server/integrations/x";
import { uploadVideo, type YouTubeUpload } from "@/server/integrations/youtube";

/** Pinterest's posted fields (CHANNEL_SPEC): their caps. */
const PIN = CHANNEL_SPEC.PINTEREST_PIN;

/**
 * One call per platform that turns an approved post into a live one. Graph / Threads v1.0 /
 * Pinterest v5. A thrown PublishRefused means the platform said no (safe to fix and retry); any
 * other error (timeout, 5xx, network) means we don't know whether it posted.
 */
export type PostPayload = {
  /** The post's channel, where one network posts several (Facebook refuses the ones it can't post yet by it). */
  channel?: ContentChannel;
  text: string; // caption + hashtags
  title: string; // Pinterest title
  altText: string;
  link: string | null; // brand website for Pins
  imageUrl: string | null; // the first image
  imageUrls: string[]; // all images (carousels, a Facebook or Threads post or a Pin with several)
  /** LinkedIn and X take the pictures' bytes: a reader of each from our storage, in order (never a link). */
  pictures?: (() => Promise<Uint8Array>)[];
  videoUrl: string | null; // Reels
  boardId: string | null;
  /** An Instagram story: one container per frame (see the INSTAGRAM publisher). */
  story?: StoryPayload;
  /** A YouTube video: its settings and a reader for the file in our storage (see server/integrations/youtube.ts). */
  youtube?: YouTubeUpload;
  /** An X post: its attempt (the Idempotency-Key), the "Made with AI" label, whether the
   * account has X Premium as far as we know, and a new access for one X just refused. */
  x?: { attemptId: string; madeWithAi: boolean; renew: (refused: string) => Promise<string> };
  /**
   * Awaited immediately before the platform's final, irreversible call (media_publish, threads_publish, the Page post,
   * the Pin). If it throws, nothing is sent. Not used for stories, which check per frame (onPublishing). YouTube awaits
   * it before every chunk of its upload (the last chunk is the irreversible one).
   */
  beforePublish?: () => Promise<void>;
};
/**
 * `frames`: every frame of the story, links signed just before the call; `skip`: frames already posted (their url may
 * be empty). `onPublishing(i)` is awaited before frame i's media_publish (if it throws, nothing is sent for i);
 * `onPublished(i, id)` right after it.
 */
export type StoryPayload = {
  frames: { url: string; kind: "photo" | "video" }[];
  skip: number[];
  onPublishing(i: number): Promise<void>;
  onPublished(i: number, mediaId: string): Promise<void>;
};
export type Published = { externalId: string; externalUrl: string | null };

export class PublishRefused extends Error {
  /**
   * The platform's own answer (HTTP status, JSON body) when the refusal is one; read by refusalKind, never shown. `code`:
   * the attempt's errorCode, for a refusal that is no RefusalKind.
   */
  constructor(message: string, readonly answer?: { status: number; body: unknown }, readonly code?: string) {
    super(message);
  }
}

/**
 * What a refusal asks of a person beyond fixing the post (shared/publish-refusal.ts words each), or null, from the
 * platform's answer. Facebook, Instagram, Threads: Meta's own wording first ("App not active": app-inactive; "Cannot
 * call API for app X on behalf of user Y": app-access), then Graph's token errors (post-metrics' classify: 190, 102,
 * HTTP 401, the rule analytics and ads use): expired. Never by error code alone: Graph types most errors OAuthException
 * and 200–299 is its general permission family (a per-post refusal); marking the account for reconnect stops every
 * post booked on it. Pinterest: a 403 about Trial access.
 */
export function refusalKind(provider: IntegrationProvider, e: unknown): RefusalKind | null {
  if (!(e instanceof PublishRefused) || !e.answer) return null;
  const { status, body } = e.answer;
  if (provider === "PINTEREST") {
    const message = String((body as { message?: unknown } | null)?.message ?? "");
    return status === 403 && PINTEREST_TRIAL.test(message) ? "pinterest-trial" : null;
  }
  if (provider === "LINKEDIN") return status === 401 ? "expired" : null; // linkedin.ts words the rest
  if (provider === "X") return xLoginRefused(e.answer) ? "expired" : null; // x.ts words the rest
  if (!isMetaProvider(provider)) return null;
  const message = String((body as { error?: { message?: unknown } } | null)?.error?.message ?? "");
  if (META_APP_INACTIVE.test(message)) return "app-inactive";
  if (META_APP_REFUSED.test(message)) return "app-access";
  return graphRefusal(status, body) === "reconnect" ? "expired" : null;
}

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  // A caller's signal (an overall deadline) cuts the call short too; 30 s is the most any one call waits.
  const timeout = AbortSignal.timeout(30_000);
  const res = await fetch(url, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout });
  const body = (await res.json().catch(() => ({}))) as T & { error?: { message?: string }; message?: string };
  if (res.status >= 400 && res.status < 500) {
    throw new PublishRefused(`${res.status} ${body.error?.message ?? body.message ?? "refused"}`.slice(0, 300), { status: res.status, body });
  }
  if (!res.ok) throw new ProviderError(`${res.status} ${body.error?.message ?? body.message ?? "platform error"}`.slice(0, 300));
  return body;
}

const post = (url: string, params: Record<string, string>) =>
  call<{ id: string; post_id?: string }>(url, { method: "POST", body: new URLSearchParams(params) }); // post_id: Page /photos

/**
 * How long a reel may take to process (a 15-minute video needs far more than a photo), by the clock: one poll can take
 * 33 s, so a count of tries would not bound it. It must stay well under releaseState's 10 minutes (a post still going
 * out after that reads as "check the account") and the worker's stop_grace_period (docker-compose.yml). The job's lease
 * is renewed while it runs (holdLease).
 * Ceiling: a host that cuts requests short (jobs/run's maxDuration, 300 s, on Vercel) ends the job first.
 */
const REEL_WAIT_MS = 5 * 60_000;

/**
 * Containers (Instagram, Threads) process asynchronously; publish only once they are FINISHED. `withinMs`: wait that
 * long by the clock instead of a number of tries; it cuts off the poll in flight too.
 */
async function waitForContainer(url: string, field: "status_code" | "status", { tries = 10, withinMs }: { tries?: number; withinMs?: number } = {}) {
  const deadline = new AbortController();
  const timer = withinMs === undefined ? undefined : setTimeout(() => deadline.abort(), withinMs);
  try {
    for (let i = 0; (withinMs !== undefined || i < tries) && !deadline.signal.aborted; i++) {
      // Nothing is live until media_publish/threads_publish, so even a 5xx here is a safe "not posted".
      const s = await call<Record<string, string>>(url.replace("FIELD", field), { signal: deadline.signal }).catch((e) => {
        if (deadline.signal.aborted) return null;
        throw e instanceof PublishRefused ? e : new PublishRefused(`The platform didn't confirm the upload (${e instanceof Error ? e.message : "error"}). Nothing was posted. Try again.`);
      });
      if (!s) break;
      if (s[field] === "FINISHED") return;
      if (s[field] === "ERROR" || s[field] === "EXPIRED") throw new PublishRefused(`The platform couldn't process this post (${s[field]})`);
      await new Promise((r) => setTimeout(r, 3000));
    }
  } finally {
    clearTimeout(timer);
  }
  // Nothing was published yet (publish is the next call), so this is a safe failure.
  throw new PublishRefused("The platform took too long to process the post. Try again.");
}

/** What Facebook made. An OK answer without an id (cut short, or empty) is unclear: a person checks the account. */
function facebookPost(res: { id?: string; post_id?: string }): Published {
  if (!res.id) throw new ProviderError("Facebook didn't name the post");
  return { externalId: res.post_id ?? res.id, externalUrl: `https://www.facebook.com/${res.id}` };
}

export const PUBLISHERS: Partial<
  Record<IntegrationProvider, (p: PostPayload, account: { id: string; token: string }) => Promise<Published>>
> = {
  X: postToX,
  async META(p, { id, token }) {
    // By channel, not by its video or frames: a Reel whose video is missing would go out as plain text. channelsOff stops both
    // before this; this is the second lock. Until a Reel can be posted, one booked where Reels are switched on
    // (FACEBOOK_REELS_ENABLED) stops here too: the code that posts a Reel replaces this stop for FACEBOOK_REEL.
    if (p.story || p.channel === "FACEBOOK_REEL" || p.channel === "FACEBOOK_STORY") throw new PublishRefused("Facebook Reels and stories can't be posted from here yet. Nothing was posted.");
    if (p.imageUrls.length > 1) {
      // Every photo is uploaded unpublished, together (each call waits 30 s at most, so all of them do), then one feed
      // post names them in order. Nothing is public before that post, so any error here, even a timeout or a 5xx, means
      // nothing was posted. allSettled: no upload is left running after a failure. Photos left over from a failure stay
      // unpublished and Facebook deletes them after about a day.
      const made = await Promise.allSettled(p.imageUrls.map(async (url, i) => {
        // "Nothing was posted" first: the stored message is cut at 300 characters, and Meta's own can be that long.
        const why = (e: string) => `Nothing was posted: Facebook didn't take picture ${i + 1} (${e}).`;
        const photo = await post(`${GRAPH}/${id}/photos`, { url, published: "false", access_token: token })
          .catch((e) => { throw new PublishRefused(why(e instanceof Error ? e.message : "error"), e instanceof PublishRefused ? e.answer : undefined); });
        if (!photo.id) throw new PublishRefused(why("no photo id"));
        return photo.id;
      }));
      const failed = made.flatMap((r) => (r.status === "rejected" ? [r.reason as PublishRefused] : []));
      // The account's fault first (an expired token stops every post), then Facebook's own answer, then a timeout.
      if (failed.length) throw failed.find((e) => refusalKind("META", e)) ?? failed.find((e) => e.answer) ?? failed[0]!;
      const attached = made.map((r, i) => [`attached_media[${i}]`, JSON.stringify({ media_fbid: (r as PromiseFulfilledResult<string>).value })]);
      await p.beforePublish?.();
      const res = await post(`${GRAPH}/${id}/feed`, { message: p.text, ...Object.fromEntries(attached), access_token: token });
      return facebookPost(res);
    }
    await p.beforePublish?.();
    // A photo post answers with the photo id and the post id; keep the post id, which insights need (the link
    // still opens the photo). Posts published before this kept the photo id and get no insights: post-metrics'
    // hasFacebookPostId (no "_" in the id) skips them.
    const res = p.imageUrl
      ? await post(`${GRAPH}/${id}/photos`, { url: p.imageUrl, caption: p.text, access_token: token })
      : await post(`${GRAPH}/${id}/feed`, { message: p.text, access_token: token });
    return facebookPost(res);
  },

  async INSTAGRAM(p, { id, token }) {
    const ready = (cid: string, limit?: { tries?: number; withinMs?: number }) => waitForContainer(`${IG}/${cid}?fields=FIELD&access_token=${encodeURIComponent(token)}`, "status_code", limit);
    const permalink = (mediaId: string) => call<{ permalink?: string }>(`${IG}/${mediaId}?fields=permalink&access_token=${encodeURIComponent(token)}`).catch(() => ({ permalink: undefined }));
    if (p.story) {
      const { frames, skip, onPublishing, onPublished } = p.story;
      const todo = frames.map((_, i) => i).filter((i) => !skip.includes(i));
      // Phase 1: every container, waited for together (clips up to ~3 min). Nothing is public yet, so any error here,
      // even a 5xx, means nothing was posted. allSettled: no polling is left running after a failure.
      const made = await Promise.allSettled(todo.map(async (i) => {
        const f = frames[i];
        const c = await post(`${IG}/${id}/media`, { media_type: "STORIES", [f.kind === "video" ? "video_url" : "image_url"]: f.url, access_token: token });
        await ready(c.id, f.kind === "video" ? { tries: 60 } : undefined);
        return c.id;
      }));
      const failed = made.find((r): r is PromiseRejectedResult => r.status === "rejected");
      if (failed) {
        const e = failed.reason;
        throw e instanceof PublishRefused ? e : new PublishRefused(`The platform didn't take the frames (${e instanceof Error ? e.message : "error"}). Nothing was posted. Try again.`);
      }
      const containers = made.map((r) => (r as PromiseFulfilledResult<string>).value);
      // Phase 2: publish in order, recording each frame before and after its call.
      let first: string | null = null;
      for (const [n, i] of todo.entries()) {
        await onPublishing(i);
        const res = await post(`${IG}/${id}/media_publish`, { creation_id: containers[n], access_token: token });
        first ??= res.id;
        await onPublished(i, res.id);
      }
      if (!first) throw new PublishRefused("There were no frames left to post");
      return { externalId: first, externalUrl: (await permalink(first)).permalink ?? null };
    }
    let c: { id: string };
    if (p.videoUrl) {
      // Reels: video processing takes longer (REEL_WAIT_MS).
      c = await post(`${IG}/${id}/media`, { media_type: "REELS", video_url: p.videoUrl, caption: p.text, share_to_feed: "true", access_token: token });
      await ready(c.id, { withinMs: REEL_WAIT_MS });
    } else if (p.imageUrls.length > 1) {
      const children: string[] = [];
      for (const url of p.imageUrls) {
        const child = await post(`${IG}/${id}/media`, { image_url: url, is_carousel_item: "true", alt_text: p.altText, access_token: token });
        await ready(child.id);
        children.push(child.id);
      }
      c = await post(`${IG}/${id}/media`, { media_type: "CAROUSEL", children: children.join(","), caption: p.text, access_token: token });
      await ready(c.id);
    } else {
      c = await post(`${IG}/${id}/media`, { image_url: p.imageUrl!, caption: p.text, alt_text: p.altText, access_token: token });
      await ready(c.id);
    }
    await p.beforePublish?.();
    const res = await post(`${IG}/${id}/media_publish`, { creation_id: c.id, access_token: token });
    const link = await call<{ permalink?: string }>(`${IG}/${res.id}?fields=permalink&access_token=${encodeURIComponent(token)}`).catch(() => ({ permalink: undefined }));
    return { externalId: res.id, externalUrl: link.permalink ?? null };
  },

  async THREADS(p, { id, token }) {
    const ready = (cid: string) => waitForContainer(`${THREADS}/${cid}?fields=FIELD&access_token=${encodeURIComponent(token)}`, "status");
    // Nothing is public before threads_publish, so any error up to there, even a timeout or a 5xx, means nothing was posted.
    const unposted = (e: unknown): never => {
      throw e instanceof PublishRefused ? e : new PublishRefused(`Nothing was posted: Threads didn't take it (${e instanceof Error ? e.message : "error"}). Try again.`);
    };
    let children: string[] = [];
    if (p.imageUrls.length > 1) {
      // Together, as Facebook's. allSettled: no upload is left running after a failure.
      const made = await Promise.allSettled(p.imageUrls.map(async (url) => {
        const child = await post(`${THREADS}/${id}/threads`, { media_type: "IMAGE", image_url: url, is_carousel_item: "true", alt_text: p.altText, access_token: token });
        await ready(child.id);
        return child.id;
      }));
      const failed = made.find((r) => r.status === "rejected");
      if (failed) unposted(failed.reason);
      children = made.map((r) => (r as PromiseFulfilledResult<string>).value);
    }
    const c = await post(`${THREADS}/${id}/threads`, {
      ...(children.length ? { media_type: "CAROUSEL", children: children.join(",") } : p.imageUrl ? { media_type: "IMAGE", image_url: p.imageUrl, alt_text: p.altText } : { media_type: "TEXT" }),
      text: p.text,
      access_token: token,
    }).catch(unposted);
    await ready(c.id);
    await p.beforePublish?.();
    const res = await post(`${THREADS}/${id}/threads_publish`, { creation_id: c.id, access_token: token });
    const link = await call<{ permalink?: string }>(`${THREADS}/${res.id}?fields=permalink&access_token=${encodeURIComponent(token)}`).catch(() => ({ permalink: undefined }));
    return { externalId: res.id, externalUrl: link.permalink ?? null };
  },

  async YOUTUBE(p, { token }) {
    if (!p.youtube) throw new PublishRefused("This post has no video to upload. Nothing was posted.");
    return uploadVideo(p.youtube, token, p.beforePublish);
  },

  LINKEDIN: postToPage,

  async PINTEREST(p, { token }) {
    // Resolved before beforePublish: a bad PINTEREST_API_BASE is a refusal with nothing sent, never "unknown".
    let api: string;
    try {
      api = pinterestApi();
    } catch (e) {
      throw new PublishRefused(`${e instanceof Error ? e.message : "Bad Pinterest setting"}. Nothing was posted.`);
    }
    await p.beforePublish?.();
    const res = await call<{ id: string }>(`${api}/pins`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        board_id: p.boardId,
        // Scheduling refuses longer ones (CHANNEL_SPEC); the caps here only keep an older booking inside Pinterest's.
        title: p.title.slice(0, PIN.fields.pinTitle),
        description: p.text.slice(0, PIN.text.max!),
        alt_text: p.altText.slice(0, PIN.fields.altText),
        ...(p.link ? { link: p.link } : {}),
        media_source: p.imageUrls.length > 1 ? { source_type: "multiple_image_urls", items: p.imageUrls.map((url) => ({ url })) } : { source_type: "image_url", url: p.imageUrl },
      }),
    });
    return { externalId: res.id, externalUrl: `https://www.pinterest.com/pin/${res.id}/` };
  },
};

/** At most this many pages of boards. Pinterest's sandbox can answer an empty page with a bookmark while boards exist. */
const BOARD_PAGES = 5;
/** All pages together get this long, so the post page never waits on Pinterest for more than about 20 s. */
const BOARDS_DEADLINE_MS = 20_000;

/**
 * The account's boards. When the deadline is hit, the boards loaded so far are returned; with none loaded yet it
 * throws (the post page shows "couldn't load"). A refusal on any page throws as before.
 */
export async function pinterestBoards(token: string, deadlineMs = BOARDS_DEADLINE_MS) {
  const api = pinterestApi();
  const deadline = AbortSignal.timeout(deadlineMs);
  const boards: { id: string; name: string }[] = [];
  let bookmark: string | null | undefined;
  try {
    for (let page = 0; page < BOARD_PAGES; page++) {
      const q = new URLSearchParams({ page_size: "100", ...(bookmark ? { bookmark } : {}) });
      const res = await call<{ items?: { id: string; name: string }[]; bookmark?: string | null }>(`${api}/boards?${q}`, {
        headers: { authorization: `Bearer ${token}` },
        signal: deadline,
      });
      boards.push(...(res.items ?? []).map((b) => ({ id: b.id, name: b.name })));
      bookmark = res.bookmark;
      if (!bookmark || deadline.aborted) break;
    }
  } catch (e) {
    if (!deadline.aborted || !boards.length) throw e;
  }
  return boards;
}

/** A new board on the account (POST /boards). A 4xx is a PublishRefused carrying Pinterest's own message. */
export async function createPinterestBoard(token: string, board: { name: string; privacy: "PUBLIC" | "SECRET" }) {
  const res = await call<{ id: string; name?: string }>(`${pinterestApi()}/boards`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ name: board.name, privacy: board.privacy }),
  });
  return { id: res.id, name: res.name ?? board.name };
}

/** The account's rolling 24 h API publishing limit (stories count toward it). A 4xx is a PublishRefused. */
export async function instagramPublishingLimit(account: { id: string; token: string }) {
  const res = await call<{ data?: { config?: { quota_total?: number; quota_duration?: number }; quota_usage?: number }[] }>(
    `${IG}/${account.id}/content_publishing_limit?fields=config,quota_usage&access_token=${encodeURIComponent(account.token)}`,
  );
  const d = res.data?.[0];
  if (typeof d?.config?.quota_total !== "number" || typeof d.quota_usage !== "number") throw new ProviderError("Instagram didn't say how much of its daily limit is left");
  return { config: { quota_total: d.config.quota_total, quota_duration: d.config.quota_duration ?? 86_400 }, quota_usage: d.quota_usage };
}

/** A media's permalink (a story's stops working after 24 h). */
export async function instagramPermalink(mediaId: string, account: { token: string }) {
  const res = await call<{ permalink?: string }>(`${IG}/${mediaId}?fields=permalink&access_token=${encodeURIComponent(account.token)}`);
  return res.permalink ?? null;
}
