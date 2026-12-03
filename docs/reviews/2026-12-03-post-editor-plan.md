# Post editor: implementation plan (draft; four-lens review pending)

Written 2026-12-03 from `docs/reviews/2026-12-03-post-editor-review.md` and the owner's decisions:
- architecture A + C;
- one `CHANNEL_SPEC`;
- integrity first;
- separate, reviewable changes.

Line numbers are from `main` at the time (server `8a088ba`, web `b887ac4`). Anything not checked in the code is marked **(unverified)**. All SQL here is untested.

## 0. Today's fixes, checked against the code
1. **B-S1, partly fixed:**
   - `schedulePublication` refuses `videoUrl` on anything that isn't a Reel (`publishing.ts:764`), and `executePublication` refuses it on anything but a Reel or YouTube (`:889-890`).
   - **Open:**
     - a non-Studio Reel still accepts a publish-time `videoUrl` (`:766-768`);
     - an already-booked Reel target with a `videoUrl` still posts it (`:949`);
     - the posting-time message for a video says "pictures aren't the approved draft's".
2. **B-S3, partly fixed:**
   - duplicates are refused when scheduling (`:751`) and when posting (`:890`).
   - **Open:** the check is still only "is each key approved" (`:755`, `:890`), so a subset, a reorder or an omission passes.
3. **`photoKeys` on every draft, partly:**
   - Writers that now set them:
     - the web editor sends `[]` when the version has none (`draft-editor.tsx:112-114`);
     - written posts store them (`publishing.ts:335-337`);
     - the Creator stores them, capped (`creator.ts:270-274`).
   - Versions from before today, Studio reels, YouTube and stories can still lack them.
   - The links box and free uploads are gone (`release-panel.tsx:583-604`).
4. **An untouched draft isn't counted as unsaved: confirmed** (`draft-editor.tsx:80-92`).

## 1. Dependency graph
```
PR-0 Reels strict video (spec 2026-12-04) ── finishes B-S1/B-S2 (rebase with PR-1 around publishing.ts:760-768)
PR-1 server exact media + caps ──────────► PR-2 web approver sees pictures
PR-3 server pinned approval + atomic cancel ► PR-4 web pinned Approve / hidden while editing
PR-5 server products source of truth ─────────────────────────────┐
PR-6 server+shared date history + date on approval ► PR-7 web one date
PR-U web unsaved bar (independent) ───────────────────────────────┼───────────┐
PR-8 shared+server CHANNEL_SPEC ──┬─► PR-10 manual LinkedIn/X copy+download   │
                                  └─► PR-9 web PostView + PostEditorShell ◄── PR-2, PR-4, PR-5, PR-7
                                        └─► PR-11 full-page editor (◄ PR-U) ─┬─► PR-12 MediaManager (◄ PR-1)
                                                                              └─► PR-13 product picker (◄ PR-5)
```
- PR-0, PR-1, PR-3, PR-5 and PR-6 don't depend on each other and can be built in parallel. Merge them in the owner's order.
- Security (PR-0 to PR-7), shared architecture (PR-8 and PR-9) and the editor UI (PR-11 to PR-13) stay separate.

## 2. The changes

### PR-0 · Strict approved video for non-Studio Reels (server and web; M). Depends on: nothing.
- **The version records the video:**
  - Add an optional `videoKey` to the `edit` schema (`route.ts:31`), for `INSTAGRAM_REEL` only.
  - `saveDraft` checks it with `ownVideoKey` (`publishing.ts:455-458`) and requires a VERIFIED `MediaUpload` row of this brand (`schema.prisma:1449`).
  - A changed video makes a new version, re-runs Quality and needs a fresh approval, because it is part of the hashed body.
- **Scheduling:** remove the `videoUrl` branch (`:766-768`) and write `target = { videoKey, videoUrl: null }`.
- **Posting:** refuse any `t.videoUrl` on every channel (`:889`), and require `t.videoKey` to equal the version's `videoKey`.
- **The approver sees the video:** `releaseState` returns a signed `videoUrl` for Reels as well as YouTube (`:1451`). The web shows it (`release-panel.tsx:184-190`).
- **A Creator-written Reel has no video in v1.** A person attaches one, which makes a new version and goes through Quality and approval. Until then, scheduling refuses with "This reel has no video yet."
- **Upload (unverified):** reuse the YouTube clip slot and verification (`server/youtube/uploads.ts:26`, `:55-84`). Instagram's Reel limits are not in the code; the web hint says "3 to 90 s, vertical" (`release-panel.tsx:577`). Confirm them.
- **Web:** remove the video-link field (`release-panel.tsx:446`, `:517`, `:573-579`). Add a minimal "choose a verified clip" control that saves through `edit`.
- **Unchanged:** Studio Reels and YouTube (`:732-739`, `:761-765`).

### PR-1 · Exactly the approved pictures; limits when saving (server; M). Depends on: nothing.
- **`schedulePublication`** (`:740-774`):
  - `approved = maxImages > 0 ? body.photoKeys ?? [] : []`.
  - If `mediaKeys` is sent, it must equal `approved` exactly, in order; otherwise 400 with code `media.notApproved`. Mobile sends the full ordered list (`mobile/src/api/endpoints.ts:350`, `posts/schedule.tsx:146`), so it stays compatible.
  - Always write `target.media = approved`.
  - Keep, now run against `approved`: `ownMediaKey`, the count check (`:756-758`), the Instagram JPEG check (`:759`), and the refusal of `imageUrl` and `imageLinks` (`:745-755`).
- **`executePublication`** (`:886-894`):
  - Replace the membership check with `sameList(t.media ?? [], approved)`.
  - Give the video case its own message.
- **`saveDraft`** (`:535-539`): refuse `photoKeys.length > CHANNEL_IMAGES[channel][1]`. Reels, stories and YouTube allow 0. Keep the rule refusing new PNGs.
- **`decide`** (`:613-634`):
  - Refuse APPROVED only when the version has **more** pictures than the channel takes.
  - Don't gate on minimum count or on PNG at approval: the only web control for adding pictures (`AddPictures`) appears after approval (`release-panel.tsx:255`, `:598`). The minimum and JPEG stay enforced when scheduling.
  - Keep `mediaProblem()` server-side until PR-8.
- **Quality:** no new Quality row. A new blocker would start Creator rewrites (`rewrite-cap.ts`, up to 2) that can't fix a picture count.
- **`autoPublish`** (`automations.ts:106-110`):
  - Stop passing `mediaKeys`.
  - In the `catch`, write an `AuditEvent` with action `content.autopublish.failed` and metadata `{version, message}`.
  - `releaseState` (`:1420-1476`) returns `autoPublishProblem` when that event is about the latest version and is newer than the latest attempt.
- **Route:** keep `imageUrl`, `imageLinks` and `mediaKeys` in the schema (`route.ts:45-47`), so older clients get a clear 400.

### PR-2 · The approver sees every picture, in order (web; S/M). Depends on: PR-1 (deploy order only).
- **`MediaStrip`** in the draft read view (`content-panels.tsx:1490-1511`):
  - numbered thumbnails, with alt text on hover and focus;
  - reads `latest.photoKeys` and `photoUrls` through `draftPhotos` (`:1205-1209`).
- **When signing fails:** `draftPhotos` returns `[]` when the keys and links don't line up. Show "Picture n couldn't be shown" and keep Approve off (`release-panel.tsx:368-372`) unless every picture rendered (`mediaReady` from `ContentView:1516`).
- **`PublishForm`:**
  - Remove `.slice(0, req.maxImages)` (`:458`) and the silent PNG skip (`:456-457`).
  - Show the approved pictures read-only, and send `mediaKeys` = the full `photoKeys` list. That is safe on old and new servers.
  - Show `autoPublishProblem`.

### PR-3 · Approval pinned to what was shown; cancel in one transaction (server; S/M). Depends on: nothing.
- **B-S5:**
  - Add an optional `packageHash` to the `decide` schema (`route.ts:37`). After `assertDecidable` (`:611`), a mismatch with `packageHash(item, latest)` returns 409 with code `approval.stale`.
  - The content list returns `latest.packageHash`.
  - It's optional, so mobile (`endpoints.ts:553`, `:558`, `:657`) keeps working.
- **B-S7:** `settlePublication` (`:1218-1256`) becomes one `prisma.$transaction(…, TX)` with `lock(tx, a.contentItemId)`, for both the story path (`:1238-1245`) and the post path (`:1246-1255`).
- **B-F13:** `releaseState` maps every decision's version id to its number (`:1457`).

### PR-4 · Pinned Approve, banner, nothing while editing (web; S). Depends on: PR-3.
- `ApproveForm` (`release-panel.tsx:283-400`) records the version and `packageHash` when it mounts.
- If the version changes, show a banner: "v3 arrived while you were reviewing". Approve stays off until the person presses "Show v3".
- Send `packageHash` through `decideProps` (`:177`).
- `ContentView` passes `editing` to `ReleasePanel` (`content-panels.tsx:1516`). While editing, don't render `ApproveForm` or `PublishForm`, and don't fill the footer slot (`:364`). Say "Finish or cancel your edit to approve".

### PR-5 · One source of truth for products (server; M). Depends on: nothing.
- **Edit schema:** add an optional `productIds: z.array(z.string().max(40)).max(20)` (`route.ts:31`). Mobile's edit sends the whole body (`mobile/src/app/posts/edit.tsx:89`).
- **`saveDraft`:**
  - Ids missing, or equal to the version's: no catalogue check, the ids carry over (`:520`).
  - Ids that changed: each must be a live product of this brand (as `checkProducts`, `server/blog/articles.ts:90-96`), capped at 3 on a change (`planner.ts:26`; question 9).
  - A product change is a content change (`:531`).
  - Set `item.productIds` in the same transaction.
- **Creator:** the switch (`creator.ts:286-289`) also sets `productIds` on the item.
- **`releaseState`:** returns `products` with id, name, sku, url, price, currency, inStock, imageUrl and state, from `linked` (`:1399`).
- **Backfill:** see section 3.

### PR-6 · Complete date history; date on the approval (server and shared; M). Depends on: nothing.
- **Shared helper:** move `recordDateChange(tx, …)` out of `post-date.ts:123-144`, with `metadata.source`: `schedule | manualPost | byHand | create`.
- **Callers:**
  - `schedulePublication`, before `:791`, when `runAt` differs from `scheduledFor`;
  - `registerManualPost` (`manual-post.ts:103`);
  - `setByHand` (`stories/by-hand.ts:41`);
  - `createPost` (`publishing.ts:311`) and `createWrittenPost` (`:352`).
- **Replays:** the lookup matches on `requestId` (`post-date.ts:85-87`); these rows have none.
- **B-F3:**
  - Add the `ApprovalDecision.scheduledFor` column. `decide` stores `item.scheduledFor` (`:635-649`) and puts it in the audit metadata (`:657`).
  - An optional `seenScheduledFor`: when it is sent and differs, 409 with code `approval.dateChanged` (question 4).
  - `releaseState` decisions return `scheduledFor`.
- **Shared type:** `PostDateChange` gets an optional `source`. Run `sync:shared`, make a paired web commit, and note that mobile's copy is overwritten.

### PR-7 · One date (web; M). Depends on: PR-6, PR-4.
- **`PublishForm`** (`release-panel.tsx:464-465`, `:606-614`):
  - Use `DateTimeField` in the brand's zone.
  - Prefill it with `wallIn(scheduledFor)` when that is in the future, and default to Schedule.
  - Submit `instantOf` at `:518`.
  - Hint: "This changes the planned date. It is recorded and the approver is told."
- **Approval line:** show `approvalSummary` on Approve-anyway too (`:221`), and send `seenScheduledFor`.
- **"Planned, not booked: schedule it"** on an APPROVED post with a future date and no booking.

### PR-U · Unsaved-changes bar (web; M; its own change). Depends on: nothing.
- **What browsers allow:**
  - Toolbar reload, tab close, the address bar and Back to another site always show the browser's own prompt, with custom text ignored. Keep `beforeunload` (`unsaved.ts:22`, `:51`) as the last resort.
  - In-page F5, Ctrl+R, Cmd+R, Ctrl+Shift+R and Ctrl+F5 can be caught with a capturing `keydown` handler while the page has focus. **(Unverified per browser.)**
- **The store** (`unsaved.ts:8`): becomes a map from each editor's symbol to `{label, save?, discard?}`, read through `useSyncExternalStore`. `useUnsavedGuard(isDirty, opts?)` stays compatible.
- **Dialog:**
  - A styled dialog, built like `ConfirmDialog` (`components/settings/shared.tsx:56`), replaces `window.confirm` (`:17`).
  - `okToDiscard()` stays synchronous; when something is dirty it returns false, opens the dialog and remembers a continuation.
  - `guardedNavigate(proceed)` covers the roughly 20 call sites: `workspace.tsx:193`, `:359`, `:366`; `use-guarded-peek-param.ts:48`, `:59`; `use-reopen.ts:20`, `:34`; the shell switchers, bell, search, quick-create and workflow-activity; `sign-out-item.tsx:17`; context, products and campaigns.
  - The link handler (`:23-37`) calls `preventDefault`, then `router.push` on confirm.
- **`UnsavedBar`:** mounted once in the shell; fixed at the bottom with a safe-area inset and `aria-live=polite`. It shows "Unsaved changes" with:
  - **Save**, when exactly one dirty editor can save;
  - **Discard**, when every editor can discard;
  - **Keep editing**.

  After a reload key: "Save", "Discard and reload" (`releaseUnloadGuard()`, then `location.reload()`) and "Keep editing".

### PR-8 · `CHANNEL_SPEC` (shared and server; L). Depends on: PR-1.
- **New `shared/channel-spec.ts`**, one entry per channel:
  - `provider` (null means manual);
  - `fields` (label, `posted`, `max`, `counts`, `required`, `note`);
  - `media` (kind, min, max, types);
  - `altText: sent|none`;
  - hashtag max and severity;
  - `textAtPublish`.
- **Values, only from what `server/integrations/publishers.ts` sends:**

| Channel | Posted (publisher line) | Alt text | Media | Not posted |
|---|---|---|---|---|
| IG post | caption, AI line, hashtags (`:165`) | sent (`:165`) | 1 JPEG | hook |
| IG carousel | the same (`:162`) | one value for every picture (`:158`) | 2–10 JPEG | hook, slides |
| IG Reel | the same, `share_to_feed` fixed (`:153`) | none | video | hook, non-Studio script |
| Facebook | message or caption (`:113-115`) | none | 0–1 | hook; link field not sent |
| Threads | text, 500 (`:177`) | sent (`:176`) | 0–1 | — |
| Pinterest | title = `pinTitle`, else hook, else title, cut to 100 (`:206`, `publishing.ts:949`); description = caption + hashtags, cut to 500 (`:207`); link (`:209`) | sent, cut to 500 (`:208`) | 1 | — |
| LinkedIn, X | manual; 3000 and 280, hashtags counted (`rules.ts:89-91`) | n/a | 0–1 | hook |
| YouTube | settings; description = caption + hashtags | none | video | — |

- **Consumers:**
  - `rules.ts`: `:61`, `:67-72`, `:81-93`, and `:105` (alt-text warnings only where alt text is sent). The slide and script blockers at `:92-93` are question 1.
  - `saveDraft` and `cleanDraft`, and `mediaProblem` (moved here from PR-1).
  - `schedulePublication`'s text check (`:771-772`) now covers Pinterest's 500.
  - The Pinterest slices (`publishers.ts:206-208`).
  - `content-limits.ts` keeps derived exports.
- **Move `postText`** and `aiDisclosureLine` to `shared/post-text.ts`.
- **Parity test:** `tests/channel-spec.test.ts`.
- **Sync:** `sync:shared` overwrites mobile's stale `src/shared`. Typecheck mobile afterwards.

### PR-9 · `PostView` and `PostEditorShell` in the review drawer (web; L). Depends on: PR-2, PR-4, PR-5, PR-7, PR-8.
- **`lib/post-view.ts` and `usePostView`:** merge `GET content?id=` with `GET content/[id]` (replacing `post-date-field.tsx:58-62`).
- **Sections, in order:**
  - identity, with the brand-zone date instead of `day()` (`content-panels.tsx:1352`);
  - `MediaStrip`;
  - content, with spec fields and "Creative notes, not posted";
  - `ProductCard`;
  - date;
  - Quality;
  - approval and publishing;
  - history.
- Add a section index, and a sticky footer that changes with the post's state.
- The calendar inspector moves from a fixed 440 px (`calendar-board.tsx:22`, `:113`) to the standard resizable peek.

### PR-10 · Manual LinkedIn and X (server and web; S/M). Depends on: PR-8.
- **Server:** `GET content/[contentId]/package?format=zip` (like the stories package).
  - It needs `content.download` and an approval that still holds.
  - The zip holds `text.txt` (`postText`) and the approved pictures, in order.
- **Web:** "Copy approved text" and "Download pictures" (`lib/download.ts`), in place of `release-panel.tsx:486-488`, before "I posted it" (`:894`).

### PR-11 · Full-page editor (web; L). Depends on: PR-9, PR-U.
- **Route:** `app/(shell)/calendar/[postId]/edit/page.tsx`, behind a `posteditor` flag (`lib/features.ts:4`).
- **Layout:** spec-driven channel fields on the left, preview on the right. Reuse `youtube-post-fields.tsx`.
- **Saving:**
  - The base version is fixed when the editor opens.
  - A sticky footer: "Save as v{n+1}", noted "needs Quality and a fresh approval".
  - A 409 keeps the text.
  - No approval on this page.
- **Getting there and back:** "Edit post" from the drawer; saving returns to `/calendar?post=id`.
- **Unsaved guard:** PR-U with a `save` callback.
- **Excluded:** stories and Studio reels.

### PR-12 · `MediaManager` (web; M). Depends on: PR-11, PR-1.
- Add from the library, remove, and reorder with up and down buttons; the first picture is the cover.
- One alt-text field where alt text is sent.
- Spec limits are checked before sending. Every change saves through `edit` with the ordered `photoKeys`.

### PR-13 · Product picker (web; M). Depends on: PR-11, PR-5.
- Search the brand's catalogue (the `products` route), using real records only. Save `productIds` through `edit`.

## 3. Database changes
1. **PR-6: the new `ApprovalDecision.scheduledFor` column.**
   - `ALTER TABLE "ApprovalDecision" ADD COLUMN "scheduledFor" TIMESTAMP(3);` (nullable).
   - Safe while an older server shares the database: its inserts name their columns and leave this one NULL. **(Standard Prisma behaviour; not tested here.)**
2. **PR-5: backfill `item.productIds`** (data-only, idempotent):
   ```sql
   UPDATE "ContentItem" i SET "productIds" = l.ids
   FROM (SELECT "contentItemId", ARRAY(SELECT jsonb_array_elements_text(body->'productIds')) AS ids
         FROM (SELECT DISTINCT ON ("contentItemId") "contentItemId", body FROM "ContentVersion"
               ORDER BY "contentItemId", version DESC) latest
         WHERE jsonb_typeof(body->'productIds') = 'array') l
   WHERE l."contentItemId" = i.id AND i."productIds" IS DISTINCT FROM l.ids;
   ```
   Run it again after the new server is up.
3. **Optional: a `NotificationKind` value `PUBLISH_PROBLEM`**, in its own migration (question 3).
4. **No schema change** for PR-0, PR-1 or PR-3.
5. **Read-only checks before deploying** (the owner runs them on the shared database, agents on `sma_local`):
   - **(a) Scheduled attempts whose pictures don't match the approved list exactly:**
   ```sql
   SELECT a.id, a."contentItemId" FROM "PublicationAttempt" a JOIN "ContentVersion" v ON v.id = a."contentVersionId"
   WHERE a.status='SCHEDULED' AND a.provider<>'YOUTUBE' AND NOT (a.target ? 'story')
     AND COALESCE(a.target->'media','[]'::jsonb) <> COALESCE(v.body->'photoKeys','[]'::jsonb);
   ```
   - **(b) Scheduled attempts that carry a video link:**
   ```sql
   SELECT a.id, a."contentItemId" FROM "PublicationAttempt" a WHERE a.status='SCHEDULED' AND a.target->>'videoUrl' IS NOT NULL;
   ```
   - **(c) Live posts with the wrong picture count, or a non-JPEG on Instagram:**
   ```sql
   SELECT i.id, i.channel, i.status FROM "ContentItem" i
   JOIN (SELECT DISTINCT ON ("contentItemId") "contentItemId", body FROM "ContentVersion" ORDER BY "contentItemId", version DESC) v
     ON v."contentItemId" = i.id
   WHERE i.status IN ('AWAITING_APPROVAL','APPROVED','SCHEDULED') AND jsonb_typeof(v.body->'photoKeys')='array'
     AND ( (i.channel IN ('INSTAGRAM_POST','PINTEREST_PIN') AND jsonb_array_length(v.body->'photoKeys') <> 1)
        OR (i.channel='INSTAGRAM_CAROUSEL' AND jsonb_array_length(v.body->'photoKeys') NOT BETWEEN 2 AND 10)
        OR (i.channel IN ('FACEBOOK_POST','THREADS_POST','LINKEDIN_POST','X_POST') AND jsonb_array_length(v.body->'photoKeys') > 1)
        OR (i.channel LIKE 'INSTAGRAM%' AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(v.body->'photoKeys') k WHERE k !~* '\.jpe?g$')) );
   ```
   - **(d) Live Pins whose posted text is over 500** (approximate: it leaves out the AI line):
   ```sql
   SELECT i.id FROM "ContentItem" i
   JOIN (SELECT DISTINCT ON ("contentItemId") "contentItemId", body FROM "ContentVersion" ORDER BY "contentItemId", version DESC) v
     ON v."contentItemId" = i.id
   WHERE i.channel='PINTEREST_PIN' AND i.status IN ('AWAITING_APPROVAL','APPROVED','SCHEDULED')
     AND length(trim(v.body->>'caption'))
         + COALESCE((SELECT 2 + length(string_agg(h, ' ')) FROM jsonb_array_elements_text(v.body->'hashtags') h), 0) > 500;
   ```

## 4. Security and integration tests
**How to run them:**
- DB tests use a fresh `sma_test_<pr>` on the local Docker database (localhost:55432), which `tests/db/setup.ts` migrates.
- No real AI: leave `OPENAI_API_KEY` unset (`server/ai/provider.ts:74` then uses the mock).
- No real publishing: stub `fetch` as `publish-refusals.db.test.ts` does.
- Playwright: run against servers on `sma_local`, never the `.env` default, which is Neon.
- Existing coverage to extend: `publish-refusals.db.test.ts:134`, `:155`, `:256`, `:263` and `carousel-add-photos.db.test.ts:76-174`.

**Per PR:**
- **PR-0:**
  - a different video at publish time: 400;
  - a video from an older version: refused;
  - a video changed after approval: new version, approval gone;
  - another brand's key: 400;
  - no video recorded: refused;
  - a missing file: failed, nothing posted;
  - a booked target with `videoUrl`: refused at posting, publisher not called;
  - a retried job posts only once;
  - the approver sees the video;
  - Studio reel and YouTube regression.
- **PR-1:**
  - `mediaKeys` as a subset, a reorder, a duplicate, `[]` on Facebook or Threads with an approved picture, a key from another brand, or a key from an older version: 400;
  - leaving `mediaKeys` out posts the exact ordered list (checked in the mock publisher's payload);
  - a booked subset is refused at posting;
  - `edit` with 2 pictures on an IG post, 11 on a carousel, or 1 on a Reel: 400;
  - `decide` on an over-cap version: 409;
  - an `autoPublish` failure is audited and shown;
  - mobile's full list passes.
- **PR-2 and PR-4:**
  - an approver without `publish.execute` sees every picture, in order;
  - a picture that fails to sign disables Approve;
  - a version change during review shows the banner and keeps the old hash;
  - no Approve while editing (desktop and mobile).
- **PR-3:**
  - a stale `packageHash`: 409;
  - approving with no hash still works;
  - a forced failure rolls both writes back;
  - cancel racing Move, and cancel racing the worker's claim: exactly one wins;
  - every decision names its version.
- **PR-5:**
  - an unknown, archived or other-brand product id when the ids change: 400;
  - an unchanged list with an archived id passes;
  - a product change makes a new version, the approval goes and Quality is queued;
  - after a Creator switch, the card, the filter and the gate agree;
  - the backfill is idempotent.
- **PR-6 and PR-7:**
  - every date writer is audited with its source, and the approver is notified unless they made the change;
  - the decision stores the date; a stale seen date gets 409;
  - a date-only change makes no version, decision, run or auto-publish, and the approval holds;
  - status × permission is covered;
  - web: the brand-zone prefill, a time in a DST gap is refused, "Planned, not booked" shows.
- **PR-8:**
  - parity (spec = rules = save = schedule = publisher slices);
  - publisher payloads per channel.
- **PR-10:** the copied text equals `postText` of the approved body; the zip needs `content.download` and a holding approval, and contains only that brand's keys.
- **PR-11 to PR-13:**
  - a component test per channel form (IG post, carousel, Reel, Facebook, Pinterest, Threads, LinkedIn, X, YouTube);
  - each media change sends an ordered `edit`;
  - two tabs saving from the same version: one gets a 409 and keeps its text;
  - a Creator run during an edit aborts;
  - a save and an approval at the same moment.
- **PR-U:**
  - Ctrl+R or F5 while dirty shows the bar and nothing reloads;
  - "Discard and reload" raises no native dialog;
  - in-app navigation shows the styled dialog;
  - a Playwright listener for native dialogs fails the test if one appears.
- **Browser sizes:**
  - Desktop, 1280 and 1920 px.
  - Mobile, 360, 390 and 768 px: full-width drawer, one-column editor, reorder buttons, footer above the keyboard, 44 px targets.
  - One script per channel, covering a date edit, Move, swapping media, and a DevTools-tampered request being refused.

## 5. Migration and backwards compatibility
- **Drafts without `photoKeys`:** they post no pictures. IG posts, carousels and Pins are refused with "needs an image" when scheduling. The web adds pictures only after approval (`AddPictures`, append only), and mobile's edit can choose pictures. Removing or replacing a picture on the web waits for PR-12 (question 2).
- **Drafts without `videoKey`:** after PR-0, a non-Studio Reel is refused until a video is attached.
- **Attempts already scheduled:** those found by checks (a) and (b) fail at posting with "Nothing was posted" and go back to APPROVED; someone re-schedules them. Pins found by check (d) need an edit after PR-8.
- **Mobile** (shares the API). What breaks:
  - a Reel edit that picks a photo: 400;
  - after PR-8, an over-500 Pin is refused;
  - `sync:shared` overwrites mobile's stale `src/shared`, so mobile needs a typecheck and a new build.

  Everything new in the API is optional or a new field.
- **Deploy order, every PR:**
  1. The PR's migration.
  2. `prisma generate`.
  3. The server.
  4. The web.
  5. Rerun the backfill (PR-5 only).
  6. Mobile follows with its next build.

## 6. Questions for the owner
1. **Hook, slides, script:** remove them, or keep them as creative notes, still re-approved when edited? Should the slide and script blockers (`rules.ts:92-93`) go?
2. **Fixing pictures before PR-12:** add a minimal "remove or replace picture" control earlier, or rely on mobile and the API?
3. **Auto-publish failures:** a bell notification (needs an enum migration), or a line in the panel only?
4. **Date changed during review:** refuse the approval (409), or only record it?
5. **Quick caption edits:** keep them in the drawer, or only on the full page?
6. **Editor URL and flag:** is `/calendar/[postId]/edit` behind a `posteditor` flag right?
7. **Facebook text limit:** leave it unset, or use 2,200?
8. **Brand time zone everywhere:** move New post and the calendar grid in PR-7, or later?
9. **Products per post:** is a cap of 3 when changing products right?

## Owner decisions (2026-12-03, evening)

**Reels:**
1. **Creator rewrite of a Reel:** ask the person whether to keep the same video or upload a new one.
   - Implemented on the branch as: the rewrite carries `videoKey` over with `videoCarried`. Approve needs the "Keep this video" tick (`keepVideo: true`), or the person chooses a new video, which makes a new draft.
2. **Reel upload limits:** Instagram's own Reel limits, verified from Meta's docs, as a separate `reel` upload kind, refused at upload.
3. **Deploy:** server and web together. Phone Reel publishing can break for now: it's testing, and nobody uses it yet.

**Post editor plan questions:**
1. **Hook, slides, script:** keep them as "Creative notes, not posted". Quality only warns on them. Editing them still makes a new version.
2. **Remove picture:** yes, add a minimal Remove picture control early, before the media manager. It saves a new draft, which goes through Quality and approval.
3. **Auto-publish failures:** a line in the post panel **and** a bell notification. That needs a new `NotificationKind` migration.
4. **Date changed during review: REFUSE the approval**, with:
   - a notification about the change;
   - a clear error popup explaining why it was blocked and how to proceed;
   - an **Override** button gated by a new permission in the permission matrix.
5. **Quick caption edits:** keep them in the drawer. The full editor handles pictures, video and bigger edits. Approve is hidden while either is editing.
6. **Editor URL:** `/calendar/<post>/edit`, behind a `posteditor` flag.
7. **Facebook length:** soft limits, no hard cap.
   - up to 2,200: no warning;
   - 2,201–5,000: a subtle advisory;
   - over 5,000: a stronger warning.
   - Saving and publishing are always allowed. A hard limit applies only where the API, the provider or safe storage requires one.
   - A live counter shows the exact posted text, hashtags included. Never truncate silently, and never inherit Instagram's 2,200.
   - Thresholds live in `CHANNEL_SPEC`, with the same rules in the web and on the server. Editorial warnings never block.
8. **Calendar grid time zone:** a small, SEPARATE change now, before the drawer rework.
   - **Scope:** brand-zone grouping and display for month and list views, Today, day selection and positioning, a brand-local New-post prefill, date filters and same-day conflicts.
   - **Unchanged:** UTC storage.
   - **Edge cases:** month and year boundaries, and DST.
   - **Tests:** Kolkata, Paris, and a browser zone that differs from the brand's. 01:00 on 3 Dec in Kolkata must show on 3 Dec.
   - **Reuse `lib/zoned-time.ts`.** New post, Post details and Calendar must all agree.
9. **Products per post on a manual change:** up to **10**.
