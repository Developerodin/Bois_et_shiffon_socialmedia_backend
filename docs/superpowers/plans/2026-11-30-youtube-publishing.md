# YouTube publishing: Shorts and videos

> **Review log:** written 2026-11-30 against server `main` 5df7a50 and web `main` 85f297f, on branch `youtube` in
> both (worktrees in Desktop/sma-yt). Four-lens review before Task 1 (folded in; see "Review changes" at the end), and
> again on the finished diff. No YouTube analytics in this slice (the owner's choice).

**Goal:** a brand connects its YouTube channel and publishes approved videos to it, now or scheduled, as a Short or a
normal video. The video is a Studio reel's rendered MP4 or an MP4 the person uploads. Title, description, privacy,
tags and the made-for-kids answer are part of the approved post.

**Architecture:** one more OAuth provider (`YOUTUBE`, Google's client and token refresh), one more content channel
(`YOUTUBE_VIDEO`), one more publisher (a chunked resumable upload read from our storage), and the existing approval →
schedule → `executePublication` path unchanged around them. The web reuses New post, the publish panel, the channel
calendar and the Social & Content rows.

---

## Decisions (my calls; the owner may override any)

1. **One channel, `YOUTUBE_VIDEO`, with a Short flag** (`body.youtube.short`), not two channels. YouTube itself has one
   upload call; a Short is a video that is vertical or square and at most 3 minutes, which YouTube classifies on its
   own. Two channels would double every per-channel map (limits, labels, icons, calendar cadence, the planner lists)
   for no difference in behaviour. The flag decides: `#Shorts` added to the description if missing, the link
   (`youtube.com/shorts/<id>` or `watch?v=<id>`), and that the chosen video is eligible (checked at creation).
2. **The post's body** (sealed by the approval like any other):
   `{ hook: "", caption: <description>, hashtags, slides: [], script: [], pinTitle: "", altText: "", videoKey,
   youtube: { title, privacy, madeForKids, short, tags }, aiDisclosure?, language?, productIds }`.
   `caption` is the description, so `postText` (caption + AI line + hashtags), the draft editor's text field, the Quality
   rules and the post views work unchanged. `videoKey` is never editable after creation (the edit merges it over).
3. **The video comes only from our storage**: a Studio reel of the same brand (its latest version's `videoKey`) or a
   VERIFIED video upload of the same brand (the existing story upload slot: MP4/MOV, ≤ 100 MB, ≤ 3 minutes, one video
   track; `MediaUpload` row id). No public links: the server would have to fetch arbitrary URLs (SSRF) and YouTube needs
   the bytes, not a link. **Ceiling:** uploads are ≤ 100 MB / 3 min in this slice, because `verifyUpload` reads the
   whole file into memory to check it. Upgrade path: a streaming verify (ffprobe on a ranged temp file) and a larger cap
   for `kind: "video"` uploads that are meant for YouTube.
4. **Privacy, made for kids, tags, title are content**, chosen in New post and editable in the draft editor; changing
   them makes a new version that needs approval. Made for kids has no default: the person must answer (YouTube requires
   the declaration; a wrong "no" is the brand's legal risk, so we don't pick it for them).
5. **AI disclosure carries over**: a YouTube post made from a reel that used an AI presenter or a cloned voice keeps
   `aiDisclosure: true` and the reel's language, so the description gets the same disclosure line, and the upload sets
   `status.containsSyntheticMedia: true`.
6. **Agents stay out**: the Planner, Scout and prompt lists name their channels explicitly, so YouTube is never planned.
   The Creator skips `YOUTUBE_VIDEO` (a blocked YouTube draft is fixed by the person; the Creator's prompt is for
   captions, not video metadata). Quality checks it with YouTube rules (below). Auto-publish (the brand automation)
   books it like any other approved post with a date.
7. **Unverified app = private uploads.** Until Google verifies the OAuth app *and* the project passes the YouTube API
   Services audit, every video uploaded from it is locked to private, whatever privacy the post asked for. Said in a
   code comment, in the publish panel's help line for YouTube, and in the owner's to-do list.

## Limits (shared/content-limits.ts, read by server and web)

`YOUTUBE_LIMITS = { titleMax: 100, descriptionBytesMax: 5000, tagsCharsMax: 500, shortSecondsMax: 180 }`,
`YOUTUBE_PRIVACY = ["public", "unlisted", "private"]`, and `youtubeProblem(post)`: no title, title > 100 characters,
`<` or `>` in the title or description (YouTube refuses them), description over 5000 UTF-8 bytes, tags over 500
characters as YouTube counts them (a tag with a space counts its quotes, a comma between tags), privacy not one of the
three, made for kids not answered. The description is counted as it will be posted (`postText`), so the AI line and
hashtags count. `CHANNEL_IMAGES.YOUTUBE_VIDEO = [0, 0]`, `CHANNEL_TEXT_MAX.YOUTUBE_VIDEO = 5000`.

## Tasks

### Task 1: provider, enum values, migration (server)
- `IntegrationProvider.YOUTUBE`, `ContentChannel.YOUTUBE_VIDEO`; migration `20261130300000_youtube`
  (`ALTER TYPE … ADD VALUE`, nothing else). Not applied to the dev DB.
- `providers.ts`: `YOUTUBE` adapter on `GOOGLE_CLIENT_ID/SECRET`; scopes `youtube.upload` + `youtube.readonly` only
  (no openid/email, no `include_granted_scopes`, so the token never carries the Analytics scopes);
  `access_type=offline&prompt=consent` for a refresh token. `exchange`: Google's code → tokens (`googleToken`), refuse
  when either scope was unticked, `channels.list?part=snippet&mine=true` → one connection per channel (id, title).
  No channel → a plain message ("This Google account has no YouTube channel…"). `refresh: googleRefresh`.
  Slug `youtube`, redirect `YOUTUBE_REDIRECT_URI` or `/api/v1/integrations/youtube/callback`.
- `connections.accessToken`: YouTube refreshes 5 minutes ahead, like the other Google providers.
- Connect route's provider enum takes `YOUTUBE`.
- TDD: exchange with mocked fetch (scopes refused, no channel, two channels), refresh.

### Task 2: limits, rules, creation, edit (server + shared)
- shared: the limits above, `YOUTUBE_POST_CHANNELS`, `NEW_POST_CHANNELS` includes it (one request-id space).
- `rules.ts`: for `YOUTUBE_VIDEO`, the 2200 caption rule doesn't apply; blockers from `youtubeProblem`; no alt-text or
  "link in the post" warnings (links in a YouTube description are normal and clickable).
- `server/youtube/posts.ts` `createYouTubePost(scope, input)`: validate, resolve the source (reel or upload, same
  brand; Short eligibility from the upload's width/height/duration, a reel is always vertical and its plan's seconds
  must be ≤ 180), create item (DRAFT_REVIEW, title = YouTube title) + version 1 + audit in one transaction, with the
  request-id lock like `createWrittenPost`. Route: content POST takes `YouTubePostInput` for `channel: "YOUTUBE_VIDEO"`
  and starts Quality.
- Draft edit: `DraftInput.youtube` optional; `cleanDraft` validates it; only for YouTube items; `short` and `videoKey`
  can't be changed by an edit.
- Creator skips `YOUTUBE_VIDEO`.
- TDD: youtubeProblem, rules, createYouTubePost (DB test: reel/upload of another brand refused, unverified upload
  refused, Short eligibility, request-id repeat).

### Task 3: the uploader (server)
- `server/integrations/youtube.ts` `uploadVideo(meta, video, token, keepGoing)`:
  1. `POST https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status` with the
     metadata and `X-Upload-Content-Length/Type` → session URL (Location).
  2. `PUT` 8 MiB chunks (a multiple of 256 KiB) with `Content-Range`, each read from storage with a ranged GET
     (`getMediaRange`, new in media.ts) so memory stays at one chunk whatever the file size. 308 → next offset from the
     `Range` header (resend what YouTube didn't keep). The last chunk's 200/201 carries the video id.
  3. `keepGoing()` (the existing `beforePublish` CAS: attempt still PUBLISHING, lease held, moves `updatedAt`) before
     every chunk, so a long upload keeps the attempt fresh for releaseState's 10-minute rule and stops sending when the
     attempt was declared lost.
- Error mapping (`PublishRefused` = nothing posted, safe to retry; anything else = maybe posted → PENDING_VERIFY):
  every failure before the final chunk is sent is a PublishRefused ("Nothing was posted"), including 5xx/timeouts
  (the video doesn't exist until the upload completes). A 4xx on the final chunk is a PublishRefused. A 5xx/timeout on
  the final chunk: ask the session its status (`PUT` `bytes */N`) once: 200/201 → published; 308 → resend the rest;
  anything else → `ProviderError` (unknown → PENDING_VERIFY). `quotaExceeded` / `uploadLimitExceeded` /
  `rateLimitExceeded` (403/429) → PublishRefused with plain words. 401 → PublishRefused starting "401 " so
  executePublication marks the account for reconnect.
- `PUBLISHERS.YOUTUBE` builds the request from the payload (`p.youtube`): title, description (`#Shorts` appended for a
  Short if missing), tags, privacy, `selfDeclaredMadeForKids`, `containsSyntheticMedia`, `categoryId` 22.
- `publishRequirements(YOUTUBE_VIDEO)`: provider YOUTUBE, no images, `needsVideo: true, ownVideo: true` (the web asks no
  link). `schedulePublication`: a YouTube post takes no images, links or video URL; its target is the body's
  `videoKey`; `youtubeProblem` again on the approved body. `executePublication`: for YOUTUBE, the payload's `youtube`
  with `video: { bytes, contentType, read(start, end) }` from `mediaSize` + `getMediaRange` (missing file → a plain
  FAILED, nothing posted).
- TDD with fetch and storage mocked: happy path (3 chunks, 308s), resume after a 308 with a short Range, quota refusal,
  5xx mid-upload (refused, nothing posted), 5xx on the last chunk then status 200 (published) / status fails
  (ProviderError), keepGoing throwing stops before the next chunk, the request body (Shorts tag, synthetic media).

### Task 4: web
- Settings api `Provider` gets `YOUTUBE`; Connections PURPOSE line; YouTube mark in brand-marks.
- `social-channels.ts`: `CHANNEL_PROVIDER.YOUTUBE_VIDEO = "YOUTUBE"`, a YouTube row ("Shorts and videos",
  filter `YOUTUBE_VIDEO`), so the Channels page, /social, the channel calendar and its header get it for free.
- `post-labels.ts`: label "YouTube", icon.
- New post: kind `youtube`: pick a Studio reel (GET reels, those with a video) or upload an MP4 (the story upload slot,
  with the rights tick), then title, description, privacy, made for kids, tags, Short (on by default when eligible,
  off and disabled when not); `youtubeProblem` shown before sending.
- Draft editor: YouTube title, privacy, made for kids, tags (the Short flag and video shown, not editable).
- Post view: the YouTube title, privacy, made-for-kids and Short shown above the description, so the approver sees
  what they approve.
- Publish panel: `PROVIDER_NAME.YOUTUBE`, no link field when `ownVideo`, a help line ("YouTube uploads the approved
  video… until the app is verified by Google, uploads stay private").
- `npm run sync:shared` with MOBILE_DIR pointing at a scratch folder.

### Task 5: checks and review
Server `npm test`, `npm run test:db` (own database `sma_yt` on sma-testdb), `tsc`; web `npm test`, `tsc`, `next build`
in the worktree on another port's dist dir only. Four-lens review of the diff, fixes, handover notes.

## Owner's to-do (not code)
- Google Cloud project of `GOOGLE_CLIENT_ID`: enable **YouTube Data API v3**; OAuth consent screen: add scopes
  `https://www.googleapis.com/auth/youtube.upload` and `https://www.googleapis.com/auth/youtube.readonly`; add the
  redirect URI `<API origin>/api/v1/integrations/youtube/callback` to the OAuth client; while the app is in Testing,
  add test users (and expect refresh tokens to lapse after 7 days); submit for verification; apply for the YouTube API
  Services audit (lifts the private-only lock and raises the 10,000 units/day quota; one upload costs ~1,600 units, so
  about 6 uploads a day per project until then).
- Env: none new (reuses `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`); optional `YOUTUBE_REDIRECT_URI` when the API origin
  isn't `appUrl`.

## Review changes (four lenses, before Task 1)

Docs checked on 2026-11-30 (developers.google.com/youtube/v3/docs/videos and videos/insert) rather than from memory:
- **Quota:** `videos.insert` now costs 1 unit in a separate "Video Uploads" bucket, 100 calls a day by default (not
  1,600 of the 10,000 general units). The owner's list says so.
- **Private lock:** the insert page now reads "Videos uploaded from unverified API projects are not restricted to private
  viewing mode." The brief asked for a comment saying unverified uploads are locked to private; the comment states the
  old rule (projects created after 2020-07-28, until audited) *and* what the page says today, so the owner checks it on
  the first live upload instead of trusting either. Decision 7 is softened accordingly: no "always private" line in the UI.
- `status.containsSyntheticMedia` and `status.selfDeclaredMadeForKids` are the exact names; the description limit is
  5000 **bytes**, the title 100 characters, `<` `>` refused in both; tags 500 characters with quotes and commas counted.
- `uploadLimitExceeded` is a 400 (the channel's own daily limit); quota errors come as 403 `quotaExceeded` /
  `rateLimitExceeded` in `error.errors[0].reason`, which the shared `call()` doesn't read: the uploader has its own parser.

Correctness
- **Short is derived, not chosen.** YouTube makes any vertical or square video of 3 minutes or less a Short whatever we
  say, so a free toggle would lie. `short = height >= width && seconds <= 180`, from the upload row or the reel (always
  1080×1920). Shown in New post, not editable.
- **Uploads stay at the story slot's limits (100 MB, 3 minutes)**, unchanged for its existing callers. With the 100 MB cap
  a longer duration buys little (15 minutes in 100 MB is a low bitrate), and lifting it would let long clips into the
  story picker, which lists every verified upload. So "normal video" in this slice is a landscape video up to 3 minutes.
  First open question for the owner; upgrade path in Decision 3.
- `saveDraft` merges `youtube` field by field over the latest version's (and keeps `short`), instead of replacing it.
- `publishRequirements(YOUTUBE_VIDEO).needsVideo` is **false**: the server takes the video from the body, so the web
  asks for nothing (no new `ownVideo` flag).
- A send-back (`CHANGES_REQUESTED`) on a YouTube post doesn't start the Creator (which skips the channel anyway).
- **Posted by hand** works for YouTube: `manual-post.ts` gets a YouTube link rule (youtube.com/shorts/…, youtu.be/…, and
  watch?v=… kept as youtu.be/<id>).
- The approver sees the video: releaseState returns a signed `videoUrl` for a YouTube post and the publish panel shows
  a player; Quality adds the "Visual check: not checked by AI" warning, as reels get.

Security
- Tokens: through `saveConnections` (encrypted with the current key version) like every provider; disconnect makes no
  revoke call (checked), so disconnecting YouTube never touches the brand's Google Analytics grant.
- Scopes: upload + readonly only; no `include_granted_scopes`, so a YouTube token never carries Analytics scopes, and the
  exchange refuses a consent where either scope was unticked.
- Tenant isolation: the reel and the upload are looked up by id **with** workspace and brand; the upload must be VERIFIED
  and `kind: "video"`; the publish reads the key from the approved body only.
- The resumable session URL is checked to be `https://*.googleapis.com/` before the bearer token and bytes go to it, and
  is never logged or stored (it is a capability URL).

Performance
- 8 MiB chunks from ranged storage reads: memory is one chunk whatever the size. 60 s timeout per chunk, under the 60 s
  lease margin `beforePublish` demands. No per-job timeout exists off Vercel (runner.ts), and the lease is renewed.
- `beforePublish` before every chunk keeps `updatedAt` fresh, so releaseState's 10-minute rule doesn't call a long
  upload lost, and a lost attempt stops sending.

Maintainability
- The uploader lives in its own module (`server/integrations/youtube.ts`); `PUBLISHERS.YOUTUBE` is a thin call.
- After the enum change, `tsc` lists every exhaustive per-channel and per-provider map; the rest (zod enums, the web's
  string-keyed maps, data-sources.ts, analytics-channels.ts) are grepped by hand.

## Review of the finished diff (four lenses, 2026-11-30)

Correctness
- The Creator's rewrite rebuilds a body from its own fields and would have dropped `youtube` and `videoKey`: so beyond
  skipping YouTube in its query, a send-back no longer starts it for a YouTube post, and the post's "Fix it" (rewrite)
  only re-asks a missing check. Both covered.
- `ownMediaKey` only takes .jpg/.png, so a video key needs its own check (`ownVideoKey`, .mp4/.mov in the brand's
  folder), used at creation, at scheduling and for the approver's player.
- Agents can't reach YouTube by another door: the Planner, a scoped Plan and a content workflow all go through
  `plannableChannels()`, which doesn't list it; the Brief writer only takes BRIEF_READY posts, and YouTube posts start at
  DRAFT_REVIEW.
- `#Shorts` is added to a Short's description at upload time when it isn't there and still fits: the one place the
  posted text differs from the approved text (said in the New post help line).

Security
- The video key comes only from the approved body (set at creation from this brand's reel or VERIFIED upload) and is
  re-checked against the brand's folder when scheduling. No URL from a client is ever fetched.
- The resumable session URL goes only to `*.googleapis.com` over https, and appears in no error, log or row.
- A 401 from YouTube keeps its "401 " prefix, so the account is marked Needs reconnect as for the other platforms.

Performance
- Upload memory is one 8 MiB chunk (ranged reads), whatever the file; `verifyUpload` still reads the whole clip (≤ 100 MB),
  as it already did for story clips. The approver's player link is a local presign, no storage call.

Maintainability
- `postText` and the AI disclosure line moved to `server/content/post-text.ts` (re-exported where they were), so the
  rules count exactly what is posted without loading the database.
- Left as is (pre-existing, not ours): `tests/content-owner.test.ts` "planner posts take the user…" fails on `main` too
  (its campaign ends 2026-11-30 19:00 UTC, so it depends on today's date).

## Addendum (2026-11-30, owner): videos up to 2 GB and 60 minutes before merge

Decision 3's upgrade path, built: `server/youtube/uploads.ts` (slot + check), `server/youtube/mp4-probe.ts`, routes
`POST …/youtube/uploads` and `POST …/youtube/uploads/:id`. Story uploads keep 100 MB / 3 minutes, unchanged.
- The browser PUTs straight to storage on a presigned URL (one PUT; S3 takes up to 5 GB that way). The cap is
  2,000,000,000 bytes, not 2 GiB: `MediaUpload.bytes` is a 32-bit Int (found by the DB test).
- The check never reads the file: HEAD for size, then the MP4/MOV index (moov) by ranged reads wherever it sits, then a
  storage-side copy to the final key, every step pinned to the checked ETag. Fragmented MP4s, files without an index or
  with a box that doesn't fit, and unknown durations are refused in plain words.
- Rows are `kind: "youtube"`: the story picker, story frames and task attachments only take photo/video, and the story
  check refuses them (it reads a file whole: a 2 GB file would be a memory DoS through that route).
- Long uploads: ~240 chunks of 8 MiB. The upload session is kept on the attempt (encrypted with the credentials key)
  before the first byte; a lost job (crash, deploy, lost lease) queues a pick-up (`resume`, up to 3) that asks the same
  session how far it got and goes on: it can't restart or make a second video. Lost before the session was kept: nothing
  was sent, FAILED. A pick-up that can't reach the session: PENDING_VERIFY. A chunk with no answer and an unreadable
  storage range are retried after 2, 5 and 15 s. releaseState waits 30 minutes (not 10) before calling an attempt with
  a kept session unknown. No per-job timeout exists (runner.ts); the lease is renewed every 100 s and checked per chunk.

Four lenses on the added diff
- Correctness: the 32-bit `bytes` overflow (cap made decimal); the probe stops at the first moov (a fragmented file
  would otherwise cost a read per box); a pick-up is keyed to the lost job's own number, so handling one loss twice
  queues one job (found by the DB test).
- Security: new routes need content.create and are brand-scoped, 10 slots an hour per brand; size enforced by the signed
  Content-Length and re-checked by HEAD; the probe bounds box counts, sizes and the moov (64 MB); the session URL is
  encrypted at rest and never logged.
- Performance: the check is a few small reads plus the moov; the upload holds one chunk.
- Maintainability: the probe and the slot/check mirror stories/uploads.ts and have their own tests.
- Left open: a dropped browser PUT of 2 GB starts over (S3 multipart would resume it); If-Match on GET/Copy is S3
  behaviour an S3-compatible store might ignore (then the check is unpinned, not wrong); the browser tab must stay open.
