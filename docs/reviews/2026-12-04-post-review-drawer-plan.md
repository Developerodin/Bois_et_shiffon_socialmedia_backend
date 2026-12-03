# Post review drawer: refinement plan (draft; four-lens review pending)

Written 2026-12-03 evening. It responds to the owner's brief "Post Review Drawer & channel-specific post preview" and the reference images (ChatGPT's numbered-section mock, EasyCarousels and CarouselMaker).

**Relation to the post-editor plan** (`2026-12-03-post-editor-plan.md`):
- This plan **replaces PR-9** (PostView sections in the drawer) and **absorbs PR-2** (the approver sees every picture).
- It reuses PR-8 (`CHANNEL_SPEC`), PR-4 (pinned approval), PR-5 (products), PR-11 (full-page editor) and PR-12 (MediaManager) as they are.
- Nothing here changes the server's publishing checks. The backend stays the authority for media, approval and publishing.

## 0. What the drawer is today (checked against the code)

The drawer is `ContentView` (`web/components/workspace/content-panels.tsx:1271-1520`), with `ReleasePanel` (`release-panel.tsx`, 1,126 lines) appended at the bottom. Today's order:
1. The header (`PeekSlot`, `:1348`): channel, `day()` date (browser zone), draft vN and the status pill.
2. `PostDateRow`, then the owner and the publish-issue banner.
3. `NextStep` or `NeedsAttention`.
4. `QualityCheck`.
5. **Brief:** a seven-row `dl`, always open (`:1427-1460`). Products show as brief *names*, not the catalogue's `item.products`.
6. **Draft:** the caption, hashtags, **slides as grey text cards** (`:1496-1505`), the script, alt text and the Pin link. **No pictures at all.**
7. `ReleasePanel`: the board, approval, then `PublishForm`. It holds the **picture thumbnails**, `AddPictures` (`:713`, the shortfall message `:761`) and the publish blocker. The pictures appear here first, in the publishing area.

**Facts that shape the plan:**
- `item.latest.photoUrls` (signed, in order, the first is the cover) already arrives with the post. The preview needs no new media endpoint.
- **Publishing readiness is worked out in the web** (`release.ts`: `photoShortfall`, `usablePhotos`, `nonJpeg`, `publishBlocker`) from `Release.requirements`. The server works it out again in `schedulePublication`. The two can drift.
- **`item.products`** is `{id, name}` only. The catalogue row has `imageUrl`, `price`, `compareAtPrice`, `inStock` and `stockQuantity` (`product-checks.ts:18`).
- **Drawer width:** the standard peek is already **560 px and resizable** (`use-peek.ts:6`, minimum 400). Only the calendar fixes it at **440 px** (`calendar-board.tsx:22`).
- **Instagram alt text:** the publisher sends **one** alt text for every carousel picture (`publishers.ts:158`).
- **Slide text is not posted** on a carousel. Owner answer Q1 (2026-12-03) keeps hook, slides and script as *creative notes*.
- The calendar's day popover is `components/calendar/month-grid.tsx`. "Create with agents" is its `dayAction` (`content-panels.tsx:947`).
- `UnsavedBar` (PR-U) is fixed to the bottom of the shell, so a sticky drawer footer must sit above it, not under it.

## 1. Target layout (560 px default)

```
┌ sticky header ──────────────────────────────────────────┐
│ TV Unit Fit Checklist Carousel                    [×]  │
│ ◎ Instagram carousel · @bois.chiffons · Wed 16 Dec 14:30 IST │
│ [Approved v2] [Publishing blocked]   draft v3 not approved │
│ Show on calendar                                        │
│ Preview · Content · Product · Schedule · Checks · Publish · History │  ← anchor strip
├ scroll ─────────────────────────────────────────────────┤
│ 01 Preview                          [1 / 2 minimum]     │
│ ┌─────────────────────────────┐                         │
│ │  large active picture 4:5   │ ‹ ›  1 / 1              │
│ └─────────────────────────────┘                         │
│ [1] [+]  thumbnails (the + only when allowed)           │
│ Slide 1 note (not posted): "Measure the wall…"          │
│ Alt text (sent, one for all): …                         │
│ ⚠ This carousel needs at least 2 usable pictures; the   │
│   approved draft has 1. [Add picture] → makes v3, Quality and approval again │
│ 02 Caption and content   caption · hashtags · counter   │
│    ▸ Creative notes (not posted): hook, slides, script   │
│ 03 Product  [thumb] TV unit Oslo · SKU · ₹ · In stock ↗ │
│    Brief: Goal · Audience · Message    ▸ More (visual, questions…) │
│ 04 Schedule  Wed 16 Dec 2026 · 14:30 IST · Booked/Not booked [Change] │
│ 05 Checks   Content quality 6/6 ✓ │ Approval v2 ✓ │ Publishing ✕ 1 blocker │
│ 06 Approval and publishing  (account, approve, publish, by hand) │
│ 07 History  versions · decisions · attempts · date changes │
├ sticky footer (above UnsavedBar) ───────────────────────┤
│ one primary action for the state: Approve v3 / Schedule / Add picture │
└─────────────────────────────────────────────────────────┘
```

**Visual rules:**
- Keep the current palette, white and neutral surfaces, dark primary buttons, type and subtle borders.
- Separate sections with numbered `h2`s and a top border, as today. Don't nest cards. The one exception is the media stage.

## 2. The changes

### D1 · Drawer restructure, sections and anchor strip (web; M). Depends on: nothing.
- Split `ContentView` into section components in a new `components/workspace/post-review/` folder:
  - `ReviewHeader`;
  - `PreviewSection`;
  - `ContentSection`;
  - `ProductBriefSection`;
  - `ScheduleSection` (wraps `PostDateRow`);
  - `ChecksSection`;
  - `PublishSection` (today's `ReleasePanel`, minus the media);
  - `HistorySection` (today's `History`, moved).
- **`content-panels.tsx` shrinks.** Its data fetching stays one `useBrandData` plus the by-id lookup, with no new fetches.
- **Anchor strip:** `<nav aria-label="Sections">` with in-drawer scroll links. The active link is set by an `IntersectionObserver` on the peek's scroller. Each link is 44 px tall and keyboard-reachable.
- **Header:**
  - the channel and format;
  - the destination account (`Release.goesOut.account`);
  - the date in the **brand zone** (`zonedDayTime`, replacing `day()` at `:1352`);
  - two pills: **approval** ("Approved v2", "Awaiting approval v3", "Not approved") and **publishing** ("Scheduled", "Published", "Publishing blocked", "Ready").
  - A line, "Draft v3 isn't approved yet; v2 is", appears when `latestVersion > approved version`.
- **Brief:** Goal, Audience and Message stay open. Ask, Visual, Questions and Angle go under `<details>` "More from the brief". Nothing is dropped.
- **Mode:** Edit mode keeps the in-drawer `DraftEditor` for quick text edits (owner answer Q5). While editing, `PublishSection` hides its approval controls, as `editing` already does, and the footer shows "Save as v{n+1}". "Edit in full page" appears when the `posteditor` flag is on (PR-11).
- **Rebase risk:** `approval-pinned` (PR-3/4) touches `release-panel.tsx`. Merge that branch **before** D1, or D1 moves code under it.

### D2 · Readiness from the server (server S, web S). Depends on: nothing. Parallel with D1.
- **New pure function** `publishReadiness(item, latest, requirements, connections)` in `server/services/publishing.ts`. It returns `{ ready: boolean, blockers: { code, message, action: "addPicture" | "connect" | "chooseVideo" | "chooseBoard" | "shorten" | null }[] }`.
- **`schedulePublication` calls the same function** for its media, connection and text refusals. One source, no drift.
- **`GET …/release`** adds `readiness`. The web shows `blockers[].message` verbatim and maps `action` to a button.
- **Fallback:** an older server without `readiness` falls back to today's `publishBlocker`.
- **Three separate rows in `ChecksSection`:** Content quality (the existing `QualityCheck`, collapsed to "6/6 passed" with expand), Approval (version, by whom, when, and whether the approval still holds: `approvalValid`), and Publishing readiness. **Quality is never shown red for a readiness blocker.**
- **Status text:** "Approved · Publishing blocked", followed by the blocker and its action.
- **Failure modes:**
  - A readiness answer can be stale for up to the 6 s poll. The server still refuses at scheduling and at posting, so stale UI can never publish.
  - A missing connection shows "Connect Instagram" (`CONNECTIONS`), not an error.

### D3 · Carousel and media preview (web; M). Depends on: D1. Absorbs PR-2.
- **New `MediaStage` component**, inspired by the CarouselMaker pager and the mock:
  - a large active picture at the channel's aspect (IG 4:5 box, `object-contain`, so nothing is clipped);
  - ‹ › buttons and ← → keys;
  - "n / total";
  - numbered thumbnails underneath (`role="tablist"`, the active one outlined);
  - a "View original" link that opens the signed URL in a new tab.
  - Pictures are lazy-loaded with reserved space, so the layout doesn't shift.
- **Source:** only `item.latest.photoUrls`, in the order of `photoKeys` (the version under review). No placeholders and no fake media. With no pictures, it shows "No pictures on this draft yet".
- **Validation chips per picture,** using the same helpers `release.ts` uses today:
  - "PNG: Instagram won't post it" (`nonJpeg`);
  - "Over the 10-picture limit";
  - "Cover", on the first picture.
- **Minimum badge:** "1 / 2 minimum" in the section header, from `requirements.minImages`.
- **Slide notes:** for a carousel, the active slide's text shows under the picture as "Slide n note (not posted)", paired by position. Slides beyond the pictures are listed as "Slide notes without a picture". Pairing is by order only, because nothing in the data links slide n to picture n (question 1).
- **Alt text:** one line, labelled by `CHANNEL_SPEC` (sent, one for every picture, or not sent).
- **Missing pictures** move here from `PublishForm`: the shortfall message, "Add picture" (today's `AddPictures`, unchanged behaviour, append only, a new version, needs `content.create`), the format and size line, and "Saving makes v{n+1}: Quality and approval again". `PublishForm` keeps only a one-line pointer: "Fix the pictures in Preview".
- **The dashed "+" thumbnail** (from the mock) shows only when pictures are short **and** the person can add. Otherwise there is no "+".
- **Remove picture (owner answer Q2):** the minimal Remove on a thumbnail. Confirm, then a new version through `edit` with the reduced `photoKeys`, needing `content.create`. Never on SCHEDULED or PUBLISHED.
- **Not here:** replace, reorder, cover choice and the library tray (EasyCarousels' "USED" strip). Those are PR-12 in the full-page editor.

### D4 · Channel previews (shared and web; L). Depends on: PR-8 (`CHANNEL_SPEC`), D3.
- **`ChannelPostPreview`** renders from `CHANNEL_SPEC` only what the publisher sends:

| Channel | Preview |
|---|---|
| IG post | the picture, then the caption, AI line and hashtags (`postText`) |
| IG carousel | `MediaStage`, then the same text |
| IG Reel | the approved video (`Release.videoUrl`, a poster frame, duration if known). A non-Studio Reel with no approved video shows "No approved video", never a publish-time link (PR-0) |
| Facebook | the Page name, the message, 0–1 picture. A note that the link field isn't posted |
| Threads | the text (500 counter), 0–1 picture |
| Pinterest | the picture, title (cut to 100), description (cut to 500) and destination link, as `publishers.ts:206-209` cuts them |
| LinkedIn, X | text with the 3,000 / 280 counter, pictures, "Posted by hand" (PR-10 adds copy and download) |
| YouTube | the existing `YouTubeSummary` with video |

- **`ContentSection`** shows the fields that are posted, each with a `CHANNEL_SPEC` counter (Facebook's soft levels from owner answer Q7: none, advisory, strong warning, never a block). Then a collapsed "Creative notes (not posted)" holds the hook, slides and script.
- **The text comes from the shared `postText`,** so the preview equals what is sent. A parity test compares it with the publisher.

### D5 · Product card (server S, web S). Depends on: PR-5 for the source of truth. It can ship on today's `productIds`.
- `GET content` and `content?id=` add, per linked product: `imageUrl`, `price`, `currency`, `inStock`, `stockQuantity`, `url`, `sku` (if the catalogue has one, otherwise omitted) and `archived`.
- **No extra query per post:** one `findMany` for the page's product ids.
- **`ProductCard`:** thumbnail, name, SKU, price, stock and a link out. An archived or missing product shows "No longer in the catalogue". Gate issues (`productIssues`) show on the card they belong to.
- **Up to 10 products** (owner answer Q9), shown as a compact list after the first two, with "Show all".

### D6 · Calendar inspector width and event popover (web; S). Depends on: D1.
- **Width:** `calendar-board.tsx` drops its fixed `INSPECTOR_W = 440` for the standard resizable peek (560 by default, 400 minimum, `peekMax`).
  - `peekInset` and `CALENDAR_BESIDE_MIN` (720) work from the live width.
  - Below that width the drawer slides over the calendar, as now. On phones it is full width.
- **Popover (`month-grid.tsx`):** each post row shows a thumbnail (the cover or product image), title, channel and account, the status pill and a media state ("1 / 2 pictures").
  - Clicking a post opens its drawer.
  - "Create with agents" stays a secondary day action below the list.

### D7 · Sticky footer (web; S). Depends on: D1, D2.
- One primary action for the state, from `readiness` and status:
  - "Approve v3";
  - "Schedule";
  - "Add picture" (scrolls to Preview);
  - "Save as v{n+1}" while editing.
  - Plus a secondary "Edit".
- It sits above `UnsavedBar` (the bar's height is read through a CSS variable set by the bar) and has a safe-area inset.

## 3. Database changes
**None.** D2 and D5 only add response fields. The response shapes change additively, so older web builds ignore them.

## 4. Tests (all on the local Docker DB, `sma-testdb:55432`; no real AI or publishing)
- **Server:**
  - `publishReadiness` unit table: carousel 1 of 2, PNG on IG, no connection, Pin over 500, Reel without video, ready.
  - `schedulePublication` refuses with exactly the same messages (a parity test).
  - The release route returns `readiness`.
  - Content GET returns product fields with one query.
- **Web units:**
  - `MediaStage`: order, keyboard, n/total, no "+" without permission, chips.
  - Slide-note pairing, including more notes than pictures.
  - The header's approved-version-versus-draft line.
  - The anchor strip's active state.
  - The brief's collapsed fields are present.
- **Browser checks (Playwright on `sma_local` fixtures),** one post per case:
  - IG carousel valid, incomplete, approved, and approved with a newer v3;
  - IG single image;
  - Reel with approved video;
  - Facebook;
  - Pinterest;
  - Threads;
  - LinkedIn;
  - X;
  - quality passed but publishing blocked;
  - a date change keeps the approval;
  - an edit makes a new version;
  - a product card;
  - calendar popover to drawer;
  - a long brief;
  - 1280 px desktop and 390 px phone scrolling;
  - no horizontal overflow.
- Screenshots are looked at, not only asserted.

## 5. Order and size
1. **D1 and D2 in parallel.** First merge `approval-pinned`.
2. **D3**, which shows the real pictures and moves Add picture.
3. **D6 and D7.**
4. **D5**, after PR-5 or on `productIds`.
5. **D4**, after PR-8.

**Size:** D1 M, D2 S+S, D3 M, D4 L, D5 S+S, D6 S, D7 S. About 6–8 working days in all. **D1–D3 deliver the owner's two priorities**: the real preview in the middle, and approval separate from readiness.

## 6. Questions for the owner (asked one at a time)
1. **Slide notes and pictures:** pair slide n's note with picture n by position, labelled "not posted"? Nothing in the data links them. *Recommended: yes, and list extra notes separately.* **Owner, 2026-12-03: yes.**
2. **Per-picture alt text:** our Instagram publisher sends one alt text for every picture. Keep one now, or add per-picture alt text (a server, publisher and schema change, its own PR)? *Recommended: keep one now.* **Owner, 2026-12-03: keep one now. Later, offer a choice between one for all and one per picture (its own server, publisher and schema change).**
3. **Remove picture in the drawer** (from your Q2 "minimal Remove"): allowed on an APPROVED post, making v{n+1} and needing approval again? *Recommended: yes, with a confirm step.* **Owner, 2026-12-03: yes, with a confirm step. Log who removed it (their name, which picture, from which version to which) in the post's history, visible to the approvers and the rest of the team, and show it on the approval for the new version.**
4. **This plan replaces PR-9 and PR-2** in the post-editor plan, and moves "Add picture" out of publishing. OK? **Owner, 2026-12-03: yes.**

## 7. Changes after the four-lens review (2026-12-03, `-plan-review.md`)
These override the sections above where they differ.
- **D3 keeps PR-2's safety half:** a placeholder when picture keys and signed links don't line up (`draftPhotos`, `content-panels.tsx:1205`); Approve stays off until every picture has rendered; PR-2's `PublishForm` fixes and the `autoPublishProblem` line come along.
- **A per-format table** before D1 for stories, Studio reels (their `photoUrls` cover isn't a post picture), non-Studio Reels and YouTube video, and by-hand posts: which sections show and what Preview shows.
- **D7 is dropped as a new footer.** `ApproveForm` already owns the peek footer (`release-panel.tsx:391`) above `UnsavedBar` (`--unsaved-bar-h`). The footer reuses those controls or scrolls to them; no second Approve or Schedule button.
- **Prerequisites:** merge `approval-pinned` **and** `calendar-brand-tz` first. PR-11 now depends on D1–D3 instead of PR-9. `ScheduleSection` and PR-7's date in `PublishForm` become one control.
- **D2:** depends on PR-1, and is a server function (some checks read the database), not pure. Readiness is re-read after every action and on open; the release read stops polling once nothing is going out, so the drawer doesn't rely on a poll.
- **Header:** once v3 exists, show "v2 approved · v3 needs approval" (not "Approved v2"), because v2 can no longer publish.
- **Pictures** load through `useStableSignedUrl`, so the 6 s list poll doesn't re-download them.
- **D5:** product card data comes on the release read, not the polled list; product links go through `safeHttpUrl`.
- **D1 is split:** D1a moves files only, D1b changes behaviour.
- **Owner Q3:** each picture removal is logged in the post's history (who, which picture, vN → vN+1), visible to approvers and the team, and shown on the next approval.
