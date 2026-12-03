# Post editor plan: four-lens review

Reviewed 2026-12-03 against current `main` in both repos (server `3850c9a`, web `2f1d735`; the web working tree is clean). Inputs: `2026-12-03-post-editor-plan.md`, `2026-12-03-post-editor-review.md` and `2026-12-04-reels-strict-media-spec.md`. Mobile (`b5f2209`) was read only where the plan claims compatibility.

This review was read-only. No server, migration, AI call or database was run, the local Docker database included. Every SQL judgement below comes from reading the code against `schema.prisma`, without running it. Anything not opened is marked **(unverified)**.

## Line drift since the plan
- **Server.**
  - `server/services/publishing.ts` hasn't changed since `8a088ba`, so every `publishing.ts` line the plan cites still holds.
  - The small-fixes merge touched only `quality.ts`, the e2e seed scripts and tests.
- **Web `release-panel.tsx`.** Lines up to about `:657` are unchanged. After the `AddPictures` hunk they shift by +1: "I posted it" (`PostedByHand`) is `:895` and `:918`, not `:894`.
- **Plan errors, not drift** (these lines come before the changed hunk):
  - the second `AddPictures` call is `:599`, not `:598`;
  - the plan's `:446` (`videoUrl` state) is really `:453`.
- **The date-editor fix has landed** (web `2f1d735`). It changed `post-date-field.tsx`, `lib/zoned-time.ts` and `new-post-dialog.tsx`, with separate date and 24-hour time fields.
  - PR-7's `DateTimeField` reuse and PR-9's `post-date-field.tsx:58-62` reference both need re-reading against it **(not re-read here)**.
- **Other small mismatches:**
  - `ConfirmDialog` is at `components/settings/shared.tsx:57`, not `:56`;
  - the unsaved store is `components/context/unsaved.ts`;
  - the Creator is `server/agents/definitions/creator.ts`: the switch is `:285-297`, the cap `:270-271`.
- **Behaviour drift that matters:**
  - **New post already uses the brand's zone** (web `23ebd5f`, `new-post-dialog.tsx`, with a private `rezone` helper). Open question 8 is partly settled.
  - **`addPhotosEdit` now drops a draft's non-JPEGs on Instagram** (`release.ts:104-108`), and `AddPictures` counts room from the usable pictures. This works with PR-1's exact-list rule (see H2), but only when `short > 0`.

## Findings

### High

**H1 · Correctness, Security · PR-0 · The spec's items 3 and 6 aren't met yet.**
- **Evidence:**
  - `server/youtube/uploads.ts:26-45`, `:55-84`: the slot is `kind: "youtube"`, with up to 2 GB, MP4 or MOV, and YouTube's `youtubeClipProblem` rule. The story picker leaves out `kind: "youtube"` on purpose (`uploads.ts:15-16`).
  - `publishing.ts:114-118`: YouTube checks that the file exists with `mediaSize` before posting. The Reel path signs `target.videoKey` blind (`:949`).
  - Route `edit` schema (`[contentId]/route.ts:31`): `z.object` silently drops unknown keys today.
  - Mobile sends the version's whole body back on edit (`mobile/src/app/posts/edit.tsx:89` → `endpoints.ts:337`), so the body it sends includes `videoKey` on Studio reels and YouTube.
- **Problems:**
  1. The upload path is "(unverified)". If the YouTube slot doesn't fit Reels, PR-0 leaves non-Studio Reels with no video to attach. That disables them, which spec item 6 forbids.
  2. At posting, the plan only compares `t.videoKey` with the version's. Spec item 3 also asks for the asset, workspace and brand to be validated immediately before publishing, and for a missing file to "stop and request correction".
  3. "`videoKey` for `INSTAGRAM_REEL` only" doesn't rule out Studio reels. A person could replace a rendered reel's video through `edit`.
- **Change:**
  - Make the upload slot and verifier take a `kind` and a clip rule (`"reel"` beside `"youtube"`). Put the Reel limits in `CHANNEL_SPEC`, only once the owner confirms them; don't invent them.
  - At posting, add `ownVideoKey(a, key)`, a VERIFIED `MediaUpload` row (`workspaceId`, `brandId`, `key`, kind `reel`) and `mediaSize(key)` before signing. On failure: FAILED, "Nothing was posted. Attach the video again", item back to APPROVED.
  - In `saveDraft`:
    - an unchanged `videoKey` is a no-op on every channel;
    - a changed one is accepted only when `channel === "INSTAGRAM_REEL" && !item.studio`;
    - otherwise 400 with `video.notEditable`.
  - Add tests:
    - a Studio reel `edit` with another `videoKey`: 400;
    - a mobile-style whole-body edit of a YouTube post or Studio reel: passes.

**H2 · Correctness · PR-1 + PR-2 · Legacy drafts get stranded on the web, and Reels with a cover picture can't be approved.**
- **Evidence:**
  - The draft editor sends `photoKeys` only when the version has none (`draft-editor.tsx:112-114`), so the web can't remove a picture.
  - `AddPictures` renders only when `short > 0` (`release-panel.tsx:255`, `:598-599`).
  - `PublishForm` currently hides the problem: `.slice(0, req.maxImages)` and the PNG skip (`:456-458`).
  - `CHANNEL_IMAGES` gives `INSTAGRAM_REEL`, `INSTAGRAM_STORY` and `YOUTUBE_VIDEO` `[0, 0]` (`shared/content-limits.ts:24-29`).
  - A non-Studio Reel's `photoKeys[0]` is its calendar cover (`content/route.ts:69-72`).
  - **How a Reel gets pictures:**
    - Mobile's edit lets a person pick one picture on any channel that isn't a carousel, Reels included (`mobile/src/app/posts/edit.tsx:63`, `:71-72`).
    - The Creator's cap (`creator.ts:270-271`) has existed since `fc9b80d` (2026-11-27). Reels written before that may also carry one **(unverified in data)**.
- **Problems:**
  1. These drafts become impossible to publish, and nothing on the web can fix them until PR-12:
     - an IG post with 2 pictures;
     - a carousel with three JPEGs and one PNG;
     - a Facebook post with 2 pictures.
     With `usable >= min`, `AddPictures` never shows.
  2. PR-1's rule "refuse APPROVED when the version has more pictures than the channel takes" refuses every legacy Reel that has a cover picture. Those pictures never post.
  3. The plan doesn't say whether the save-time cap applies to the keys sent or to the merged body.
     - If it applies to the merged body, a caption-only edit of an over-cap draft fails.
     - If it applies only to sent keys, the cap is bypassed by leaving `photoKeys` out. That is fine, because `decide` gates the count anyway.
- **Change:**
  - Write one helper, `approvedMedia(channel, body)`, that returns `[]` when `max === 0` and `body.photoKeys ?? []` otherwise. Schedule, posting, Move, `autoPublish` and the check queries all use it.
  - Apply the caps at save and at `decide` only when `max > 0`.
  - At save, check `merged.photoKeys` only when `input.body.photoKeys !== undefined`.
  - **If the owner answers question 2 "yes"**, pull a minimal "Remove picture" and "Drop pictures this channel can't post" into PR-2. They save through `edit`: `addPhotosEdit(version, body, [], provider)` already drops the non-JPEGs.
    - This is editing UI ahead of the owner's "then the UI" step, so it needs that answer.
    - If the answer is "no", ship PR-1 with a list of the stranded posts (check (c)) for someone to fix on mobile or through the API.
  - In PR-1, report the real problem (a PNG, or the count) before the generic `media.notApproved`.

### Medium

**M1 · Correctness, Maintainability · §1 · The "build in parallel" claim is wrong.**
- PR-0, PR-1, PR-3, PR-5 and PR-6 all edit the same functions:
  - `saveDraft` (`publishing.ts:498-554`);
  - `decide` (`:556-669`);
  - `releaseState` (`:1359-1477`);
  - the `edit` and `decide` schema (`route.ts:28-38`).
- PR-0 and PR-1 both rewrite `:740-774` and `:886-894`.
- **Change:**
  - Build them one after another in the owner's order. Each branch starts from the previous merge.
  - PR-0 introduces `approvedMedia` and an `approvedTarget(item, latest)` helper; PR-1 extends them.

**M2 · Security, Correctness · PR-0, PR-1 · Move carries an old target forward.**
- `moveBooking` copies `a.target` verbatim (`post-date.ts:174-178`).
- After PR-0 and PR-1, a moved booking that carries a subset, a reorder or a `videoUrl` is caught only at posting. That can be days later, and the post quietly falls back to APPROVED.
- **Change:**
  - In `moveBooking`, rebuild the target from the version with `approvedTarget` (keep `boardId` and story progress). Or refuse with `date.targetStale`.
  - Add a DB test: a tampered booked target, then Move, then posting. Nothing posts, and Move tells the person why.

**M3 · Correctness, Maintainability · PR-5 · The product card and its validation.**
- **Evidence:**
  - `linked` is computed only for `AWAITING_APPROVAL`, `APPROVED` and `SCHEDULED` (`publishing.ts:1394-1399`). For a draft or a published post it is `[]`.
  - `linkedProducts` is "the only way content code reads products" (`server/catalog/linked.ts:56-66`). It maps archived and variant rows.
  - `storedProductIds` (`server/content/workflow.ts:90-95`) validates and normalises ids through `linkedProducts`, but it isn't exported and throws `WorkflowError` 422.
    - It returns **representative** ids.
    - It accepts an archived id that has a live successor. That contradicts the plan's test "archived id: 400".
  - The cap is the shared `MAX_IDEA_PRODUCTS = 3` (`shared/contract/content-workflow.ts:23`).
  - The blog's `checkProducts` (`server/blog/articles.ts:90-96`) does a raw `product.count`. It doesn't resolve variants, and it answers 404.
- **Change:**
  - `releaseState` calls `linkedProducts` whatever the status.
  - Extract the `linkedProducts` check into a shared, exported helper that throws `PublishingError` 400. Workflow and `saveDraft` then share it.
  - `saveDraft` checks only the **added** ids. An archived id the person kept doesn't block adding another.
  - The owner picks one meaning for an added archived id with a live successor: store the successor, as the workflow does (recommended), or refuse it. Align the plan's test with that choice.
  - Use `MAX_IDEA_PRODUCTS`, not the planner's private `MAX_POST_PRODUCTS`.
- **Also:**
  - Studio reel bodies carry no `productIds`, so the gate reads none while `item.productIds` has some. Say whether that is intended.
  - `textOf` (`publishing.ts:531-533`) drops `needsConfirmation` on a product-only or `videoKey`-only change. Exclude both from `textOf`, the way `photoKeys` is.

**M4 · Correctness · PR-6 · Date history: missing writers, and notices nobody needs.**
- **Missing writers:**
  - `createYouTubePost` (`server/youtube/posts.ts:70`);
  - the Planner (`server/agents/definitions/planner.ts:258`).
- **Noisy notices:**
  - **Publish now** sets `scheduledFor = runAt`, which is now (`publishing.ts:791`).
  - **"I posted it"** sets `scheduledFor = new Date()` (`manual-post.ts:103`).
  - With the plan's rule, both notify the approver of a "date change".
- **Change:**
  - Record a `create` source for every creator, or drop `create` and add `scheduledFor` to the `content.create` audit metadata. The second is simpler.
  - Notify only when the new date is a future reschedule by someone other than the approver. Publish now and manual posts write history but send no notice.

**M5 · Maintainability, Correctness · PR-U · The size and the semantics are underestimated.**
- **Call sites:** there are 22 `okToDiscard()` call sites plus the link handler. The plan's "context, products and campaigns" covers most of them. Two are unnamed: `new-brand-dialog.tsx:52` and `project-list.tsx:155`.
- **Sync API:** "Synchronous `okToDiscard()` returns false and remembers a continuation" breaks the sites that already reverted a popstate (`workspace.tsx:193`, `use-guarded-peek-param.ts:48`). It also breaks the boolean `sign-out-item.tsx:17` returns to its menu.
- **Callbacks:** `ApproveForm` (`release-panel.tsx:293`) and `PublishForm` (`:473`) register guards with no save or discard callback, so the bar's "Save" never applies to them.
- **Change:**
  - Split it:
    - **PR-U1:** an async `confirmDiscard(): Promise<boolean>` on the existing `ConfirmDialog`, used directly rather than rebuilt, and every call site migrated (popstate sites re-navigate on confirm);
    - **PR-U2:** the bar, and the store holding `{label, save?, discard?}`. Keep the callbacks in a ref so a render doesn't re-register.
    - **PR-U3:** the reload keys.
  - Size: L in total.

**M6 · Correctness, Performance · §3 · The SQL.**
- **Check (c) fails at parse.** `i.channel LIKE 'INSTAGRAM%'` runs on the `ContentChannel` enum, and Postgres has no `LIKE` operator for an enum. Use `i.channel::text LIKE 'INSTAGRAM%'`, or better `i.channel IN ('INSTAGRAM_POST','INSTAGRAM_CAROUSEL')`. Stories and Reels don't post `photoKeys`.
- **Check (a):**
  - It flags legacy Reels (cover in `photoKeys`, target `[]`) that will pass posting.
  - It misses targets with `links` or `imageUrl`.
  - Compare against `approvedMedia`, and add this **(untested)**:

    ```sql
    OR (jsonb_typeof(a.target->'links') = 'array' AND jsonb_array_length(a.target->'links') > 0)
    OR a.target->>'imageUrl' IS NOT NULL
    ```
- **What checks out:**
  - The table names are the model names (`schema.prisma` has no `@@map`).
  - `productIds` is `String[]`, which is `text[]` (`schema.prisma:988`). The backfill's `ARRAY(SELECT jsonb_array_elements_text(...))` is `text[]` and `IS DISTINCT FROM` handles NULL.
  - Checks (b) and (d) read correctly. In (d), an empty or missing `hashtags` falls to 0 through `COALESCE`. `length()` counts code points where JS counts UTF-16 units, so emoji-heavy pins differ slightly; that's acceptable for "approximate".
- **Performance:** the backfill, (c) and (d) run `DISTINCT ON` over the whole `ContentVersion` table, JSON bodies included. Story frames and reel scenes make those bodies large, so the sort can spill on a big table.
  - Use `JOIN LATERAL (SELECT body FROM "ContentVersion" WHERE "contentItemId" = i.id ORDER BY version DESC LIMIT 1)`, which reads the `@@unique([contentItemId, version])` index.
  - Filter the items first (status, channel). Batch the backfill by `id` range if a brand has thousands of posts.
- **Backfill race:** it takes no per-post lock. A version committed while it runs can be overwritten with the older ids. Rerunning it after deploy (already in the plan) fixes that; say so.

**M7 · Correctness · §4 · The test setup can run nothing, or call real AI.**
- **No database means no tests.** Without `TEST_DATABASE_URL`, `test:db` runs nothing and passes (`vitest.db.config.ts:10-11`, `passWithNoTests`).
- **Real AI (likely; not run).** Prisma 6 reads `.env` and doesn't override variables already set (the comment at `vitest.db.config.ts:29`). `.env` holds `OPENAI_API_KEY`, so "leave it unset" probably isn't enough.
- **Change:**
  - Add `OPENAI_API_KEY: ""` to the vitest DB config's `env` block, beside `DATABASE_URL`. On Windows, an empty variable in a shell prefix may not reach the child process.
  - Run with `TEST_DATABASE_URL=postgres://…@localhost:55432/sma_test_<pr>`, and check that the count of tests run is above 0.
  - Start Playwright servers with `DATABASE_URL` pointing at `sma_local` and `OPENAI_API_KEY=` set empty.
  - Add a one-line guard test that `aiProviderName() === "mock"`.

**M8 · Performance, Correctness · PR-9 · `usePostView` merging the two GETs.**
- **What each GET does:**
  - `GET content/[id]` makes one Pinterest boards call per account for publishers on every read (`[contentId]/route.ts:86-93`), and its `releaseState` writes (B-S9).
  - `GET content?id=` signs every picture on every read (`content/route.ts:75`).
- **Problem:** merging the two on the panel's poll (`JOB_INTERVALS.publishing`, 5 s while a post is going out) adds Pinterest calls. It also adds re-signed links, which reload pictures and restart the Reel and YouTube video.
- **Change:**
  - Keep two fetch cadences inside the hook: the list row on version change, steadied through the existing `createLinkCache` (`use-steady-links.ts`); the release state polled.
  - Add `?boards=0` for polls.
  - Key `<video>` on `videoKey`, or keep the earlier signed link while it is still fresh.

**M9 · Maintainability · PR-8 · The size, the scope and the sync.**
- **Size:** PR-8 changes rules, save, schedule, the publishers and `content-limits`, moves `postText`, and adds parity tests. That is too big for one review.
- **Change, three PRs:**
  - **8a:** `shared/channel-spec.ts` with derived `content-limits` exports and the parity test, with no behaviour change;
  - **8b:** the consumers (rules, `saveDraft`, schedule, the Pinterest slices), with the behaviour changes listed;
  - **8c:** move `postText` to `shared`.
- **Scope:** keep UI copy (`label`, `note`) in the web. `shared` holds facts only: limits, posted fields, media and alt text.
- **Sync:** `sync:shared` deletes and recopies `../mobile/src/shared` (`scripts/sync-shared.mjs:8`, `:24-26`). That conflicts with the web-only rule.
  - Mobile's `typecheck` runs `scripts/check-shared.mjs`, which compares its `.hash` with the server's (`mobile/package.json:59`).
  - So either sync mobile too and accept its typecheck and build follow-up, or point `MOBILE_DIR` at a scratch folder. In that case, mobile's typecheck fails "stale" until mobile syncs.
  - The owner picks; the plan should say which.
- **Table fixes:**
  - Threads' 500 comes from `CHANNEL_TEXT_MAX`; the publisher (`publishers.ts:177`) doesn't cut it.
  - YouTube's description includes the AI line (`post-text.ts:19-22`).
  - Facebook already gets the 2,200 caption blocker through the rules' default (`rules.ts:61`).

**M10 · Security · PR-10 · The zip must match the story package's gates.**
- `storyPackage` (`stories/by-hand.ts:70-81`) requires all of these, and the plan names only the first two:
  - the APPROVED status;
  - `currentApproval`;
  - `productGate`;
  - a rate limit of 20 per person per hour;
  - a `content.package.download` audit row (`stories/[contentId]/package/route.ts:21-30`).
- **Change:**
  - Use the same five gates.
  - Restrict the zip to `LINKEDIN_POST` and `X_POST`.
  - Take the keys from `approvedMedia` and filter them with `ownMediaKey`.
  - Reuse `zipStream`, moved into a helper. Allow `.png` names (LinkedIn and X accept PNG).
  - Authorisation is `content.download` through `authorizeBrandRoute`, which is brand-scoped, so tenancy holds.

**M11 · Migration · §5 · PR-0's deploy window.**
- With the server deployed before the web, the old web still sends `videoUrl` for non-Studio Reels (`release-panel.tsx:517`) and has no clip picker. Every non-Studio Reel publish from the web gets a 400 until the web deploys.
- The other PRs' "server, then web" order is safe:
  - PR-1 refuses only the edge cases it is meant to;
  - PR-6's column is added before the server needs it;
  - PR-8's paired web commit is enforced by web's `check-shared` typecheck.
- **Change:** deploy PR-0's server and web together, with the web immediately after the server, and say so in the plan.

**M12 · Maintainability · §2 · PR sizes beyond PR-8 and PR-U.**
- **PR-9 (L).** Split it:
  - **9a:** `usePostView`, with `MediaStrip` and `ProductCard` as sections, plus the footer;
  - **9b:** the calendar inspector moving to the resizable peek (`calendar-board.tsx:22`).
- **PR-11 (L).**
  - **11a:** the route, the flag, the shell and the save flow, with the text channels (IG, Facebook, Threads, LinkedIn, X);
  - **11b:** Pinterest and YouTube, reusing `youtube-post-fields.tsx`.
- PR-0, PR-1 and PR-5 (M) are reviewable as they are.

### Performance notes asked for
- **`releaseState` with products.**
  - The payload is small: at most 3 products per change (legacy up to 20), about 10 fields each, under about 2 KB.
  - The cost is the queries. With M3, `linkedProducts` (2–3 queries) runs on every read, in every status. The panel polls only while a post is going out (`done: notGoingOut`, `release-panel.tsx:108`), so this is acceptable.
  - Skip `linkedProducts` when the body has no `productIds`.
- **`CHANNEL_SPEC` in the shared bundle.**
  - `shared/index.ts` is an `export *` barrel imported by client components.
  - A spec of 10 channels is a few KB of data. `post-text.ts` imports nothing, so moving it adds no dependency.
  - Keep labels and UI copy out (M9), and nothing in `channel-spec.ts` should import server code.

### Low
- **L1 · Maintainability · PR-3 and PR-4 · The server-side `packageHash` adds nothing.**
  - `decide` already refuses any version but the one sent (`assertDecidable`, `publishing.ts:680`).
  - Versions are immutable, and `packageHash` is a function of item id, channel, version id and body, so a pinned version number already pins the package.
  - **Authorisation:** an optional `packageHash` on `decide` is not an enforcement control. A direct caller just leaves it out, and `content.approve` is already checked per brand (`[contentId]/route.ts:76`).
  - **Change:**
    - Drop B-S5's server part from PR-3; it keeps B-S7 and B-F13.
    - PR-4 pins `version` at mount. It then no longer depends on PR-3.
  - The banner is the real fix.
- **L2 · Correctness · PR-3 · Cancel and its job.** In the new transaction, re-read the attempt after `lock()`. Also retire its PENDING job the way `moveBooking` does (`post-date.ts:173`), so the queue doesn't keep a dead job.
- **L3 · Correctness · PR-4 · The Reel page.** It passes `approveFirst` (`release-panel.tsx:204-213`), and its approve-then-publish path also needs the pin and the hide-while-editing rule.
- **L4 · Correctness · PR-2 · Pictures on video channels.** For Reels, YouTube and stories, `MediaStrip` should show the video or frames, not legacy `photoKeys`.
- **L5 · Security · B-S10 · A Pinterest pin with no link of its own goes to the brand's website at posting** (`pinDestination`, `publishing.ts:466-468`).
  - The approval doesn't cover that, and the approver isn't shown it: the panel shows only `pinLink` (`release-panel.tsx:183`).
  - **Change:** show "Leads to the brand's site: …" in the approval line.
- **L6 · Security, Accessibility · PR-U · Reload keys.**
  - There is no way to abuse it: the handler is same-origin.
  - **Limits on the handler:**
    - attach it only while something is dirty;
    - ignore `e.repeat`;
    - use Cmd on macOS and Ctrl elsewhere (Ctrl+R isn't reload on a Mac);
    - don't intercept while another modal owns focus.
  - **The dialog:**
    - make it `role="alertdialog"` with a focus trap, returning focus where it was;
    - leave `aria-live="polite"` on the bar only.
  - "Discard and reload" must call `releaseUnloadGuard()` first, as the plan says.
- **L7 · Migration · Question 3 · Adding `PUBLISH_PROBLEM` to `NotificationKind`.**
  - An older server reading a notification with an unknown enum value fails in Prisma **(unverified for this version)**.
  - So every reader is deployed before the first write; EC2 shares Neon.
  - This favours "a panel line only".
- **L8 · Correctness · PR-11 · The editor URL carries no brand.** A link opened under another active brand gets a 404. Say "This post belongs to another business" and offer to switch.
- **L9 · Maintainability · Reuse.**
  - Move `rezone` (`new-post-dialog.tsx`) into `lib/zoned-time.ts` before PR-7 uses the same conversion.
  - Reuse `usablePhotos` and `addPhotosEdit` (`release.ts`) in PR-12.
- **L10 · Migration · PR-6 · The new column is safe.** `ApprovalDecision.scheduledFor` is nullable with no default. Prisma names its columns in both INSERT and SELECT, so an older server ignores it. This is consistent with how `POST_DATE` and other columns were added.

## Security: what's left after PR-0, PR-1 and PR-3 (with H1, H2 and M2 applied)
- **Direct API:**
  - `publish` takes only the exact list;
  - `videoUrl`, `imageUrl` and `imageLinks` are refused;
  - `edit` checks `videoKey` and `productIds` against the brand.
- **Already-booked attempts and Move:** refused at posting. With M2, Move also refuses or rebuilds the target.
- **Retries:** the publish job has `maxAttempts: 1`, so a "Try again" is a new schedule through the same checks.
- **A YouTube resume** reuses the session the validated first run made. That's acceptable.
- **`postRest`** rebuilds a story target from the sealed version's frames (`publishing.ts:1318-1324`). Posting re-checks the seal (`:874-879`). Sound.
- **`autoPublish`** goes through `schedulePublication`. Sound.
- **Mobile:**
  - `publish` sends the full ordered `photoKeys` (`endpoints.ts:538`);
  - its approve-then-publish uses `decide` without a hash, which still pins the version.
  - A mobile Reel edit that picks a photo gets a 400, which the plan already notes.
- **Still open:**
  - L5, the pin destination fallback;
  - manual LinkedIn and X, which by nature can't be enforced. PR-10's copy helps.

## Test plan gaps against the owner's list
- **Media replacement:** replace a picture after approval. Expect a new version, the approval gone, a Quality run queued, and the old booking refused.
- **Quality reruns:** add explicit route-level assertions that `edit` with a picture, video or product change queues a Quality `AgentRun`. A date-only change, `planBoard` and `setOwner` queue none and keep the approval.
- **Direct API:**
  - Move with a tampered target (M2);
  - `publish` with `videoUrl` on a Reel;
  - `edit` changing a Studio reel's `videoKey`;
  - `productIds` from another brand or workspace.
- **Mobile compatibility:** a whole-body mobile edit, with `videoKey`, `productIds` and `needsConfirmation` unchanged, still saves on every channel.
- **The small fix:** a PNG carousel, then `addPhotosEdit`, approve and schedule. The exact list passes.
- **Legacy drafts (H2):** Reel cover `photoKeys` don't block `decide`; an over-cap IG post can be fixed from the web after PR-2.
- **Per-channel E2E:** Facebook, Threads, LinkedIn and X need scripts, not only component tests. "One script per channel" should name all nine channels.

## Plan corrections
1. **§0, §2 drift:** fix the web line numbers (`:453`, `:599`, `:895`, `:918`, `shared.tsx:57`) and the paths (`components/context/unsaved.ts`, `server/agents/definitions/creator.ts`). Note New post's brand zone (`23ebd5f`) and the landed date-editor fix (`2f1d735`).
2. **§1:** replace "built in parallel" with a sequential build. One explicit merge order:
   1. PR-0
   2. PR-1
   3. PR-2, with "Remove picture" if question 2 is answered "yes"
   4. PR-3, B-S7 and B-F13 only
   5. PR-4
   6. PR-5
   7. PR-6
   8. PR-7
   9. PR-8a, PR-8b and PR-8c
   10. PR-9
   11. PR-10
   12. PR-U1, PR-U2 and PR-U3
   13. PR-11
   14. PR-12
   15. PR-13

   PR-4 no longer depends on PR-3 (L1).
3. **PR-0:** add the parameterised Reel upload kind, the posting-time asset checks, and the `videoKey` editability rule (H1). Do not ship PR-0 until a Reel can attach a verified video in the same PR. Deploy its server and web together (M11).
4. **PR-0 and PR-1:** add the shared `approvedMedia` and `approvedTarget` helpers. Exempt channels with `max === 0`. Define the save cap on merged keys only when they are sent (H2).
5. **PR-1:** order the error messages so the real problem shows first. Move rebuilds or refuses the target (M2).
6. **PR-2:** if question 2 is answered "yes", add "Remove picture" and "Drop unusable pictures" through `edit`. Show video, not `photoKeys`, on video channels.
7. **PR-3:** drop the `packageHash` input. Re-read the attempt and retire its job on cancel.
8. **PR-5:** read `linked` in every status; extract a shared `linkedProducts` check that answers 400, and choose the meaning of an archived id; use `MAX_IDEA_PRODUCTS`; check only the added ids; leave `productIds` and `videoKey` out of `textOf`.
9. **PR-6:** cover the YouTube and Planner writers, or use the `content.create` metadata instead. No notice for Publish now or manual posts.
10. **PR-8:** split into 8a, 8b and 8c; keep labels in the web; say whether mobile is synced or left stale (`MOBILE_DIR`), since its typecheck checks the hash; fix the table (M9).
11. **PR-9 and PR-11:** two cadences, steady links, `?boards=0` on polls; split them into 9a and 9b, and 11a and 11b (M12).
12. **PR-10:** use the five `storyPackage` gates, LinkedIn and X only, keys from `approvedMedia`.
13. **PR-U:** split into U1, U2 and U3; name `new-brand-dialog.tsx:52` and `project-list.tsx:155`; use an async API on `ConfirmDialog`.
14. **§3:**
    - fix check (c): `::text`, or name the IG post and carousel channels;
    - widen check (a) to links and `imageUrl`, and compare against `approvedMedia`;
    - use `LATERAL` and the index instead of `DISTINCT ON`;
    - note the backfill race and the rerun.
15. **§4:** an explicit `TEST_DATABASE_URL`, and `OPENAI_API_KEY: ""` in the vitest env block; assert that tests ran; add the gap tests above.

## Suggested defaults for the open questions
1. **Hook, slides and script.**
   - **Default:** keep them, labelled "Creative notes, not posted", and still versioned, so an edit is re-approved. Lower the slide and script blockers (`rules.ts:92-93`) to warnings, except a Studio reel's script, which is its voice-over.
   - **Why:** removing them touches the Creator prompt, the rules, mobile and Pinterest's title fallback (`publishing.ts:949`). Labelling them fixes B-F6's confusion at no risk.
2. **Fixing pictures before PR-12.**
   - **Default:** yes. Add a minimal Remove and "drop unusable pictures" control in PR-2.
   - **Why:** without it, PR-1 strands legacy drafts on the web (H2).
3. **Auto-publish failures.**
   - **Default:** a line in the panel only, for now.
   - **Why:** there's no enum migration, and no risk of an older server failing on a new enum value (L7). A bell can follow once everything is deployed.
4. **A date changed during review.**
   - **Default:** record it on the decision and notify, without a 409. PR-4's banner also says "The date changed to …" when the polled date differs.
   - **Why:** the owner ruled dates operational, and mobile doesn't send a date. A 409 would refuse an approval over a planner move.
5. **Quick caption edits.**
   - **Default:** keep them in the drawer while the full page is behind its flag, and decide again when the flag is removed.
   - **Why:** removing them now loses a working path.
6. **The editor URL and flag.**
   - **Default:** yes, `/calendar/[postId]/edit` behind `posteditor`, added to `WEB_FEATURE_LIST` (`lib/features.ts:4`). Handle a post from another brand (L8).
7. **Facebook's text limit.**
   - **Default:** add no publish-time cap, and keep today's rules default of 2,200 (`rules.ts:61`).
   - **Why:** another number would be invented.
8. **The brand time zone everywhere.**
   - **Default:** New post is done. Move the calendar grid and the header in PR-9, not PR-7, and share `rezone`.
   - **Why:** it keeps PR-7 to one date.
9. **Products per post.**
   - **Default:** yes, 3, from the shared `MAX_IDEA_PRODUCTS`, applied only when products change.
   - **Why:** it is already the workflow's and the Brief writer's cap.

## Verdict
**Ready with changes.** The order, the architecture and the integrity-first approach are right. Before PR-0 starts:
- fix H1, the Reel upload and posting checks;
- fix H2, the legacy drafts and channels with no pictures;
- make the build sequential (M1);
- fix the test setup (M7).

Fold the rest into the PRs concerned.
