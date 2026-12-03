# Post editor review (read-only)

Espanda / Bois & Chiffons · 2026-12-03 · engineering and UX review of the web post panel and its server.

## How to read this

- **Scope:** web (`apps/web`) and server (`apps/server`). Mobile is out of scope.
- **Branch state:** `post-dates` was merged into `main` in both repos while this review ran (server `9843fd3`, web `c4a2cb6`).
  - The branch tip and the merged `main` have no code differences: `git diff 9843fd3^2 HEAD` (server code dirs) and `git diff c4a2cb6^2 HEAD` (web) are empty.
  - The only code files changed by the merge are the post-dates files, which were read from the branch.
  - Every other file cited was read on `main` and hasn't changed since.
  - **Every `file:line` here is on current `main`** (server `2f55ffc`, web `c4a2cb6`).
- **Paths:** server paths are relative to `apps/server`, web paths to `apps/web`. `route.ts` means `app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/[contentId]/route.ts`; `content/route.ts` is the list/create route next to it.
- **Method:** nothing was run, no server, browser or database. Every claim comes from reading code. Platform behaviour is stated only as "what the code sends"; anything else is marked *not determinable from code*.
- **Severity:** Critical (unapproved content can go out, or data integrity breaks), High, Medium, Low.

---

## A. Current architecture audit

### A.1 Web components (the post panel)

`ContentView` (`components/workspace/content-panels.tsx:1271-1520`) is the post panel. It is mounted in two places:

- the calendar's inspector, a fixed **440 px** drawer (`components/workspace/calendar-board.tsx:22`, `:113-118`);
- the Overview peek, 560 px by default and resizable from 400 px to 75% of the viewport, capped at 1000 px (`components/workspace/use-peek.ts:6-11`, `components/workspace/workspace.tsx:499`).

On phones the drawer is full width (`components/workspace/peek.tsx:97`).

Top-to-bottom order of one scrolling column:

| # | Block | Component / lines | Notes |
|---|---|---|---|
| 1 | Sticky header: channel, date, version, status chip, Show on calendar / Add date | `content-panels.tsx:1348-1359` | date via `day()` in the browser's zone (`content-panels.tsx:160`) |
| 2 | Date and time row | `PostDateRow`, `post-date-field.tsx:53-173`, mounted `content-panels.tsx:1360` | brand zone, set/change/clear/move, history in `<details>` |
| 3 | Idea, Owner, publish issue | `content-panels.tsx:1361-1394` | |
| 4 | Next step or Needs attention | `content-panels.tsx:1405-1418`; `needs-attention.tsx` | |
| 5 | Quality check | `QualityCheck`, `quality-check.tsx:18-63`, mounted `content-panels.tsx:1421-1425` | |
| 6 | Brief (incl. product **names** only) | `content-panels.tsx:1427-1460` (`:1436`) | |
| 7 | Draft (read) or `DraftEditor` (edit, inline) | `content-panels.tsx:1465-1513`; `draft-editor.tsx:37-215` | read view shows **no pictures** (`:1490-1511`) |
| 8 | Approval and publishing + history | `ReleasePanel`, `release-panel.tsx:106-276`, mounted `content-panels.tsx:1516` | approve actions render in the peek's sticky footer (`release-panel.tsx:364-397`) |

Supporting pieces:

- **`release.ts`:** `publishCalls`, approve then publish (`:6-9`); `publishBlocker` (`:56-73`); `addPhotosEdit`, which adds pictures as a new version (`:102-105`).
- **`PublishForm`** (`release-panel.tsx:443-628`): account, board, video link, the approved pictures, and Now or Schedule with its **own** date-time field (`:606-614`).
- **`AddPictures`** (`release-panel.tsx:645`) and **`PostedByHand`** (`:894-923`).
- **`NewPostDialog`** (`new-post-dialog.tsx`), whose date is in the browser's zone (`:87`, `:251`).
- **`lib/zoned-time.ts`:** wall time ↔ instant conversion.

Data sources on the web. The panel reads one post through two polls:

1. the brand's content list, `GET content` (`useBrandData`, `content-panels.tsx:1273`);
2. the post's release state, `GET content/[id]` (`useJob` in `release-panel.tsx:108` and in `post-date-field.tsx:57`, sharing one URL).

`PostDateRow` mixes them: it takes the status and date from the list and the rules from the release state (`post-date-field.tsx:58-62`).

### A.2 Server API (one route, one action union)

`route.ts` is a single `POST` with a Zod discriminated union of 16 members covering 18 action values (`:27-74`) and a per-action permission map (`:76`).

| Action | Permission | Service | What it changes |
|---|---|---|---|
| `edit` | content.create | `saveDraft` (`publishing.ts:498-554`) | new `ContentVersion`, status → DRAFT_REVIEW, then a Quality run (`route.ts:150-154`) |
| `rewrite` | content.create | Creator / Quality run (`route.ts:155-190`) | new version by the agent |
| `decide` | content.approve | `decide` (`publishing.ts:556-671`) | append-only `ApprovalDecision` bound to the version id and `packageHash`; APPROVED may `autoPublish` (`route.ts:202-205`) |
| `publish` | publish.execute | `schedulePublication` (`publishing.ts:693-792`) | `PublicationAttempt` + job; item → SCHEDULED, `scheduledFor = runAt` (`:787`) |
| `set-date` | brand.read, then checked per status in the service | `setPostDate` (`server/services/post-date.ts:69-147`) | `scheduledFor` only, or the Move swap; audit + notice |
| `cancel` / `posted` / `not-posted` | publish.execute | `settlePublication` (`publishing.ts:1213-1251`) | attempt status, item status |
| `planBoard`, `setOwner` | content.create | `setPlannedBoard` (`:434-447`), `setOwner` (`:410`) | item columns |
| `postedByHand` | publish.execute | `registerManualPost` (`server/services/manual-post.ts:66-108`) | item → PUBLISHED, `scheduledFor = now` |
| `editStory`, `postRest`, `markDone`, `settleFrame`, `byHand`, `duplicate`, `delete` | various | stories | out of scope here |

`GET` returns `releaseState` (`publishing.ts:1354-1472`): decisions, attempts, approval validity, date mode and history, product issues, accounts, and Pinterest boards (`route.ts:79-100`).

Publishing pipeline:

1. **`schedulePublication`** validates approval, the product gate, the account and media. It writes the attempt `target`.
2. **`executePublication`** (`publishing.ts:798-1101`), the job:
   - claims the attempt by compare-and-set (`:802-805`);
   - re-checks the seal and the approved pictures (`:874-889`) and the product gate (`:893-903`);
   - calls `PUBLISHERS[provider]` (`server/integrations/publishers.ts:105-215`).
3. **`autoPublish`** (`server/services/automations.ts:76-111`) books an approved post at its `scheduledFor`, but only at approval time.

### A.3 Data model (what is versioned)

- **`ContentItem`** (`prisma/schema.prisma:974-1030`) holds the operational fields: `status`, `scheduledFor`, `ownerId`, `plannedBoardId/Name`, `connectionId`, `byHand`, plus `productIds` (the brief's) and `campaignId` (never changed after planning, `:989-991`).
- **`ContentVersion.body`** (immutable JSON, `:1098`) holds every content field. It covers: hook, caption, hashtags, slides, script, pinTitle, altText, pinLink, photoKeys, productIds, youtube settings, needsConfirmation, studio scenes and videoKey (`publishing.ts:242`, `:520`).
- **`ApprovalDecision`** (`:1320-1339`) holds `contentVersionId` and `packageHash = sha256(itemId, channel, versionId, body)` (`publishing.ts:166-168`). It does **not** hold a date.
- **`PublicationAttempt`** (`:1351-1377`) holds `contentVersionId`, `packageHash`, `connectionId` and `target`: board, media keys, links, `videoUrl`, `videoKey`. A partial unique index allows one SCHEDULED attempt per item (`prisma/migrations/20261203100100_one_scheduled_attempt/migration.sql:4`).
- **`AuditEvent`** records `content.date.set|clear|move` (`post-date.ts:124-129`), `content.edit` (`publishing.ts:546-551`), decisions (`:653-659`) and publish outcomes.

### A.4 Verdict on the owner's suspected problems (brief §1)

| Suspected problem | Verdict | Evidence |
|---|---|---|
| Long vertical form | **Confirmed** | 8 stacked blocks in one column of a 440 px drawer (A.1). The draft, the main editing surface, is 7th, below Quality and Brief. |
| Date management not integrated | **Partly fixed by post-dates** | One date row now exists. But the publish form has a **second, separate** date field, in another zone and not prefilled (`release-panel.tsx:464-465`, `:518`, `:606-611`). → B-F1 |
| Channels need different fields with a consistent architecture | **Confirmed** | Channel rules are ad-hoc `ch === …` branches in `DraftEditor` (`draft-editor.tsx:129-193`), the publisher (`publishers.ts`) and the rules (`server/content/rules.ts:52-113`). There is no shared field descriptor. |
| Content, media, approval and publishing mixed | **Confirmed** | Pictures appear only inside `PublishForm` (`release-panel.tsx:583-604`), not with the content. Adding pictures (a content change) lives in the publishing form (`:598-600`). |
| Unclear what makes a new version vs what is operational | **Partly** | Server separation is clean (E.1). The UI warns about a new version only for AWAITING_APPROVAL and APPROVED (`draft-editor.tsx:123-128`). Adding pictures from the publish form silently makes a version (`release.ts:102-105`). |
| Approval panel competes with editing | **Confirmed** | `ReleasePanel` and its sticky-footer Approve stay mounted while `DraftEditor` is open (`content-panels.tsx:1477-1486`, `:1516`; `release-panel.tsx:364-397`). → B-U1 |
| Channel requirements poorly organised | **Confirmed** | Requirements are split across `CHANNEL_IMAGES` and `CHANNEL_TEXT_MAX` (`shared/content-limits.ts:14-29`), `publishRequirements` (`publishing.ts:71-75`), the rules, the publisher slices and the editor conditionals. They disagree (B-F7, B-F8). |
| Media, product associations and publishing metadata handling | **Confirmed** | No picture remove, replace or reorder (B-F5). Products can't be edited or inspected (B-F9). Publish-time video and media choices aren't fully bound to the approval (B-S1 to B-S3). |

---

## B. Issues and risks

IDs: S = security / data integrity, F = functional gap, U = UX, A = architecture, O = optional.

### B.1 Critical security or data integrity

**B-S1 · Critical · Any Instagram post or carousel can be published as a Reel with an unapproved video.**
- Where: `server/services/publishing.ts` `schedulePublication` and `executePublication`; `server/integrations/publishers.ts` `INSTAGRAM`.
- The `publish` action accepts `videoUrl` for **every** channel (`route.ts:48`, `:211`).
- In `schedulePublication`'s generic branch, any https `videoUrl` is kept on the target whatever the channel. Only Studio reels refuse one (`publishing.ts:760`, `:762-764`, `:769`).
- The posting-time re-check covers links, `imageUrl` and `media`, but **not `videoUrl`** (`:882-889`). The job passes `target.videoUrl` to the publisher (`:944`).
- The Instagram publisher checks `p.videoUrl` **first** and posts a `REELS` container with it (`publishers.ts:151-154`). The approved image is never used.
- **Result:** someone with `publish.execute` can call the API directly on an approved INSTAGRAM_POST or INSTAGRAM_CAROUSEL, send one approved `mediaKeys` entry plus any `videoUrl`, and publish an arbitrary video under that approval.
- The web never sends `videoUrl` except for non-Studio Reels (`release-panel.tsx:446`, `:517`), so this is direct-API only.
- Facebook, Threads and Pinterest ignore `videoUrl` (`publishers.ts:108-117`, `:174-185`, `:192-214`).
- A grep of `tests/` finds no test that sends `videoUrl` on a non-Reel channel. The only files mentioning it are YouTube, reel and publisher tests. (Found by grep; the test files weren't read in full.)
- **Fix:** tomorrow's planned "reject publish-time `videoUrl`" (HANDOVER, "Tomorrow" item 1) must refuse it on **all** channels, not only Reels. The posting-time re-check must also refuse a target `videoUrl`, to cover attempts already booked.

**B-S2 · High (known; planned for tomorrow) · Non-Studio Reels publish a video nobody approved.**
- The video is a URL typed in the publish form (`release-panel.tsx:573-579`) and accepted at publish (`publishing.ts:762-764`). The approval covers only the body (`packageHash`, `:166-168`).
- The approver never sees the video. `releaseState` returns a video only for YouTube (`publishing.ts:1446`; `release-panel.tsx:184-190`).
- The rules still require a Reel script (`server/content/rules.ts:93`), though a non-Studio script is never posted (`server/content/post-text.ts:19-22`).

**B-S3 · High · Approved-pictures enforcement checks membership only, not the exact set, order or count.**
- `schedulePublication` refuses keys **not** on the approved `photoKeys` (`publishing.ts:752-753`), then counts `media.length` against the channel's [min, max] (`:754-756`). It accepts any **subset, reorder or repetition**:
  - **Duplicates:** for a carousel (min 2) whose approved version has one picture, `mediaKeys: [a, a]` passes. There is no de-duplication between `:748` and `:756`.
  - **Omission:** Facebook and Threads take [0, 1] pictures (`shared/content-limits.ts:27`). Omitting `mediaKeys` posts text only, although the approved version had a picture. (LinkedIn and X never reach this code: `publishing.ts:722`.)
  - **Order:** carousel order is the client's `mediaKeys` order, not the approved order.
- The posting-time re-check has the same membership rule (`:884-885`).
- The web form also posts only the first `maxImages` pictures, without telling anyone (`release-panel.tsx:458`).
- **Fix:** the server should derive the media from the approved version (exact list and order) and stop accepting `mediaKeys`. At minimum, require `mediaKeys` to deep-equal the approved `photoKeys`, after the channel cap is enforced at save (B-S4).

**B-S4 · Medium · Saving doesn't enforce the channel's picture count, so an approved post can fail to book without anyone being told.**
- `cleanDraft` and `saveDraft` check ownership and JPEG only (`publishing.ts:476-496`, `:536-539`). The route caps `photoKeys` at 10 for every channel (`route.ts:31`).
- So an INSTAGRAM_POST version can carry, for example, 3 pictures and be checked and approved.
- `autoPublish` sends **all** `photoKeys` (`automations.ts:106-107`). `schedulePublication` refuses more than the maximum (`publishing.ts:756`), and the error is swallowed (`automations.ts:108-110`).
- The post stays APPROVED with no booking and no notice. The Creator caps its own pictures (`server/agents/definitions/creator.ts:270-271`); people's edits are not capped.
- **Reachability:**
  - **Too many pictures:** reachable by direct API. The web editor sends no `photoKeys` (`draft-editor.tsx:103`), and `AddPictures` checks the limit client-side (`release.ts:121-124`).
  - **A PNG on an Instagram draft (reachable from the web):** saving refuses only *new* PNGs and keeps old ones (`publishing.ts:536-539`). `autoPublish` sends every key (`automations.ts:106-107`), scheduling refuses non-JPEG (`publishing.ts:757`), and the catch swallows it again.

**B-S5 · Low · A new version can replace the one under review without being announced.**
- A new version always moves the post to DRAFT_REVIEW: a person's save (`publishing.ts:545`) and the Creator (`creator.ts:288`) both do. Only Quality returns it to AWAITING_APPROVAL (`quality.ts:159`).
- So the Approve form unmounts and comes back. It doesn't update in place, and what is shown is what gets approved.
- But the 6-second poll can miss the DRAFT_REVIEW window. The panel then goes straight from v2 to v3, and the version comes from the parent's poll (`content-panels.tsx:1516` → `release-panel.tsx:177`, `:370`).
- An approver who read v2 can approve v3 without being told it changed. The server accepts it because it is the latest (`publishing.ts:680`).
- **Fix:** show "v3 arrived while you were reviewing". Optionally send the rendered `packageHash` with `decide` and refuse on a mismatch.

**B-S6 · High · The approver is shown no pictures before approving.**
- The draft read view renders text fields only (`content-panels.tsx:1490-1511`). The post's pictures (`latest.photoUrls`, `content/route.ts:75`, `:138`) are rendered only inside `PublishForm` (`release-panel.tsx:587-596`).
- `PublishForm` shows only once the post is APPROVED and only to people with `publish.execute` (`release-panel.tsx:245-249`).
- So an approver signs off "exactly as shown above" without seeing the images that will publish.
- **Scope:** this is about the web post panel. A grep of the web repo for `photoKeys`, `photoUrls` and `DraftEditor` finds only these other picture surfaces:
  - calendar cards: a 24–32 px **cover** thumbnail of the first picture (`content-panels.tsx:717-719`, `lib/post-card.ts:40`);
  - the Creator's agent drawer: the cover (`components/agents/drawer/creator-outputs.tsx:25`).
- No surface shows all pictures in order to the approver. (`creator.ts:46` mentions an edit screen that swaps pictures; no such web screen was found.)

**B-S7 · Medium · Cancelling a schedule is not atomic and can leave a post stuck.**
- `settlePublication` takes no post lock and no transaction. It sets the attempt to CANCELLED (`publishing.ts:1242-1246`), then sets the item to APPROVED (`:1247`), then writes the audit (`:1248-1250`) as separate statements.
- A failure between the first two leaves the item SCHEDULED with no SCHEDULED attempt. Then:
  - Move refuses with "isn't booked any more" (`post-date.ts:158`);
  - scheduling refuses with "Already scheduled" (`publishing.ts:715`);
  - editing refuses with "This post is scheduled" (`:506`).
- **Fix:** wrap it in `prisma.$transaction` with `lock()`, as `setPostDate` does.

**B-S8 · Medium · Two sources of truth for a post's products.**
- After an approver's "Suggest another product", the Creator writes the new ids into the version body but **keeps `item.productIds` as the brief's originals** (`creator.ts:285-289`).
- The gate, Quality and the approval all read the body (`publishing.ts:216`; `quality.ts:76`, `:91`).
- The calendar's product filter and the post cards read `item.productIds` (`content/route.ts:37`, `:122`).
- So a post can show and filter as product A while it publishes about product B.

**B-S9 · Low · The read endpoint writes.**
- `GET content/[id]` (permission `brand.read`, `route.ts:81`) runs `releaseState`. That can move stale PUBLISHING attempts to PENDING_VERIFY and settle stories (`publishing.ts:1372-1386`).
- Intentional reconciliation, but a read-only role triggers state changes. Document it, or move it to the job runner.

**B-S10 · Low · Media keys are checked by name only.**
- `ownMediaKey` checks the workspace and brand prefix and the file name (`publishing.ts:450-453`). That correctly blocks cross-workspace and cross-brand keys at save (`:489`), at scheduling (`:749`) and when the list signs URLs (`content/route.ts:75`).
- It doesn't check that the file exists or came from the media library. A missing file fails only at the platform. Acceptable; noted.

**Verified as sound:**
- **Edit conflicts:** stale edits get a 409 (`publishing.ts:505`; the editor fixes its base version, `draft-editor.tsx:41`).
- **Date changes:** compare-and-set on the date the person saw (`post-date.ts:97`); a retry with the same request id replays (`:85-93`).
- **Posting:** the attempt is claimed by compare-and-set (`publishing.ts:802-805`); posting re-checks the seal and the product gate (`:874-903`).
- **Status guards:** no content edits on SCHEDULED or published posts (`:506-507`); no board change on scheduled posts (`:440`).
- **Self-approval:** four-eyes rule (`:616-618`).
- **Permissions:** every action is authorised per brand (`server/api/brand-route.ts:15-33`).

### B.2 Functional gaps

**B-F1 · High · Two date pickers, two time zones; scheduling overwrites the planned date without recording it.**
- `PostDateRow` edits `scheduledFor` in the **brand** zone (`post-date-field.tsx:58`, `:104`).
- `PublishForm` has its own Schedule field. It:
  - starts **empty**, on "Now" (`release-panel.tsx:464-465`), not on the planned date;
  - is read with `new Date(runAt)` in the **browser** zone (`:518`) and labelled with the browser's zone (`:611`).
- `schedulePublication` then sets `scheduledFor = runAt` (`publishing.ts:787`), with no `content.date.*` audit and no approver notice.
- For a team whose browser zone differs from the brand's, the planned 10:00 Paris becomes whatever they type in their own zone. The date history never shows the change.

**B-F2 · Medium · Date history misses most date writers.**
- History reads only `content.date.*` events (`publishing.ts:1364`), which only `setPostDate` writes (`post-date.ts:124-129`).
- These also change `scheduledFor` without them:
  - `schedulePublication` (`publishing.ts:787`);
  - a story's Post by hand (`server/stories/by-hand.ts:41`);
  - `registerManualPost` (`manual-post.ts:103`, which sets it to "now");
  - the initial date from New post (`publishing.ts:311`, `:352`).
- Brief rule "every change goes into immutable history" is therefore only partly met. `AuditEvent` is append-only by convention: there is no update or delete call in `server/` or `app/`, and no database-level guard was found in the migrations.

**B-F3 · Medium · An approval doesn't record the date it approved.**
- `ApprovalDecision` has no date (`schema.prisma:1320-1339`). The decide audit stores `{version, packageHash}` (`publishing.ts:657`).
- The "You're approving v2 to go out Tue 9 Dec, 10:00 …" line is client-side only (`post-date-field.tsx:179-184`). It shows only on the AWAITING_APPROVAL form, not on Approve anyway (`release-panel.tsx:215` vs `:221`).
- Brief §8 says "the approval must name the exact version, content and date". Version and content are bound; the date is not, even as a record. (The HANDOVER lists this as review L3.)
- Recommendation: keep the date operational, but store `scheduledFor` as seen on the decision row, and send the seen date with `decide` so a mismatch can be warned about.

**B-F4 · Medium · Quality's offer findings are judged at the date the post had when it was checked.**
- Offer rows use `max(now, scheduledFor)` (`server/agents/definitions/quality.ts:104-105`). A date change deliberately re-runs nothing (`post-date.ts:14-16`).
- Publishing stays safe: the gate re-judges offers at decide, schedule and posting time (`publishing.ts:622`, `:718`, `:895`).
- But the stored report can still say an offer is valid for a date the post has left.
- Recommendation: label the report "checked for <date>" and re-run only the deterministic offer rows on a date change (no AI). This doesn't break the "no Quality run" rule.

**B-F5 · High · No media management in the editor.**
- `DraftEditor` has no picture field. It sends `photoKeys: []` only when the version names none (`draft-editor.tsx:103`), and otherwise keeps whatever the version had.
- The only way to change pictures is `AddPictures`, shown only when the post is **short** of the channel minimum (`release-panel.tsx:598-600`). It can only append (`release.ts:102-105`).
- There is no remove, replace or reorder, no cover choice, and no per-picture alt text. A wrong picture can't be swapped by a person.

**B-F6 · Medium · People edit, check and approve fields that never publish.**
- The posted text is the caption, the AI line and the hashtags (`post-text.ts:19-22`). The **hook**, carousel **slides** and non-Studio Reel **script** are never posted. The hook is used only as a fallback Pinterest title (`publishing.ts:944`).
- Yet the editor shows a Hook field for Instagram, Facebook, LinkedIn and X (`draft-editor.tsx:162-167`), and the rules **block** a carousel with fewer than 3 slides and a Reel with fewer than 2 script beats (`rules.ts:92-93`).
- Every slide edit makes a new version and needs re-approval, for text that isn't on the post.
- Not determinable from code: whether slide text is meant for designers burning it into images. No such pipeline was found.

**B-F7 · Medium · Alt text: what the editor shows differs from what each publisher sends.**
- **Editor:** hides alt text for Threads (`draft-editor.tsx:188`); shows it for Facebook, Reels, LinkedIn and X.
- **Facebook:** the publisher never sends it (`publishers.ts:113-115`).
- **Reels:** never sent (`:153`).
- **Threads:** sent (`:176`).
- **Instagram carousel:** the same single `altText` goes on every picture (`:158`).
- The rules warn about missing alt text on every channel except Threads and YouTube (`rules.ts:105`).

**B-F8 · Low–Medium · Pinterest text is cut short at publish without warning.**
- The publisher slices the title to 100 and the description, which is `postText` (caption + hashtags), to 500 (`publishers.ts:206-207`).
- The rules check the caption alone against 500 (`rules.ts:85`). `CHANNEL_TEXT_MAX` has no Pinterest or Facebook entry, so scheduling checks nothing (`shared/content-limits.ts:14-19`; `publishing.ts:767-768`).
- A 480-character caption with hashtags is cut off at publish. The editor's counter does count caption + hashtags (`draft-editor.tsx:78`), so the UI warns; the server doesn't.

**B-F9 · Medium · The product association can't be edited or inspected.**
- The `edit` schema has no `productIds` (`route.ts:31`). `saveDraft` carries the previous ids over (`publishing.ts:520`). Only an approver's send-back can switch products (`creator.ts:47-48`, `:261`).
- The panel shows the brief's product **names** only (`content-panels.tsx:1436`). No thumbnail, SKU, URL, price, stock or verified attributes, although `Product` stores `sku`, `url`, `imageUrl`, `price` and `inStock` (`schema.prisma:1182-1204`).
- Written posts take their product from the first picture once, at creation (`publishing.ts:338`). Adding a picture of another product later doesn't update the link.

**B-F10 · Low · Manual LinkedIn and X have no copy or export workflow.**
- The panel says "Post it in the app using the approved text above" (`release-panel.tsx:487`) and offers "I posted it" (`:894-923`). There is no copy-to-clipboard anywhere in `components/workspace` (clipboard is used only in agents, CRM and settings).
- The calendar CSV exports the **latest** version's `caption` field, not the approved posted text with hashtags, and only for dated posts (`content/export/route.ts:42-46`, `:58`).
- There are no picture downloads for posts; downloads exist for story frames only (`release-panel.tsx:806-831`).

**B-F11 · Low · "Claims to confirm" are a warning that a save quietly clears.**
- They show as one warning row (`server/content/product-checks.ts:336-340`). WARN does not stop approval (`publishing.ts:614`).
- Any text change deletes them (`publishing.ts:530-533`), with no per-claim confirmation.

**B-F12 · Low · REJECTED is editable for content but final for dates.**
- `EDITABLE` includes REJECTED (`publishing.ts:460`) and the panel allows editing it (`content-panels.tsx:1300-1301`). The date rules treat REJECTED as final (`shared/post-date.ts:6`).
- An edit moves it to DRAFT_REVIEW (`publishing.ts:545`), after which the date unlocks. Decide which model is intended.

**B-F13 · Low · Approval history names a version only when it's the latest.**
- `decisions[].version` is null unless the decision is on the latest version (`publishing.ts:1452`).

**B-F14 · Low · A future date on an approved, unbooked post doesn't say it won't publish.**
- `autoPublish` runs only at approval (`automations.ts:84`, `route.ts:202-205`). Setting a date on an APPROVED post books nothing, by design.
- The row warns only for **past** dates (`post-date-field.tsx:139`). Users may expect a future date to publish. Show "Planned, not booked: schedule it".

**B-F15 · Low · Different screens use different time zones.**
- The panel header's `day()` (`content-panels.tsx:160`), the calendar grid (`components/calendar/month-grid.tsx:252`, `:348`) and New post (`new-post-dialog.tsx:87`, `:251`) use the browser's zone.
- The date row uses the brand's zone (`post-date-field.tsx:58`). Near midnight a post can sit on different days in different places. The New post part is on the HANDOVER list.

### B.3 UX

**B-U1 · Medium · Approval stays live while editing.**
- With `DraftEditor` open, `ReleasePanel` stays mounted, and its "Approve vN" sits in the peek's sticky footer (`content-panels.tsx:1477-1486`, `:1516`; `release-panel.tsx:364-397`).
- An approver mid-edit can approve the old version. The footer belongs to approval while the editor's Save is at the bottom of the scroll (`draft-editor.tsx:200-211`).

**B-U2 · Medium · Editing sits below review material.**
- In a 440 px column (`calendar-board.tsx:22`), the content is 7th of 8 blocks (A.1). The 8-row caption textarea, slides, alt text and a 10-picture carousel can't share the width.
- Nothing jumps between sections, and the editor replaces the read view inline (`content-panels.tsx:1477`).

**B-U3 · Low · Counters and helper text don't match the rules.**
- The hashtag counter shows 5 for every channel (`draft-editor.tsx:173`), but only Instagram blocks over 5 (`rules.ts:67-72`).
- The caption counter label doesn't say it includes hashtags (`draft-editor.tsx:78`, `:169`).
- The Pin title counter is hard-coded to 100 (`:131`) rather than `CAPTION_LIMITS.pinTitleMax`.

**B-U4 · Low · Slides are one free-text textarea, one per line** (`draft-editor.tsx:176-181`). They aren't paired with the carousel's pictures, so slide n and picture n are never shown together.

**B-U5 · Low · Date entry is a single native date-time field** (`post-date-field.tsx:27`). The time can be changed inside the native control, but there's no time-only quick change and no "same time, other day". The same-channel-same-day warning appears only after saving (`post-date.ts:115-121`; `post-date-field.tsx:152-157`).

### B.4 Architecture

**B-A1 · Medium · No channel descriptor.** Field visibility, labels, limits, what's posted and validation live in five places:
1. the editor conditionals (`draft-editor.tsx:129-193`);
2. the rules (`rules.ts:52-113`);
3. `shared/content-limits.ts`;
4. `publishRequirements` (`publishing.ts:71-75`);
5. the publisher slices (`publishers.ts:206-208`).

They already disagree (B-F6, B-F7, B-F8). A single `CHANNEL_SPEC` in `shared/` should drive all five.

**B-A2 · Low · Media choice is split.** Media is chosen twice: on the version (`photoKeys`) and on the attempt (`mediaKeys`). The second should be derived, not chosen (B-S3).

**B-A3 · Low · Mixed sources of truth.** `PostDateRow` reads status and date from the list poll and rules from the release poll (`post-date-field.tsx:58-62`). A shared post-view model would remove the mixing.

**B-A4 · Low · Products live in two places.** `productIds` is in the version body, but `campaignId` stays on the item (`schema.prisma:989-991`). The schema comment already names the upgrade path.

### B.5 Optional (platform features the code doesn't send today)

- **O1:** Instagram Reels cover or thumbnail; user tags, collaborators, location.
- **O2:** per-picture alt text.
- **O3:** a Facebook link field, video, or more than one image.
- **O4:** Pinterest video.
- **O5:** Threads multi-image or video, reply chains.
- **O6:** X threads.
- **O7:** calendar drag-and-drop through `set-date` (already planned in the HANDOVER).

---

## C. Proposed component hierarchy

This is a recommendation: one shell, with channel modules plugged in from a shared descriptor. No new editor per channel.

```
PostEditorShell (post id, mode: "review" | "edit")    ← one loader: list item + release state merged into one PostView
├─ A  PostIdentityHeader      channel · account · status chip · "v3 (approved v2)" · owner · Show on calendar
├─ B  ProductCampaignSection  ProductCard[] (thumbnail, name, SKU, URL, price, stock, gate issues) + campaign line
├─ C  ChannelContentSection   renders CHANNEL_SPEC[channel].fields via field modules:
│     ├─ CaptionField (counter = what is posted, from postText)   ├─ HashtagsField (channel max)
│     ├─ PinFields (title, destination link, board plan)          ├─ YouTubeFields (existing youtube-post-fields.tsx)
│     ├─ ThreadsFields / ManualChannelFields (LinkedIn, X: copy and export)
│     └─ "Not posted" fields (hook, slides, script) grouped and labelled as notes, or removed (B-F6)
├─ D  MediaSection            MediaStrip (approved pictures, in order, always visible) · MediaManager in edit mode
│                             (add from library, remove, reorder, cover, per-picture alt text where the API takes it)
├─ E  ScheduleSection         the one DateTimeField (brand zone) · Move · history · "planned, not booked" state
├─ F  QualitySection          existing QualityCheck + "checked for <date> on v3" + claims to confirm as a checklist
├─ G  ApprovalPublishSection  ApproveForm (pinned to the version and hash it rendered) · PublishForm (account, board;
│                             time prefilled from E; media read-only from D) · Posted by hand
├─ H  VersionHistory          versions, decisions with their version and date, attempts, date changes (one timeline)
└─ StickyFooter               one context action: Save as v(n+1) (edit) | Approve v(n) (review) | Schedule / Move
```

**Shared pieces to build once:**
- `CHANNEL_SPEC` (in `shared/`): per channel, the fields, labels, limits (what is counted), media [min, max] and types, alt-text support, whether it is posted, and the provider. Read by the editor, `rules.ts`, `cleanDraft`/`saveDraft`, `schedulePublication` and the publishers' slices.
- `PostView`: one client model of the post. It merges `GET content?id=` and `GET content/[id]`.
- `MediaStrip` / `MediaManager`, `ProductCard`, `DateTimeField` (exists: `post-date-field.tsx:19-38`), `StickyFooter` (the peek footer slot exists: `release-panel.tsx:364`).

**Sections, tabs or expandable groups?** Use **sections with a sticky section index** in the drawer, not tabs:
- the approver must read content, media, products and date together before signing, and tabs hide that;
- collapse by default only the secondary groups (Brief, History, passed Quality rows, already done in `quality-check.tsx:40`).

In edit mode, hide G and swap the footer to Save (fixes B-U1).

---

## D. Channel field matrix

Legend:
- **API**: the publisher sends it.
- **Stored**: versioned and approved, but not sent.
- **Manual**: no publishing API; a person posts it.
- **Not implemented**: no code sends or stores it.
- **n/d**: platform capability not determinable from code.

Publisher references are to `server/integrations/publishers.ts`.

### Instagram (post, carousel, Reel; `INSTAGRAM` publisher `:119-172`)

| Field | Status | Evidence |
|---|---|---|
| Caption + hashtags | API | `caption: p.text` (`:153`, `:162`, `:165`); `postText` (`post-text.ts:19-22`); 2200 limit (`content-limits.ts:15`); hashtags over 5 is a blocker (`rules.ts:67-72`) |
| Hook | Stored, not posted | `post-text.ts:19-22`; editor field (`draft-editor.tsx:162-167`) |
| Single image | API | `image_url` (`:165`); 1 image exactly (`content-limits.ts:26`); JPEG only at save and schedule (`publishing.ts:536-539`, `:757`) |
| Carousel images | API, 2–10 | child containers then a CAROUSEL (`:155-163`); count checked at schedule (`publishing.ts:754-756`). Images only: video items not implemented. Order follows client `mediaKeys` (B-S3) |
| Carousel display / reorder / remove | Not implemented | no media field in `DraftEditor`; append-only `AddPictures` (`release-panel.tsx:645`) |
| Carousel slides text | Stored, not posted | `rules.ts:92` requires 3 or more; not in `postText` |
| Approved assets preserved | Partly | membership check only (`publishing.ts:752-753`, `:884-885`); see B-S3 |
| Reel video (Studio) | API, approved | `videoKey` from the version (`publishing.ts:759-761`), signed at posting (`:944`) |
| Reel video (non-Studio) | API, **not approved** | publish-time `videoUrl` (`publishing.ts:762-764`); B-S2. Also usable on posts and carousels (B-S1) |
| Reel script (non-Studio) | Stored, not posted | `rules.ts:93` |
| Reel cover / thumbnail | Not implemented | REELS container sends `video_url`, `caption`, `share_to_feed` only (`:153`) |
| Share to feed | API, fixed `true` | `:153` |
| Alt text | API for images | one value for every carousel child (`:158`) and the single image (`:165`); not for Reels |
| Mentions / user tags / collaborators / location | Not implemented | no such parameters; an @mention typed in the caption is plain text (platform handling n/d) |

### Facebook Page (`META` publisher `:108-117`)

| Field | Status | Evidence |
|---|---|---|
| Text | API | `/feed message` or `/photos caption` (`:113-115`); no channel text limit at publish (`content-limits.ts:14-19`); 2200 in rules (`rules.ts:61`) |
| Image | API, 0–1 | `/photos url` (`:114`); [0, 1] (`content-limits.ts:27`) |
| Several images | Not implemented | max 1 |
| Video | Not implemented | `META` ignores `videoUrl` |
| Link field / link preview | Not implemented | `PostPayload.link` exists (`:17`) but `META` doesn't send it. A link typed in the text gives a preview: n/d |
| CTA button | Not implemented | — |
| Media description / alt text | Not implemented | not sent (`:113-115`), though the editor shows the field (`draft-editor.tsx:188`) |
| Destination Page | API | each granted Page is its own connection with a Page token (`server/integrations/providers.ts:276-286`); no separate parent Meta connection is used to post. Chosen at publish (`release-panel.tsx:532-543`) or planned (`connectionId`, `schema.prisma:1005`) |

### Pinterest (`PINTEREST` publisher `:192-214`)

| Field | Status | Evidence |
|---|---|---|
| Title | API, cut to 100 | `pinTitle \|\| hook \|\| item.title` (`publishing.ts:944`), `.slice(0,100)` (`:206`); blocker if empty (`rules.ts:82`) |
| Description | API, cut to 500 | `postText` = caption + hashtags, `.slice(0,500)` (`:207`); rules count the caption only (`rules.ts:85`); B-F8 |
| Destination URL | API | `pinDestination` → pin link, else brand website (`publishing.ts:466-468`); https only (`content-limits.ts:38-43`) |
| Board | API | `board_id` (`:205`); planned board (`publishing.ts:434-447`; `release-panel.tsx:406`); chosen or created at publish (`:546-571`) |
| Image | API, exactly 1 | `media_source.image_url` (`:210`); [1, 1] (`content-limits.ts:26`) |
| Video | Not implemented | image source only |
| Alt text | API, cut to 500 | `:208` |
| Product (Pinterest product pin) | Not implemented | `productIds` are internal only |

### Threads (`THREADS` publisher `:174-185`)

| Field | Status | Evidence |
|---|---|---|
| Text | API, 500 | `:177`; `CHANNEL_TEXT_MAX.THREADS_POST` (`content-limits.ts:16`); rules (`rules.ts:87`) and publish (`publishing.ts:767-768`) |
| Image | API, 0–1 | `media_type: IMAGE` (`:176`) |
| Alt text | API, but **not editable** | sent (`:176`); field hidden for Threads (`draft-editor.tsx:188`); B-F7 |
| Several images / video | Not implemented | IMAGE or TEXT only |
| Thread structure (replies) | Not implemented | one container, one publish |
| Reply controls and other restrictions | Not implemented | — |

### LinkedIn (manual; `CHANNEL_PROVIDER.LINKEDIN_POST = null`, `publishing.ts:60`)

| Field | Status | Evidence |
|---|---|---|
| Text | Manual | 3000 with hashtags (`rules.ts:90`); publishing refused (`publishing.ts:722`) |
| Attachment (image) | Stored 0–1, Manual | `content-limits.ts:27`; no download control for post pictures in the panel |
| Identity (person vs Page) | Not implemented | no connection; nothing stored |
| Manual instructions | Minimal | one sentence (`release-panel.tsx:487`); "I posted it" + link (`:894-923`; `manual-post.ts:66-108`) |
| Copy / export | Not implemented (copy); partial (CSV) | no clipboard in the post panel; the CSV has the latest caption without hashtags (`content/export/route.ts:42-58`) |

### X (manual; `X_POST = null`, `publishing.ts:61`)

| Field | Status | Evidence |
|---|---|---|
| Text, 280 | Manual | counted as plain characters with hashtags (`rules.ts:89-91`); X's own weighting of links and emoji: n/d |
| Threads | Not implemented | single text body |
| Media | Stored 0–1, Manual | `content-limits.ts:27` |
| Manual workflow, copy and export | As LinkedIn | B-F10 |

YouTube (extra, outside the brief) is the most complete channel: settings in the body, approved `videoKey`, refuses outside media (`publishing.ts:732-739`), and the approver watches the video (`:1446`; `release-panel.tsx:184-190`).

---

## E. Versioning and scheduling assessment

### E.1 Field classification ("Save as vN")

"Save as v{n+1}" (`draft-editor.tsx:201`) sends `edit`. `saveDraft` always creates a new immutable version, moves the post to DRAFT_REVIEW (`publishing.ts:542-545`), and the route starts Quality (`route.ts:153`). The old approval stops holding because `packageHash` covers the whole body (`publishing.ts:166-168`, `:196-201`).

| Field | Class | Where it lives | Notes |
|---|---|---|---|
| caption, hashtags, pinTitle, altText, pinLink, youtube settings | **A content version** | version body | correct |
| hook, slides, script | **A** (but not posted) | body | B-F6: versioned and re-approved for text that never publishes |
| photoKeys (pictures, order) | **A** | body | correct at save; publish-time subset or order not bound (B-S3) |
| videoKey (Studio, YouTube) | **A** | body | correct |
| productIds | **A** | body | correct structurally; `item.productIds` diverges (B-S8); no edit path (B-F9) |
| needsConfirmation | **A** (agent-written) | body | dropped on any text edit (B-F11) |
| scheduledFor | **B operational** | item | correct: excluded from the hash; audited only via `set-date` (B-F2) |
| ownerId, plannedBoardId/Name, planned connectionId, byHand | **B** | item | correct |
| campaignId | **B** (arguably A) | item | never changed after planning (`schema.prisma:989-991`) |
| account (`connectionId`), board, runAt | **C publishing config** | attempt | correct as config |
| mediaKeys | **C, should be derived from A** | attempt `target.media` | B-S3 |
| videoUrl (non-Studio) | **C, should be A** | attempt `target.videoUrl` | B-S1, B-S2 |

### E.2 Owner's date rules (brief §3)

| Rule | Verdict | Evidence |
|---|---|---|
| Unbooked editable posts (planned, brief, draft, awaiting approval, quality blocked, needs attention, approved): set, change, clear or leave undated, with post-edit permission | **Confirmed** | `postDateMode` is "free" for every status but SCHEDULED and the final ones (`shared/post-date.ts:8-10`); needs `content.create` (`:10`; checked at `post-date.ts:96`); clear = `to: null` (`:104` refuses it only for Move) |
| Change the time independently | **Partly** | one native date-time field (`post-date-field.tsx:27`); no time-only control |
| Scheduled: Move needs publish permission | **Confirmed** | `publish.execute` (`shared/post-date.ts:10`) |
| Safe rescheduling; old booking survives a failure | **Confirmed** | one transaction under the post lock (`post-date.ts:82-83`); attempt compare-and-set (`:170-171`) fenced against the worker's claim (`publishing.ts:802-805`); refuses PUBLISHING, PENDING_VERIFY, PARTIAL and a disconnected account (`post-date.ts:153-163`); re-checks approval hash and product gate at the new time (`:165-168`); one-SCHEDULED unique index (migration `20261203100100`). Any throw rolls back. |
| Published, rejected, cancelled read-only | **Confirmed** (REVIEWED too) | `DATE_FINAL_STATUSES` (`shared/post-date.ts:6`); `post-date.ts:95` |
| Date-only change needs no re-approval and never auto-publishes | **Confirmed** | date not in `packageHash` (`publishing.ts:166-168`); no `autoPublish` in `post-date.ts`; route starts no agent (`route.ts:128-132`) |
| Past dates on drafts allowed with a warning | **Confirmed** | `post-date.ts:112-114`; UI hint (`post-date-field.tsx:139`) |
| Past times refused for a Move | **Confirmed** | server `post-date.ts:105`; UI `post-date-field.tsx:106` |
| Same channel, same day: warning not block | **Confirmed** | `post-date.ts:115-121` (counts published posts too); shown only after saving |
| Show the workspace time zone | **Partly** | brand zone, else browser (`post-date.ts:33-34`, `post-date-field.tsx:58`); the publish form, header, calendar and New post use the browser's (B-F1, B-F15) |
| Every change in immutable history | **Partly** | `set-date` only (B-F2) |
| Notify the original approver on reschedule of an approved or scheduled post | **Confirmed for `set-date`** | `post-date.ts:131-144` (the current approval's approver, not themselves, de-duplicated per request). Not for a time chosen in the publish form or a cancel (B-F1). |
| Date change is operational: no version, Creator, Quality or approval invalidation | **Confirmed** | no version write in `post-date.ts`; caveat B-F4 (the stored report can go stale) |
| Content changes (caption, hashtags, media, slides, video) version and need re-approval | **Confirmed except video and publish-time media** | `saveDraft` + hash; exceptions B-S1, B-S2, B-S3 |

### E.3 Content and media edits

- **Text edits:** sound (E.1). One small remaining gap: a version that changed during review isn't announced (B-S5).
- **Adding pictures:** goes through the same `edit` call and makes a new version (`release.ts:102-105`), so it is safe. But:
  - it is reached from the publish form;
  - it is only offered when the post is short of the minimum;
  - the version note about re-approval shows in the editor (`draft-editor.tsx:123-128`), not in `AddPictures`.
- **Removing, replacing or reordering pictures:** impossible today (B-F5). When built, it must go through `saveDraft`, which already versions `photoKeys`, and the publish step must post exactly the approved list (B-S3).
- **Picture limits at save:** missing (B-S4).

### E.4 Product edits: recommendation

- **Make a product change a content change.** It already is structurally: `productIds` sits in the body and therefore in `packageHash`.
- **Add `productIds` to the `edit` schema.** Validate it against the brand's live catalogue (`linkedProducts`, as the gate does at `publishing.ts:222`) and refuse unknown or archived ids.
- **Effects:** saving makes a new version, re-runs Quality (the product rows: price, stock, claims, `quality.ts:91-100`), and needs a new approval. The gate already re-checks at posting.
- **Keep `item.productIds` in step with the latest version**, or stop reading it for display and filtering (B-S8).
- **Persistence today:** the planned-post stage was not inspected for product linking (`planner.ts`, `brief.ts` weren't read for this). From the brief on: brief (`item.productIds`) → v1 body (`publishing.ts:520`; `creator.ts:261`) → Quality (reads the body, `quality.ts:76`, `:91`) → approval (`packageHash`) → attempt (`contentVersionId`) → published post. The chain holds through the body; only the item column and the cards drift.

### E.5 Concurrency and status transitions

| Case | Current behaviour | Evidence |
|---|---|---|
| Two editors save from the same version | second gets a 409, "Someone saved a newer draft" | `publishing.ts:505`; `draft-editor.tsx:41` |
| Two date changes from the same view | one wins, the other gets a 409 | `post-date.ts:97` |
| Date retry (same request id) | replayed, no second notice | `post-date.ts:85-93`, `:139-141` |
| Agent writes while a person edits | Creator and Quality abort if the version or status changed | `creator.ts:278-281`; `quality.ts:154-157` |
| Edit a scheduled post | refused: cancel first | `publishing.ts:506` |
| Approve an older version | refused, "A newer draft exists" | `publishing.ts:680` |
| Approve a version that arrived during review | allowed, without notice, if the poll missed the DRAFT_REVIEW step | B-S5 |
| Cancel racing Move | compare-and-set on both sides; one fails cleanly | `publishing.ts:1242-1246`; `post-date.ts:170-171` |
| Cancel partly written | **post stuck as SCHEDULED** | B-S7 |
| Publish with an extra `videoUrl` | **unapproved video posted** | B-S1 |

---

## F. UX recommendation

### F.1 Layout: Option A now, Option C for editing (recommended)

- **Option A alone** (sectioned drawer) fixes the order and the separation. It doesn't fix the width: a 2200-character caption, a 10-picture carousel with per-picture alt text, product cards and the approval can't share 440 px (`calendar-board.tsx:22`) without heavy scrolling.
- **Option B alone** (a wider drawer) helps review. It hides more of the calendar it opens from, and still mixes editing with approving.
- **Option C** (a dedicated editing workspace) fits long captions, media management and side-by-side channel preview. The peek already supports `fullPageHref` (`peek.tsx:60`, `use-peek.ts:47`). In `calendar-board.tsx:74` only Studio reels set it; the Overview's use in `workspace.tsx` wasn't checked.

**Recommendation: A + C.**
1. **The drawer becomes a sectioned review surface (A).**
   - Order: identity header, media strip, content (read), product card, date, Quality, approval and publishing, history.
   - Raise the calendar inspector from the fixed 440 px to the standard resizable peek (560 px default, 400 px minimum, `use-peek.ts:6-11`).
   - Quick, operational edits stay in the drawer: date, owner, board plan, account.
2. **"Edit post" opens a full-page editor (C)**, `/posts/[id]/edit`, built from the same shell and modules:
   - left: channel fields;
   - right: media manager and a channel-shaped preview;
   - a sticky footer with "Save as v{n+1}" and the re-approval note.
   - On save it returns to the drawer on the new version.
3. **Approving always happens on the review surface, never in edit mode** (B-U1).

### F.2 Interaction rules

- **One primary action, in the sticky footer, chosen by state:**

  | State | Footer action |
  |---|---|
  | edit | Save as v{n+1} |
  | awaiting approval | Approve v{n} (with Ask for changes and Reject) |
  | approved | Schedule for <planned date> / Publish now |
  | scheduled | Move · Cancel |

- **Keep the existing design language:**
  - white cards (`bg-card`) on the neutral page;
  - dark primary buttons for the one footer action, purple (`text-primary`) for accents such as the approval shield (`release-panel.tsx:339`);
  - subtle borders (`border-border`), and the existing type scale (`text-sm` body, `text-xs` helpers).
- **Section headers:** `text-sm font-semibold` as today (`content-panels.tsx:1428`), plus a small status chip on the right: Media 3/10, Quality "Passed with notes", Date "Not booked".
- **Media strip, visible to every reader:** the approved pictures in order, numbered, with their alt text on hover or focus. Fixes B-S6.
- **Approval line:** "You're approving v3, 3 pictures, to go out Tue 9 Dec 10:00 (Paris time) on Instagram @account". Pin it to the hash it rendered (B-S5), and show a banner when a newer version arrives.
- **Date:**
  - one `DateTimeField` in the brand zone;
  - the publish form's time is prefilled from it and edits the same value (B-F1);
  - show "Planned, not booked" for an approved post (B-F14);
  - run the same-day check while typing, not only after saving (B-U5).
- **Counters:** count what is posted, per channel, from `CHANNEL_SPEC`. Label it ("caption + hashtags, 1,942/2,200"). Hide counters a channel doesn't enforce (B-U3).
- **Helper text:** each field says whether it is posted, versioned and re-approved ("Changing this makes v4 and needs approval again") or operational ("No new approval needed").
- **Internal scroll:** keep the peek's fixed header and footer with a scrolling body (`peek.tsx:128`). Add a section index (anchor chips) under the header in the drawer.
- **Manual channels (LinkedIn, X):** a "Copy text" button for the approved posted text with hashtags, "Download pictures", and a 3-step checklist, then "I posted it" (B-F10).

### F.3 Responsive behaviour

- **Phones (<1024 px):** the drawer is full width already (`peek.tsx:97`). Sections stack, the media strip scrolls sideways, and the footer stays sticky.
- **The editor workspace on phones:** one column, preview behind a "Preview" toggle, media manager reordered with up and down buttons (no drag-only controls).
- **Touch targets:** keep 44 px (`h-11`, as the date field uses, `post-date-field.tsx:27`). The HANDOVER notes a 24 px dialog close button to fix.

---

## G. Phased roadmap

### Phase 1: integrity and review drawer (before any new editing UI)

**Server (small, high value):**
1. Refuse `videoUrl` on every channel at `publish`, and at posting time for attempts already booked (B-S1). Fold this into tomorrow's approved-video change (B-S2).
2. Publish exactly the approved pictures: derive `target.media` from the version's `photoKeys`, or require an exact ordered match, and remove duplicates (B-S3).
3. Enforce `CHANNEL_IMAGES` in `saveDraft`. Make `autoPublish` failures visible as a notice or a task instead of `catch {}` (B-S4).
4. Accept a `packageHash` (or version + hash) with `decide` and refuse on a mismatch (B-S5). Store the `scheduledFor` the approver saw on the decision (B-F3).
5. Make `settlePublication` one locked transaction (B-S7).
6. Write `content.date.*` audit rows, and the approver notice where relevant, from `schedulePublication`, `setByHand` and `registerManualPost` (B-F1, B-F2).
7. Keep `item.productIds` equal to the latest version's, or read the body for cards and filtering (B-S8).

**Web:**
1. `PostEditorShell` in review mode inside the existing peek: sections A to H and a sticky footer.
2. A media strip visible to approvers (B-S6).
3. Approval pinned to the rendered hash; approval hidden while editing (B-U1).
4. The publish form's time prefilled from the planned date in the brand zone, so there is one date (B-F1).
5. Read-only product card (B-F9, display only).
6. Calendar inspector at the standard peek width.

**Shared:** `CHANNEL_SPEC` v1, covering limits, media, alt-text support and posted-or-not. Wire it into the editor and `rules.ts` first.

### Phase 2: editing workspace

- `/posts/[id]/edit` with channel field modules driven by `CHANNEL_SPEC`.
- `MediaManager`: add from the library, remove, reorder, cover, per-picture alt text where the API takes it. Every change saves through `saveDraft`.
- Product picker from the catalogue (`productIds` in `edit`, validated server-side).
- Channel preview.
- Decide hook, slides and script: remove them from versioning for channels that don't post them, or label them "notes" (B-F6).
- Claims to confirm as a per-claim checklist (B-F11).
- Quality report labelled with its date, and deterministic offer rows re-run on a date change (B-F4).

### Phase 3: channel extensions (per platform, each one new publisher parameters plus `CHANNEL_SPEC` entries)

- **Manual LinkedIn and X:** copy and export, picture download (B-F10).
- **Instagram:** Reels cover; per-child alt text.
- **Facebook:** link field; video.
- **Threads:** multi-image.
- **X:** threads.
- **Calendar drag-and-drop** through `set-date`.

### Build once, reuse everywhere

- `CHANNEL_SPEC`
- `PostView` loader
- `PostEditorShell`
- `StickyFooter`
- `MediaStrip` / `MediaManager`
- `ProductCard`
- `DateTimeField` (exists)
- `ApprovalSummary` (exists as `approvalSummary`, `post-date-field.tsx:179`)
- `VersionTimeline`

---

## H. Tests

All database tests and browser checks should run against the local Docker test database (`sma-testdb`, port 55432), never the shared Neon dev database (HANDOVER, "Environments"). Existing suites to extend:
- **server:** `tests/db/post-date.db.test.ts`, `tests/db/carousel-add-photos.db.test.ts`, `tests/publishers.test.ts`, `tests/self-approval.test.ts`, `tests/publishing-*.test.ts`;
- **web:** `tests/post-date.test.ts`, `tests/release.test.ts`, `tests/release-panel-add-pictures.test.ts`, `e2e/calendar.spec.ts`.

### H.1 Backend (unit and database)

- **Direct API manipulation (B-S1, B-S3):**
  - `publish` with `videoUrl` on INSTAGRAM_POST, CAROUSEL, Facebook, Threads and Pinterest → 400;
  - an already-booked attempt whose target has `videoUrl` is refused at posting with nothing sent;
  - `mediaKeys` that are a subset, a reorder, a duplicate (`[a, a]`), empty on a [0, 1] channel with an approved picture, or a foreign-brand key → refused;
  - `imageUrl` or `imageLinks` → refused (a grep finds `imageLinks` in `tests/db/carousel-add-photos.db.test.ts` and `tests/db/publish-refusals.db.test.ts`; confirm the coverage).
- **Save-time channel limits (B-S4):** 2 pictures on INSTAGRAM_POST, 11 on a carousel, a PNG on Instagram → 400. `autoPublish` failure produces a visible notice.
- **Approval binding (B-S5, B-F3):** `decide` with a stale hash → 409. The decision row stores the seen date. An older version can't be approved when a newer one exists (the message "A newer draft" appears in `tests/db/carousel-add-photos.db.test.ts` by grep; confirm a `decide` case exists).
- **Date rules (extend `post-date.db.test.ts`):**
  - every status × permission (content.create vs publish.execute);
  - clear on SCHEDULED refused;
  - past Move refused;
  - same-day warning;
  - request id replay and changed-date replay;
  - Move under PUBLISHING, PENDING_VERIFY and PARTIAL refused;
  - Move racing the worker's claim (one wins);
  - Move rollback keeps the old attempt and job;
  - notice to the approver and not to themselves;
  - no version, decision, agent run or `autoPublish` after a date change.
- **Date history completeness (B-F2):** `schedulePublication`, `setByHand` and `registerManualPost` each write a `content.date.*` row.
- **Cancel atomicity (B-S7):** a forced failure between the attempt and item writes leaves both unchanged.
- **Product association (B-S8, Phase 2):** `edit` with an unknown or archived product id → 400. A product change makes a new version, invalidates the approval and queues Quality. After a Creator switch, the card, the filter and the gate agree.
- **Quality reruns:** a content edit queues Quality for the new version; a date change queues none. Offer rows are recomputed for the new date (Phase 2, B-F4).
- **Channel spec parity:** for every channel, the `CHANNEL_SPEC` limits equal what the rules, `cleanDraft`, `schedulePublication` and the publisher slices enforce (catches B-F7 and B-F8 drift).
- **Publishers (`tests/publishers.test.ts`):** the payload per channel (alt text sent where supported, Pinterest lengths, Instagram REELS only for Reels).

### H.2 Frontend (component and unit)

- **Per-channel field modules:** one test per channel (Instagram post, carousel, Reel, Facebook, Pinterest, Threads, LinkedIn, X, YouTube):
  - the visible fields match `CHANNEL_SPEC`;
  - counters count posted text;
  - alt text appears only where the API takes it.
- **Media manager:** add, remove, reorder and replace each produce one `edit` call with the new ordered `photoKeys`, and the "makes v{n+1}" note shows. Limits are enforced before sending.
- **Approval:** a new version during review shows a banner and the button keeps the old hash. Approve is hidden while editing. The media strip renders for approvers without `publish.execute`.
- **Dates:**
  - the brand zone is shown;
  - the publish form's time is prefilled from the planned date;
  - a DST-gap time is refused (`instantOf`);
  - past-date hint, Move form, "Planned, not booked".

### H.3 Integration (route level)

- Full flow per auto channel: create → edit → Quality → approve (hash) → change the date (approval still holds, notice sent) → schedule at the planned time → Move → cancel → re-schedule → publish (mock publisher receives exactly the approved text, media and order).
- Manual flow (LinkedIn, X): approve → copy text equals the approved `postText` → "I posted it" → PUBLISHED, with history.
- Concurrent editing: two sessions save from v2 (one 409); a Creator run during a person's edit (agent aborts); approve during a save (409 or banner).

### H.4 Browser (Playwright, desktop and mobile)

- **Desktop:** at 1280 px and 1920 px, the calendar inspector and the Overview peek. Every section is reachable from the section index, and the sticky footer action matches the state.
- **Mobile:** at 360, 390 and 768 px, the full-width drawer and the editor workspace. Media reorder with buttons, footer visible above the keyboard, 44 px targets.
- **One script per channel form**, including the date edit, Move, media replacement and approved-version enforcement (a manipulated request from DevTools is refused).

---

## Recommended architecture

1. **The server is the only judge of what publishes.**
   - A publish request names *where* (account, board) and *when*, never *what*.
   - The content, pictures and video come from the approved version, re-checked at posting.
   - Today that holds for text, Studio videos, YouTube and stories. It doesn't yet hold for publish-time `videoUrl` or the picture subset and order.
2. **Three explicit field classes**, as in E.1:
   - **Content:** in the version, hashed, re-checked by Quality, re-approved.
   - **Operational:** on the item, audited, no re-approval: date, owner, plans.
   - **Publishing config:** on the attempt: account, board, run time.
   - Products are content.
3. **One `CHANNEL_SPEC`** in `shared/` drives the editor, the rules, saving, scheduling and the publishers, so the channel modules are data plus small renderers, not six editors.
4. **One shell, two surfaces:** a sectioned review drawer for reading, approving, dating and scheduling, and a full-page editor for content and media. Both share the field modules and the `PostView` model.

### Highest-priority changes before implementation

1. **B-S1 (Critical):** refuse `videoUrl` on all channels at scheduling and at posting. Make sure tomorrow's Reels change covers posts and carousels too.
2. **B-S3 + B-S4 (High, Medium):** publish exactly the approved pictures, and enforce channel picture limits at save.
3. **B-S6 (High):** show approvers every picture, in order, in the post panel. B-S5 (Low) goes with it: announce a version that changed during review.
4. **B-F1 (High):** one date. The publish form uses the planned date in the brand zone, and scheduling writes date history.
5. **B-S7 and B-S8 (Medium):** atomic cancel, and one source of truth for products.
