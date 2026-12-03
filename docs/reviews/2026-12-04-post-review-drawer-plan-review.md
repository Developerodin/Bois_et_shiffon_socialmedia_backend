# Review: post review drawer plan (four lenses)

Reviews `2026-12-04-post-review-drawer-plan.md` against the code. Line numbers are from `main`: server `057a8b8`, web `9ff447a`. The branch `approval-pinned` shifts `release-panel.tsx` lines (+112/-29). Nothing was run. Mobile is out of scope.

Severity: **blocker** = fix the plan before D1 starts. **should-fix** = fix before the slice it touches. **nit** = optional.

## What the plan gets right (checked)
- `ContentView` is at `content-panels.tsx:1271-1521`. The header uses `day()` at `:1352`. The brief `dl` is at `:1427-1460`. Slides render as grey cards at `:1496-1505`.
- `ReleasePanel` is 1,126 lines. `AddPictures` is at `:713`, with the shortfall text at `:761`.
- The peek defaults to 560 px with a 400 px minimum (`use-peek.ts:6`, `:11`). The calendar fixes it at 440 px (`calendar-board.tsx:22`, `:113`).
- Instagram sends one alt text for every carousel picture (`publishers.ts:158`). Pinterest cuts title, description and alt text at 100/500/500 (`publishers.ts:206-208`).
- `item.products` is `{id, name}` only (`content/route.ts:122`, `product-filter.ts:57-65`).
- The server, not the web, enforces the rules that matter:
  - `edit` needs `content.create`, `decide` needs `content.approve` and `publish` needs `publish.execute` (`[contentId]/route.ts:78`).
  - Any new version voids the approval: `currentApproval` matches the latest version id and the package hash (`publishing.ts:196-201`).
  - `saveDraft` refuses a stale base version with 409 (`:518`). It also refuses SCHEDULED and non-EDITABLE statuses (`:519-520`).
  - So Add and Remove picture through `edit` cannot bypass versioning or approval. That part of the design is sound.

---

## 1. Correctness

### C1 · D3 drops PR-2's integrity half — **blocker**
- **Evidence:**
  - `draftPhotos` returns `[]` when keys and signed links don't line up (`content-panels.tsx:1205-1209`). The server signs only keys that pass `ownMediaKey` (`content/route.ts:75`).
  - PR-2 (editor plan `:86-90`) required three things:
    - "Picture n couldn't be shown";
    - Approve off unless every picture rendered;
    - `PublishForm` fixes: remove `.slice(0, maxImages)` and the silent PNG skip (`release-panel.tsx:480-482`, `:539`), and show `autoPublishProblem`.
  - D3 says it "absorbs PR-2" but keeps none of them. It also reads "only `item.latest.photoUrls`, in the order of `photoKeys`". When the lists differ, that pairing is wrong.
- **Change:**
  - D3 reads pictures through `draftPhotos`.
  - On a mismatch, it shows a placeholder per key ("Picture n couldn't be shown"), not "No pictures on this draft yet".
  - Approve stays off until every picture rendered (`mediaReady`).
  - Copy PR-2's `PublishForm` bullets and its `autoPublishProblem` line (owner decision 3) into D3 word for word.
  - Keep PR-2's dependency on PR-1 (deploy order).

### C2 · Studio reels, stories and YouTube are missing from the section design — **blocker**
- **Evidence:**
  - `ContentView` branches for Studio (`:1396-1404`) and stories (`StoryFrames`, `:1462-1463`).
  - For a Studio reel, `photoUrls` holds the first scene's photo as a stand-in cover (`content/route.ts:70-73`). `MediaStage` would show it as a post picture.
  - The reel and YouTube video live in `ReleasePanel` (`release-panel.tsx:198-208`). `videoUrl` is sent only for YouTube and non-Studio reels (`publishing.ts:1499`).
  - D4's table has no story row and no Studio reel row.
- **Change:** add a per-format matrix to D1/D3:
  - **Story:** `PreviewSection` renders today's `StoryFrames` unchanged. No `MediaStage`, no Add or Remove.
  - **Studio reel:** the "Made in Reels" block plus the video. No `MediaStage`, no Remove.
  - **Non-Studio reel and YouTube:** the video stage (today's `<video>` and `ReelVideo`), moved into Preview.
  - **Others:** `MediaStage`.

### C3 · The "Approved v2 · draft v3 not approved" header is wrong on `main` and misleading anyway — **should-fix**
- **Evidence:**
  - `saveDraft` sets the item to DRAFT_REVIEW (`publishing.ts:569`).
  - Scheduling needs the latest version and a valid approval of it (`:746`, `:750`). So v2 can never publish once v3 exists.
  - On `main`, a decision on an older version has `version: null` (`:1512`). `approval-pinned` fixes that (B-F13).
  - Today's text already says it right: "The approved draft has changed since. The latest version needs a fresh approval." (`release-panel.tsx:277`).
- **Change:**
  - The approval pill never says "Approved" unless `approvalValid` is true.
  - For a newer draft, show "v3 needs approval (v2 was approved)".
  - List `approval-pinned` as a hard prerequisite of the header, not only as a rebase risk.

### C4 · D2 cannot be "pure" and "one source" as written — **should-fix**
- **Evidence:**
  - Scheduling counts the `mediaKeys` the client sends (`publishing.ts:781-792`), not the approved list. "One source" only works after PR-1 writes `target.media = approved`.
  - Several refusals need the database or the form:
    - `verifiedClip` (`:799`) and `productGate` (`:751`) read the database;
    - the connection check is for the *chosen* `connectionId` (`:756-759`);
    - the board check needs the form (`:801`).
  - `publishBlocker` mixes item-level and form-level reasons: boards loading, uploading, `runAt` (`release.ts:56-73`).
  - The states listed miss several cases:
    - manual channels (`provider` null, `:755`);
    - stories (frames ready, by hand);
    - YouTube (`:765-772`);
    - SCHEDULED and PUBLISHED;
    - the product gate. A product refusal would show "Ready" and then be refused.
- **Change:**
  - D2 **depends on PR-1**, or includes it.
  - Define `publishReadiness(facts)` over pre-loaded facts (`videoVerified`, `gateIssues`, `activeAccounts`, `framesReady`). `releaseState` and `schedulePublication` load those facts with their existing queries.
  - Add the codes `manual`, `product`, `story`, `scheduled`, `published` and `approval`.
  - State that `publishBlocker` keeps only the form-level reasons (board, upload, time).

### C5 · The "stale for up to the 6 s poll" claim is wrong — **should-fix**
- **Evidence:**
  - The release read polls every 5 s (`use-job.ts:25`). It stops once nothing is going out: `done: notGoingOut` (`release-panel.tsx:95-99`, `:117`; `use-job.ts:152`, `:194`).
  - After that it refreshes only on a status or version change (`:119-125`) or after an action.
  - So readiness can stay stale indefinitely. One example: a connection added in another tab.
- **Change:**
  - Restate the failure mode.
  - Optionally refetch the release read on window focus. A connection change happens in Settings.
  - The server still refuses, so this is cosmetic, not a safety issue.

### C6 · D7's footer already exists and is already owned — **blocker**
- **Evidence:**
  - The peek has a sticky footer slot (`peek.tsx:154`). `ApproveForm` portals its buttons into it (`release-panel.tsx:391-424`).
  - The peek and the shell already end above `UnsavedBar` through `--unsaved-bar-h`. The bar sets it (`unsaved-bar.tsx:134-141`). The peek and shell read it (`peek.tsx:79`, `:98`; `app/(shell)/layout.tsx:40`).
  - A second footer component would stack a second Approve button. That button would skip the note rules, the "Keep this video" tick, `ownDraft` and override (`:395-421`).
  - "Schedule" in a footer would sit outside `PublishForm`'s `<form>`. It would also skip its account and board choice and its two-step confirm (`:531-541`).
  - "Save as v{n+1}" already exists in `DraftEditor` (`draft-editor.tsx:219`) and in `UnsavedBar`'s Save (`:95`). A third copy adds nothing.
- **Change:** rewrite D7:
  - One component owns `PeekSlot to="footer"`.
  - For approval it renders `ApproveForm`'s existing buttons.
  - For Schedule and Add picture it only **scrolls to and focuses** the real control.
  - While editing, it moves `DraftEditor`'s own buttons into the footer. Never add a second Save.
  - Drop the CSS-variable work: it is done.

### C7 · Add/Remove picture versus the open editor and status — **should-fix**
- **Evidence:**
  - Today `AddPictures` shows only on an APPROVED post with a valid approval (`release-panel.tsx:263-275`, `:616-617`). In Preview it would show at every status.
  - An Add or Remove while `DraftEditor` is open makes a new version. The editor's save then gets 409 `draft.changed` (`publishing.ts:518`). `ReelVideo` already guards this with `editing` (`release-panel.tsx:687`, `:692`).
  - "Unchanged behaviour, append only" isn't exact. `addPhotosEdit` drops the draft's non-JPEGs on Instagram (`release.ts:104-107`), and the hint says so (`release-panel.tsx:764`).
  - The guard "never on SCHEDULED or PUBLISHED" is too narrow. The server allows only `EDITABLE` (`publishing.ts:472`), so REVIEWED and CANCELLED are excluded too.
- **Change:**
  - Add and Remove are enabled only when `EDITABLE.includes(status)`, `!editing`, `content.create`, and not story, Studio or YouTube.
  - Disabled while editing, with "Save or cancel your edit first".
  - Correct the "append only" wording.
  - Remove sends `photoKeys` in order minus one, through the same `edit` builder (extend `addPhotosEdit`; don't write a parallel one).

### C8 · Missing prerequisites and conflicts with the editor plan — **blocker** (ordering)
- **Evidence:**
  - **`calendar-brand-tz`** changes `content-panels.tsx` by about 96 lines: `day()`, `DayPosts` and `MonthView` get a `zone`. It also changes `month-grid.tsx`.
    - Owner decision 8 says that change goes **before** the drawer rework.
    - The plan mentions only `approval-pinned`.
  - **PR-11** (full-page editor) depends on PR-9 (editor plan `:208`), which this plan replaces. PR-9 also carried `usePostView` and the calendar width. The dependency graph isn't updated.
  - **One date:** PR-7 changes `PublishForm`'s date (`release-panel.tsx:624-631`, a browser-zone `datetime-local`). D1's `ScheduleSection` adds a second date control beside it. This is the "two dates" problem PR-7 exists to fix.
  - **Date changed during review:** owner decision 4 refuses the approval with a popup and an Override behind a new permission. The drawer plan doesn't say where those live (the approval section and the footer). The test "a date change keeps the approval" reads as if it contradicts decision 4. It doesn't (a date-only change keeps the approval; a change *during review* is refused), but the plan should say so.
- **Change:**
  - Step 1 of section 5: merge `approval-pinned` **and** `calendar-brand-tz`.
  - D1 depends on PR-7, or states that `ScheduleSection` is the only date control and `PublishForm`'s date goes.
  - Update the editor plan's graph: PR-11 ◄ D1 + D3 (+ D4).
  - Place the `approval.dateChanged` popup and Override in `ChecksSection` and the footer.

### C9 · D6 targets the wrong file and overstates the work — **should-fix**
- **Evidence:**
  - The popover rows are `DayPosts` in `content-panels.tsx:883-906`, passed as `dayList` (`:941`). They are not in `month-grid.tsx`.
  - `DayPosts` already shows the time, channel, product, stage, account and status, and opens the post on click.
  - `peekInset` already uses the live width (`el.offsetWidth`, `calendar-board.tsx:95`).
  - `INSPECTOR_W` is also the width of the workflow agent peek (`:21`, `:113`). Dropping it changes that too.
- **Change:**
  - D6 = drop `fixedWidth` (agents included, intentionally), plus a thumbnail and "n / min pictures" in `DayPosts`.
  - Size XS–S. Rebase it on `calendar-brand-tz`.

### C10 · Smaller correctness gaps — **should-fix**
- **Pills:**
  - Two pills lose states that `statusText` and `publishIssue` show today: REJECTED, BLOCKED, FAILED, CHECK ("may have posted") and post by hand (`content-panels.tsx:1355`, `:1384-1393`; `release-panel.tsx:249-262`, `:282-289`).
  - Map every status and `publishIssue` to a pill in a table in the plan.
- **Header data:**
  - The header's account (`goesOut.account`) and brand zone (`date.timeZone`) come from the release read, not the list (`publishing.ts:1479-1490`).
  - `goesOut.account` is null for people without `publish.execute` or `content.approve` (`:1490`). Say what shows then.
  - Until the release read arrives, fall back to `day()` in the browser's zone or a skeleton, without a layout jump.
- **Brief:** D1 doesn't place the Products row (`:1436`) or the two no-brief states (`:1455-1459`). Keep both.
- **Validation chips:**
  - `nonJpeg` takes `File`s with a MIME `type` (`release.ts:140-142`), so it can't label stored keys.
  - Use `usablePhotos` and the key regex (`release.ts:121-123`), the same rule as the server (`publishing.ts:792`).
- **Minimum badge:** read it from `CHANNEL_IMAGES` (`web/shared/content-limits.ts:25`). Preview can then render before the release read and doesn't depend on `requirements`.

---

## 2. Security and integrity

### S1 · Approving pictures the approver never saw — **blocker** (same root as C1)
- **Evidence:**
  - Pictures render only in `PublishForm`, which needs APPROVED and `publish.execute` (`release-panel.tsx:263-266`, `:605-613`). So today an approver signs off without seeing them.
  - D3 fixes the visibility, but only if signing failures keep Approve off. See C1.
- **Change:**
  - Make "every picture of the version under review rendered" a precondition of the Approve button.
  - Test it with an approver role that lacks `publish.execute`.

### S2 · Product links and images from the catalogue — **should-fix**
- **Evidence:**
  - D5 adds `url` and `imageUrl` from `Product` (`schema.prisma:1190`, `:1202`). MANUAL products are typed by people.
  - An `href` with an unchecked `javascript:` URL is an XSS vector.
  - Elsewhere the app wraps outbound links with `safeHttpUrl` (`release-panel.tsx:285`).
- **Change:**
  - Render `url` only through `safeHttpUrl`, with `rel="noreferrer"`.
  - Render `imageUrl` only when it is https, with `referrerPolicy="no-referrer"` and `loading="lazy"`.

### S3 · A footer approve or schedule must not be a shortcut — **blocker** (same root as C6)
- A second Approve or Schedule button outside `ApproveForm` and `PublishForm` could skip:
  - the note requirement for override and changes (`:325-330`);
  - `keepVideo` (`:322-323`);
  - `ownDraft` (`:396`);
  - the publish confirm step.
- The server still refuses some of these (`keepVideo`, four-eyes). Not all are server-enforced the same way: the confirm step is UI-only.
- **Change:** see C6. The footer reuses or scrolls; it never re-implements an action.

### S4 · Signed URLs — **nit**
- "View original" in a new tab puts a one-hour bearer URL into history and, without `noreferrer`, into the referrer.
- **Change:** use an in-drawer zoom dialog, as `StoryFrames` does (`content-panels.tsx:1187-1196`). If a link stays, use `rel="noopener noreferrer"`.

### S5 · Permission checks stay server-side — confirmed, no change
- Add and Remove go through `edit` (`content.create`, `[contentId]/route.ts:78`). Upload is `POST media` (`content.create`, `media/route.ts:20`).
- A new version voids the approval (`publishing.ts:196-201`). The pinned hash on `approval-pinned` stops a stale approve.
- Keep the plan's statement that the server is the authority. Add a server test that Remove by a role without `content.create` gets 403.

---

## 3. Performance

### P1 · Signed links change on every list poll — **should-fix**
- **Evidence:**
  - `GET content` signs every picture on every read (`content/route.ts:75`). `signedMediaUrl` signs with the current time (`media.ts:73-86`). The list polls every 6 s (`use-job.ts:236-240`).
  - A large `MediaStage` `<img>` bound to `photoUrls` would re-download the full-size original every 6 s.
  - The helper already exists: `useStableSignedUrl` / `PostThumb` (`post-thumb.tsx:14-31`). Today's `PublishForm` thumbnails don't use it (`release-panel.tsx:610`).
- **Change:** `MediaStage`, its thumbnails, the popover thumbnail and the product card all go through `useStableSignedUrl`.

### P2 · Thumbnails are full originals — **should-fix**
- There is no resized variant. A 10-picture carousel loads up to 10 originals (up to 4 MB each per the upload hint, `release-panel.tsx:764`) just for the thumbnails.
- **Change:**
  - Load the active picture eagerly and its neighbours on demand.
  - Lazy-load the thumbnails, with `decoding="async"` and fixed `width`/`height` for no layout shift.
  - Name the ceiling in a comment: server-side thumbnails if carousels get heavy.

### P3 · D5 fattens the polled list — **should-fix**
- **Evidence:**
  - D5 adds about eight fields per product to every row of `GET content`. That is up to 400 rows (`content/route.ts:59-66`), re-sent every 6 s.
  - PR-5 already puts products on `releaseState` (editor plan `:114`).
  - `releaseState` already loads the linked rows with their stock state for gated statuses (`gateWithLinks`, `publishing.ts:1446-1448`).
- **Change:**
  - Put the card data on the release read only. For non-gated statuses, use one `linkedProducts` call.
  - Leave the list as `{id, name}`.
  - If the list must carry them, extend the existing single `productNames` query (`product-filter.ts:49-54`); don't add another.
  - Either way, no N+1.

### P4 · IntersectionObserver and the anchor strip — **nit**
- One observer on `[data-peek-body]` (`peek.tsx:152`), with `rootMargin` tuned to the sticky header, is cheap.
- Use buttons that call `scrollIntoView`, not `#hash` links. A hash would change the URL, which carries `?post=` state (`calendar-board.tsx:42`).
- Respect `prefers-reduced-motion`.

### P5 · Bundle — no issue
- There are no new dependencies. Split `post-review/` by section. Don't lazy-load the drawer's core.

---

## 4. Maintainability

### M1 · Readiness is computed in three places — **should-fix**
- Today: `release.ts` (`photoShortfall`, `publishBlocker`), `schedulePublication`, and the drawer `ReleasePanel` (`:177-178`).
- D3's chips, D6's "1 / 2 pictures" and the header pill each add another reader.
- **Change:**
  - After D2, the web reads `readiness` for item-level states.
  - The only client-side counting is `draftPictureCount` (`release.ts:129-131`), for list rows that have no release read.
  - Web and server deploy together (owner decision 3), so drop the older-server fallback, or give it a removal date. It doubles the paths.

### M2 · Sharing the release read without new fetches — **should-fix**
- `fetchShared` and `useJob(url, { off: true })` already let a second reader share the release response. `PostDateRow` does this (`post-date-field.tsx:139-140`).
- **Change:**
  - Name this as the mechanism. Add one `useRelease(base, id)` hook used by Header, Preview, Checks and History.
  - Keep exactly one polling owner mounted. Today that is `ReleasePanel`. If editing hides `PublishSection`, the owner must stay.

### M3 · `ReleasePanel` has other callers — **should-fix**
- **Evidence:**
  - The reel page uses it with `approveFirst` (`reels/publish-step.tsx:75`).
  - Two tests render it (`tests/release-panel-add-pictures.test.ts`, `tests/release-panel-reel-video.test.ts`). `approval-pinned` adds `tests/release-pin.test.ts`.
  - Moving `AddPictures`, the video and `History` out would remove them from the reel page. It would also remove them from the "editor without publish" branch (`release-panel.tsx:270-274`).
- **Change:**
  - Split by **extracting** components that both the drawer and `ReleasePanel` render. Don't delete them from `ReleasePanel`.
  - Or list the reel page's new composition explicitly.
  - Add a reel-page regression test, and list the test files to migrate.

### M4 · D1's size and shape — **should-fix**
- D1 moves about 250 lines of `ContentView` and splits a 1,126-line file. It also adds the header, anchor strip and brief changes. That is L, not M, and hard to review.
- **Change:** two PRs:
  - **D1a:** a pure move into `post-review/`, with no behaviour change and snapshots unchanged.
  - **D1b:** the header, strip and brief behaviour.
- Rebase risk drops and the diff reads cleanly.

### M5 · Test plan gaps — **should-fix**
- Add the following:
  - **Permission matrix:** approver without `publish.execute` sees every picture; no `content.create` means no Add or Remove (UI) and 403 (server); viewer only.
  - **Formats:** story drawer; Studio reel drawer; YouTube; non-Studio reel without video; manual LinkedIn and X.
  - **Signing:** a signing failure shows a placeholder and keeps Approve off.
  - **Editing:** Add or Remove disabled while editing; one Save only.
  - **Footer:** exactly one footer owner; no second Approve in the DOM.
  - **Placements:** Overview `board` and calendar `page` (`workspace.tsx:507`, `calendar-board.tsx:118`).
  - **Status table:** REJECTED, BLOCKED, FAILED and CHECK.
  - **Approval rules:** Remove on APPROVED gives a new version, approval gone, Quality queued (server DB test); `approval.dateChanged` popup and Override.
  - **Stable pictures:** the same `src` across two list polls.
- Keep the rule: local Docker DB `sma-testdb:55432` only, no Neon, the mock AI, `fetch` stubbed for publishers.

### M6 · Owner questions — **nit**
- Q3 (Remove on APPROVED) is already answered by owner decision 2 ("saves a new draft, which goes through Quality and approval"). Record it as decided.
- Q2 (per-picture alt text): keep one now; it needs a schema change.
- Q4 needs the PR-11 dependency fix from C8 stated in the question.

### M7 · Order and size — **should-fix**
- **Revised order:**
  1. Merge `approval-pinned` and `calendar-brand-tz`.
  2. **D1a** (pure move) ‖ **PR-1**.
  3. **D2** (after PR-1) ‖ **D1b**.
  4. **D3**, with PR-2's integrity items.
  5. **D7**, rewritten per C6.
  6. **D6** (XS–S).
  7. **D5**, on the release read, after PR-5.
  8. **D4**, after PR-8.
- The estimate of 6–8 days is plausible only with D1 split and D7 shrunk.

---

## Verdict
The direction is right. Real pictures go in the middle, approval is separate from readiness, and the server stays the authority. Remove and Add through `edit` are safe by construction.

The plan isn't ready to start. Four blockers need fixing in the plan first:
- **C1/S1:** keep PR-2's "Approve only when every picture rendered".
- **C2:** add a format matrix for stories, Studio reels and video.
- **C6/S3:** D7 must reuse the existing footer, never add a second Approve or Schedule.
- **C8:** merge `calendar-brand-tz` first and fix the PR-7/PR-11 dependencies.

Also give D2 a dependency on PR-1 and use `useStableSignedUrl` for every picture.
