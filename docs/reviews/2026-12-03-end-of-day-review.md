# End-of-day review, 2026-12-03 (second pass)

Scope: server `8da6efa..main`, web `3a056a9..main` (the first whole-day review covered up to those points). Read-only: no servers, no DB, no edits. Lenses: correctness, security, performance, maintainability, with a focus on features interacting and on production deploy.

Merges covered. Server: post dates, the media guard, the small fixes (Quality batching, PNG carousel, workflow-states seed guard), mock AI in tests, strict Reel video. Web: post dates (Add date), the unsaved-draft fix, the small fixes, the date editor fix (`lib/zoned-time.ts`), the date-year cap, strict Reel video, the unsaved-changes bar.

## Verdict

**Push is OK. Deploy the server before the web, and run the pre-deploy query in M2 first.** I found no High issue. No path posts media that wasn't approved. The findings below are UX gaps, deploy notes and hardening.

## 1. Strict Reel video × Move × media guard × auto-publish

I traced every path that creates an attempt, and each is covered:

- **schedulePublication** (`server/services/publishing.ts` ~783-804). It refuses any `videoUrl` and any repeated `mediaKeys`, and it takes only the approved version's `photoKeys`. A reel's `videoKey` comes from the approved body. A non-Studio reel needs `verifiedClip` (own key, `MediaUpload` VERIFIED, kind `reel`, same workspace and brand).
- **autoPublish** (`server/services/automations.ts:107`) goes through schedulePublication, so it gets the same checks. Studio reels and stories are skipped.
- **Move** (`server/services/post-date.ts:151-189`) carries the old target over only when the approval's `packageHash` still matches, the target has no `videoUrl`, and the target's `videoKey` equals the approved one. It cancels the old attempt with a compare-and-set before it creates the new one, so the new partial unique index can't trip inside the transaction.
- **postRest** (`publishing.ts:1367`) is for stories only.
- **executePublication** checks again at posting time, for every attempt, including ones booked before today. The order is: claim, then the approval seal, then video (no link; the reel's `videoKey` must equal the approved one; `verifiedClip` for non-Studio), then pictures (no links or `imageUrl`, no duplicates, approved `photoKeys` only), then the product and offer gate, then YouTube, then `mediaExists` (non-Studio reel), then `deliver`. Every refusal happens before anything is sent and returns the item to APPROVED. **The order is right.** The cheap, deterministic checks run before the product gate's reads, and the storage HEAD runs last, just before the send.
- **The Creator rewrite** (`server/agents/definitions/creator.ts:274-277`) keeps `videoKey` and adds `videoCarried: true`. `decide` refuses approval without `keepVideo` (`publishing.ts:646`). Studio reels never reach the Creator (`creator.ts:69`, `studio: false`), so the one Studio approval path (`server/reels/service.ts:314`, which passes no `keepVideo`) can't hit this refusal.
- **saveDraft**: a new `videoKey` is taken only on a non-Studio reel and only if it is a `verifiedClip`. It makes a new version, which needs Quality again and a fresh approval. The web draft editor never sends `videoKey`, so a text edit keeps the version's video (and its `videoCarried`, which is the right call).

## 2. Findings

### Medium

**M1. The unsaved bar offers neither Save nor Discard for most editors, and one of them hides the draft's buttons too.**
`apps/web/components/workspace/post-date-field.tsx:157` calls `useUnsavedGuard(editing && wall !== initial)` with no options. So do `release-panel.tsx:311, 496, 659, 721`, `products/campaigns.tsx:208`, `products/products-board.tsx:588` and `tasks/task-view.tsx:273`. These register as "this editor" with `canSave`/`canDiscard` false. The bar (`components/shell/unsaved-bar.tsx:48-49`) shows Save only when exactly one entry can save, and Discard only when every entry can discard. A date edit alone therefore gets only "Keep editing". A date edit open next to a dirty caption also removes the draft editor's Save and Discard. The previous reviewer's observation is confirmed.
*Fix:* give the date field `{ label: "the post's date", save: <its save, returning false on failure>, discard: <cancel editing, reset wall> }`. Give the release-panel forms (note, schedule-later, by-hand step) at least a `discard` and a label.

**M2. Reels booked or approved before strict Reel video will fail at posting, and nobody is told in advance.**
Before today, a non-Studio reel was posted from a `videoUrl` pasted at publish time. Any SCHEDULED attempt with `target.videoUrl` now fails at `publishing.ts:925` ("isn't the approved draft's", back to APPROVED). Any approved non-Studio reel without `videoKey` can no longer be scheduled (`reel.noVideo`). Quality now blocks such drafts (`server/content/rules.ts:102`). This is intended, but on Neon it surfaces only when the job runs.
*Fix (before deploy, read-only):* run `SELECT a.id, a."contentItemId", a."runAt" FROM "PublicationAttempt" a JOIN "ContentItem" c ON c.id = a."contentItemId" WHERE a.status = 'SCHEDULED' AND c.channel = 'INSTAGRAM_REEL' AND (a.target->>'videoUrl') IS NOT NULL;`. Tell the owners of those posts, or cancel the bookings and have them add the video as a new draft.

**M3. Deploy order: the database is ahead of the old EC2 code.**
`POST_DATE` (20261203100000) is already on Neon. The old EC2 Prisma client doesn't know this enum value. Once any new-code server writes a POST_DATE notification to Neon (set-date or Move on an approved or scheduled post), the old EC2's notification reads (`server/notifications/list.ts`, the bell) will throw on that row for the users who get it. Today nothing writes one unless a new-code server points at Neon.
*Fix:* deploy the server to EC2 before anyone uses dates on Neon. Never run today's server code against Neon locally (local test DB only, per the standing rule). Then deploy the web. The web reads `date`, `goesOut`, `hasVideo` and `videoCarried` as optional (`release-panel.tsx:65-82`, `post-date-field.tsx:141-144`), so a new web on an old server degrades without crashing. Its set-date and `reels/uploads` calls would return 404, though.

### Low

**L1. A collision on the new unique index returns 500, not 409.** `PublicationAttempt_one_scheduled_per_item` (20261203100100) is a backstop. schedulePublication holds the item lock, so normal races serialise, but a P2002 from `publishing.ts:811` isn't mapped. Old EC2 code during the deploy window is the realistic source. *Fix:* catch P2002 on that create and map it to `PublishingError("This post is already scheduled", 409)`.

**L2. Move doesn't run `verifiedClip` or the duplicate-media check** (`post-date.ts:169-173`). executePublication catches both, but the person only finds out at posting time. *Fix:* call `verifiedClip(tx, input, approvedVideo)` for a non-Studio reel in `moveBooking`, and check that `t.media` has no duplicates.

**L3. Reel and YouTube uploads share one rate limit and the `youtube.*` codes.** The limit key is `youtube-upload:${brandId}` at `server/youtube/uploads.ts:43`: 10 slots per hour per brand across both kinds, and a reel's errors say `youtube.tooLarge` and so on. This is acceptable for now, but name it in the comment. Split the key (`${kind}-upload:`) if reels get heavy use.

**L4. The year cap in `components/ui/input.tsx` changes the validity of any stored date after 2100-12-31.** Such a date now fails `:invalid`, and any form with that field blocks submit. No form relies on `max` being absent. Every field that sets its own `max` keeps it, because `props.max ?? cap` puts the field's value first: CRM log-message (`components/crm/follow-ups/log-message.tsx:51`, `max = now`), `data/date-range.tsx`, `agents/plan-with-agents.tsx`. `type="time"` and number inputs get `max={undefined}`, so nothing changes for them. No action needed, unless the CRM or tasks data holds dates past 2100.

**L5. Strict-video wording on old clients.** schedulePublication refuses any `videoUrl` with `video.notApproved`. No web path sends one any more. Mentioned only for completeness (mobile is out of scope).

## 3. Migrations added today

| Migration | What it does | Live-safe |
|---|---|---|
| `20261203100000_notification_post_date_kind` | `ALTER TYPE ... ADD VALUE 'POST_DATE'`, in its own migration (it can't be used in the same transaction) | Yes. Additive; see M3 for old readers. Already on Neon. |
| `20261203100100_one_scheduled_attempt` | Partial unique index on `PublicationAttempt(contentItemId) WHERE status = 'SCHEDULED'` | Yes. It would have failed if duplicates existed, and it applied. It was a brief write lock (not CONCURRENTLY) on a small table. Already on Neon. |

**The Reel branch added no migration.** `MediaUpload.kind` is a string, and `"reel"` is a new value, not a schema change. These two are the only migrations in `40d1e7d..main`.

## 4. New routes and compatibility

- `POST reels/uploads` and `POST reels/uploads/[uploadId]`: `authorizeBrandRoute(..., "content.create")`, and each verify is scoped by workspace, brand and kind. A YouTube upload can't be named on a reel, and a reel upload can't pass as a YouTube one. The probe and its limits are shared with YouTube (`REEL_LIMITS`: 300 MB, 3 s to 15 min, at most 1920 wide).
- set-date (post dates): covered by the first review. In this pass I checked only Move's interaction with strict video (section 1).
- `auth/invitations/code`: not merged; ignored.

## 5. `shared/` consistency

`apps/server/shared/.hash` and `apps/web/shared/.hash` are identical (`ebf38932…66b3c6d`), and `diff -r server/shared web/shared` shows no differences. The new files `post-date.ts`, `content-limits.ts` (`REEL_LIMITS`, `reelClipProblem`), `notification-meta.ts` and `api/tasks.ts` are in both.

## 6. Other items checked (no finding)

- **Unsaved-draft fix** (`draft-editor.tsx` ~80-95): it compares only the fields the form edits, normalised the way the form reads them, so an untouched Edit isn't dirty. `submit()` returns false on validation or a server error, which the bar's Save needs.
- **Unsaved bar navigation**: there is one shared set of guards (beforeunload, link capture, reload key). `use-guarded-peek-param.ts:36-57` uses the Navigation API's `traverse`, with popstate as a fallback for browsers without it. Inside a Radix modal, a reload key opens the dialog instead of the bar.
- **Quality `productsAtLinks` batching** (`quality.ts` ~95-125): one catalogue read per run. `productLinkRows` matches by page key, not by position, so a shared result list is correct.
- **Test config**: `OPENAI_API_KEY: ""` in `vitest.config.ts` and `vitest.db.config.ts` affects tests only.
- **Security**: `keepVideo` is recorded in the approval audit. `verifiedClip` rejects keys from other brands and `..`. No video link can reach a platform.
- **Performance**: executePublication adds one `MediaUpload` lookup and one storage HEAD per reel post. releaseState adds two parallel reads (date audit rows, brand zone). Both are negligible.
