import { ProviderError } from "@/server/integrations/providers";
import { PublishRefused, type Published } from "@/server/integrations/publishers"; // used only inside calls: the import cycle is safe
import { ReconnectNeeded } from "@/server/services/reconnect-needed";
import { YOUTUBE_LIMITS, type YouTubePrivacy } from "@/shared";

/**
 * Uploads a video to YouTube (Data API v3 videos.insert, resumable protocol), read from our storage a chunk at a time.
 *
 * Until the upload's last byte is accepted no video exists on the channel, so every failure before that is a
 * PublishRefused ("nothing was posted", safe to try again), even a 5xx or a timeout. Only a last chunk whose answer we
 * never got is unknown: the session is asked once, and if it can't say, the error is a plain ProviderError, which
 * executePublication turns into PENDING_VERIFY (a person checks the channel).
 *
 * Unverified apps: Google long locked every video uploaded through videos.insert from an unverified API project
 * (created after 2020-07-28) to private, whatever privacyStatus asked, until the project passed the YouTube API
 * Services audit. On 2026-11-30 the videos.insert reference instead reads "Videos uploaded from unverified API
 * projects are not restricted to private viewing mode". Check the first live upload's privacy before relying on
 * either; if it comes back private, the audit is what lifts it.
 *
 * Quota (same page, 2026-11-30): 1 unit per insert in the "Video Uploads" bucket, 100 a day per project by default.
 */
export const CHUNK_BYTES = 8 * 1024 * 1024; // a multiple of 256 KiB, as the protocol requires; also our memory per upload
const START = "https://www.googleapis.com/upload/youtube/v3/videos";
const CHUNK_TIMEOUT_MS = 60_000; // under the minute of lease beforePublish insists on
const CALL_TIMEOUT_MS = 30_000;
/** Rounds without progress (YouTube keeps answering 308 at the same offset) before giving up. */
const MAX_STALLS = 3;
/**
 * Waits before asking again after a chunk got no answer or a 5xx, and before re-reading a chunk storage didn't give.
 * A 2 GB upload is ~240 chunks: one network blip mustn't throw away the rest. A field so the tests can zero it.
 */
export const RETRY = { waitsMs: [2_000, 5_000, 15_000] };
const sleep = (ms: number) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

export type YouTubeVideo = { bytes: number; contentType: string; read(start: number, end: number): Promise<Uint8Array<ArrayBuffer>> };
export type YouTubeUpload = {
  title: string;
  description: string;
  tags: string[];
  privacy: YouTubePrivacy;
  madeForKids: boolean;
  short: boolean;
  /** status.containsSyntheticMedia: the video shows an AI presenter or speaks with a cloned voice. */
  syntheticMedia: boolean;
  video: YouTubeVideo;
  /**
   * The resumable session: `save` keeps a new one before the first chunk (a job lost midway picks it up again);
   * `resumeFrom` goes on with a kept one instead of starting a new upload (so it can only make the one video).
   */
  session?: { save?: (url: string) => Promise<void>; resumeFrom?: string };
  /**
   * The account's access while the upload runs (executePublication's): `current` is asked before every chunk (it
   * refreshes a token near its expiry, so a long upload outlives the one it began with); `renew` forces a refresh
   * after a 401. Without it, the token given is used throughout and a 401 is final.
   */
  access?: YouTubeAccess;
};
export type YouTubeAccess = { current(): Promise<string>; renew(): Promise<string> };

type ApiError = { error?: { code?: number; message?: string; errors?: { reason?: string; message?: string }[] } };

const NOTHING = "Nothing was posted.";
const QUOTA = /^(quotaExceeded|dailyLimitExceeded|rateLimitExceeded|userRateLimitExceeded)$/;

/** A refusal in people's words; a 401 keeps its "401 " so executePublication marks the account for reconnect. */
async function refusal(res: Response): Promise<PublishRefused> {
  const body = (await res.json().catch(() => ({}))) as ApiError;
  const reason = body.error?.errors?.[0]?.reason ?? "";
  const message = (body.error?.message ?? "refused").slice(0, 200);
  if (res.status === 401) return new PublishRefused(`401 YouTube rejected the access (${message}). ${NOTHING}`);
  if (QUOTA.test(reason)) return new PublishRefused(`YouTube's daily upload allowance for this app is used up. ${NOTHING} Try again tomorrow.`);
  if (reason === "uploadLimitExceeded") return new PublishRefused(`This YouTube channel has reached its upload limit for today. ${NOTHING} Try again tomorrow.`);
  return new PublishRefused(`${res.status} YouTube refused the video (${reason ? `${reason}: ` : ""}${message}). ${NOTHING}`);
}

/** The session URL is a capability (whoever holds it can upload to the channel): only Google's, never logged or stored. */
function sessionUrl(location: string | null): string {
  let u: URL | null = null;
  try {
    u = location ? new URL(location) : null;
  } catch {
    u = null;
  }
  if (!u || u.protocol !== "https:" || !(u.hostname === "googleapis.com" || u.hostname.endsWith(".googleapis.com"))) {
    throw new PublishRefused(`YouTube didn't start the upload properly. ${NOTHING} Try again.`);
  }
  return u.href;
}

/** #Shorts helps YouTube file it; added at the end only when the post doesn't say it and it still fits 5000 bytes. */
function describe(u: YouTubeUpload) {
  if (!u.short || /#shorts\b/i.test(u.description)) return u.description;
  const withTag = `${u.description}\n\n#Shorts`;
  return new TextEncoder().encode(withTag).length <= YOUTUBE_LIMITS.descriptionBytesMax ? withTag : u.description;
}

/** The next byte YouTube wants, from a 308's Range header ("bytes=0-1234"); none kept yet = 0. */
const nextOffset = (res: Response) => {
  const m = /^bytes=0-(\d+)$/.exec(res.headers.get("range") ?? "");
  return m ? Number(m[1]) + 1 : 0;
};

const done = async (res: Response, short: boolean): Promise<Published> => {
  const body = (await res.json().catch(() => ({}))) as { id?: string };
  // It is up but we can't name it: a person finds it on the channel.
  if (!body.id) throw new ProviderError("YouTube took the video but didn't say its id");
  return { externalId: body.id, externalUrl: short ? `https://www.youtube.com/shorts/${body.id}` : `https://www.youtube.com/watch?v=${body.id}` };
};

/**
 * `keepGoing` is awaited before every chunk (executePublication's beforePublish: the attempt is still ours, the lease
 * has a minute left, and it keeps updatedAt fresh for releaseState's 10-minute rule). If it throws, nothing more is sent.
 */
export async function uploadVideo(u: YouTubeUpload, token: string, keepGoing?: () => Promise<void>): Promise<Published> {
  const total = u.video.bytes;
  if (!(total > 0)) throw new PublishRefused(`The video file is empty. ${NOTHING}`);
  // The token given (the caller has just read it) starts the upload, or asks a kept session how far it got; `current`
  // is asked before each chunk and `renew` after a 401. A refresh the platform refuses before a chunk is before that
  // chunk's bytes, so the video isn't complete: nothing was posted, and the access is gone (a 401 refusal, as authed's).
  // Any other failure (a database blip) proves nothing: the token in hand carries on, and a 401 to it gets authed's
  // forced refresh. (Never before a kept session is asked: it may be done.)
  let bearer = token;
  const refreshAccess = async () => {
    if (!u.access) return;
    try {
      bearer = await u.access.current();
    } catch (e) {
      if (e instanceof ReconnectNeeded) throw new PublishRefused(`401 YouTube rejected the access and it couldn't be renewed. ${NOTHING}`);
    }
  };
  /**
   * A call with the current token. A 401 gets one forced refresh and the same call again (a chunk is resent at the same
   * offset, which the protocol allows); a refresh the platform refuses (ReconnectNeeded), or a 401 to the fresh token,
   * is a 401 refusal (the account then needs reconnecting). No fresh token to be had (the refresh couldn't be made just
   * now, or failed some other way) proves nothing about the access: a plain refusal, the account left alone.
   */
  const authed = async (call: (auth: { authorization: string }) => Promise<Response>) => {
    const res = await call({ authorization: `Bearer ${bearer}` });
    if (res.status !== 401 || !u.access) return res;
    const old = bearer;
    try {
      bearer = await u.access.renew();
    } catch (e) {
      // Only a refresh Google refused means the access is gone; anything else (a database blip) proves nothing.
      if (e instanceof ReconnectNeeded) throw new PublishRefused(`401 YouTube rejected the access and it couldn't be renewed. ${NOTHING}`);
      bearer = old;
    }
    if (bearer === old) throw new PublishRefused(`YouTube turned the upload away and its access couldn't be refreshed just now. ${NOTHING} Try again.`);
    return call({ authorization: `Bearer ${bearer}` });
  };

  /** How far the session got: a finished upload's answer, or the next offset; null when it can't say. */
  const status = async (session: string): Promise<Response | number | null> => {
    try {
      const r = await authed((auth) => fetch(session, { method: "PUT", headers: { ...auth, "content-range": `bytes */${total}`, "content-length": "0" }, signal: AbortSignal.timeout(CALL_TIMEOUT_MS) }));
      if (r.status === 200 || r.status === 201) return r;
      if (r.status === 308) return nextOffset(r);
      return null;
    } catch {
      return null;
    }
  };
  /** status(), asked again after each wait while it can't say. */
  const statusPatiently = async (session: string) => {
    let s = await status(session);
    for (const ms of RETRY.waitsMs) {
      if (s !== null) break;
      await sleep(ms);
      s = await status(session);
    }
    return s;
  };

  let session: string;
  let offset = 0;
  if (u.session?.resumeFrom) {
    // Picked up again after a lost job: the kept session says how far it got, or that the video is already up.
    try {
      session = sessionUrl(u.session.resumeFrom);
    } catch {
      throw new ProviderError("The kept YouTube upload isn't a YouTube address, so it may or may not be on the channel");
    }
    const s = await statusPatiently(session);
    if (s instanceof Response) return done(s, u.short);
    if (s === null) throw new ProviderError("The YouTube upload that stopped midway can't be reached any more, so it may or may not be on the channel");
    offset = s;
  } else {
    session = await begin();
    await u.session?.save?.(session);
  }
  let stalls = 0;
  while (offset < total) {
    await keepGoing?.();
    await refreshAccess();
    const end = Math.min(offset + CHUNK_BYTES, total);
    const last = end === total;
    let chunk: Uint8Array<ArrayBuffer> | null = null;
    for (const ms of [0, ...RETRY.waitsMs]) {
      await sleep(ms);
      chunk = await u.video.read(offset, end).catch(() => null);
      if (chunk) break;
    }
    if (!chunk) throw new PublishRefused(`Couldn't read the video from storage. ${NOTHING} Try again.`);
    let res: Response | null = null;
    try {
      res = await authed((auth) => fetch(session, {
        method: "PUT",
        headers: { ...auth, "content-type": u.video.contentType, "content-range": `bytes ${offset}-${end - 1}/${total}`, "content-length": String(chunk!.length) },
        body: chunk,
        signal: AbortSignal.timeout(CHUNK_TIMEOUT_MS),
      }));
    } catch (e) {
      if (e instanceof PublishRefused) throw e; // the access, refused or not refreshable: nothing more is sent
      res = null; // no answer: asked below
    }
    if (res && (res.status === 200 || res.status === 201)) return done(res, u.short);
    if (res && res.status >= 400 && res.status < 500) throw await refusal(res);
    let next: number;
    if (res?.status === 308) next = nextOffset(res);
    else {
      // A 5xx or no answer: ask the session how far it got, patiently.
      const s = await statusPatiently(session);
      if (s instanceof Response) return done(s, u.short);
      if (s === null) {
        if (last) throw new ProviderError("YouTube didn't answer the end of the upload, so it may or may not be on the channel");
        throw new PublishRefused(`The upload to YouTube broke off. ${NOTHING} Try again.`);
      }
      next = s;
    }
    stalls = next > offset ? 0 : stalls + 1;
    if (stalls >= MAX_STALLS) throw new PublishRefused(`YouTube stopped taking the upload. ${NOTHING} Try again.`);
    offset = next;
  }
  // YouTube kept every byte but never answered with the video: ask once more.
  const s = await statusPatiently(session);
  if (s instanceof Response) return done(s, u.short);
  throw new ProviderError("YouTube has the whole file but didn't confirm the video");

  /** A new resumable session (nothing exists on the channel yet). */
  async function begin(): Promise<string> {
    let start: Response;
    try {
      start = await authed((auth) => fetch(`${START}?${new URLSearchParams({ uploadType: "resumable", part: "snippet,status" })}`, {
        method: "POST",
        headers: { ...auth, "content-type": "application/json; charset=UTF-8", "x-upload-content-length": String(total), "x-upload-content-type": u.video.contentType },
        body: JSON.stringify({
          snippet: { title: u.title, description: describe(u), tags: u.tags, categoryId: "22" }, // 22: People & Blogs, YouTube's default
          status: { privacyStatus: u.privacy, selfDeclaredMadeForKids: u.madeForKids, containsSyntheticMedia: u.syntheticMedia },
        }),
        signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      }));
    } catch (e) {
      if (e instanceof PublishRefused) throw e;
      throw new PublishRefused(`Couldn't reach YouTube (${e instanceof Error ? e.message : "network error"}). ${NOTHING} Try again.`);
    }
    if (start.status >= 400 && start.status < 500) throw await refusal(start);
    if (!start.ok) throw new PublishRefused(`YouTube didn't start the upload (${start.status}). ${NOTHING} Try again.`);
    return sessionUrl(start.headers.get("location"));
  }
}
