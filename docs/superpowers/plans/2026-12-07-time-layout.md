# Time & scheduling: responsive layout refinement, implementation plan

Date: 2026-12-07. Branch `time-layout` in both worktrees (`backups/sma-time2/web`, `backups/sma-time2/server`), from web
main `31cf74f` and server main `b51ff80`.
Scope: web only, layout only. No server change, no migration, no new dependency, no business rule. Mobile is out of scope.
Status: revision 2, after the owner's decisions (§11) and the four-lens self-review (§0). Building.

## 0. Revision 2 (2026-12-07): owner decisions and self-review

Owner decisions, overriding the defaults below where they differ:
- Q1: D1, `max-w-7xl` on the settings board.
- Q2 **changed**: 1024×768 stacks. Two columns need both the tab container at `@4xl/time` (896 px) **and** a viewport where
  the assistant docks, `xl` (1280 px). That is the same breakpoint the shell docks at: `useXl()` / `XL` in
  `lib/media-query.ts`, read by `assistant-panel.tsx` and `sidebar.tsx`. The grid class becomes
  `xl:@4xl/time:grid-cols-2 xl:@4xl/time:items-start`, with a comment naming the rule and `lib/media-query.ts`.
  This supersedes the "1024: 2 columns" row in §4.2, R2 and the 1024 entries in §8 and §9.
- Q3: 1920×1080 joins the checks.
- Q4–Q7: the defaults (no tab-strip change, assistant width unchanged, chip width unchanged, card padding unchanged).

Self-review (correctness, security, performance, maintainability):
- Correctness:
  - With the `xl` gate the table reads: 2 columns at 1640, 1920 and 2560; stacked at 1536, 1440, 1280, 1024, 768, 390.
    From 1280 to 1536 the container is under 896 px anyway, so the gate changes only the undocked widths (<1280 px).
  - Stacked at 1024, the cards are 976 px wide (936 inside): the zone card splits search | preview at `@3xl`, and the
    schedule row holds the days and the time side by side. Nothing else changes.
  - Settings always docks (`assistantDocks` is true for it), so "viewport ≥ xl" equals "assistant docked" on this tab.
    If settings were ever marked `undocksAssistant`, the gate would still hold; the container query alone decides above xl.
  - §8's assertions move 1024 from "2 columns" to "stacked", and add 1920 to "use of width".
- Security: CSS classes and one e2e spec only; no data, no request, no permission changes.
- Performance: no new JS; one extra media-gated container rule. Nothing measurable.
- Maintainability:
  - The `xl:` variant repeats the docking breakpoint in CSS. A comment at the grid names `XL` in `lib/media-query.ts`, so
    a change there is found by search.
  - The e2e layout spec reads only (one `reset()` before), and uses the same 3900 skip guard as `time-scheduling.spec.ts`.

## 1. Goal

The owner's brief ("Time & scheduling page: responsive layout refinement") asks for five things:
- the settings workspace fills the width it has;
- Business time zone and Default posting schedule sit side by side when the workspace is wide and stack when it is narrow;
- the cards are compact, with no empty regions;
- the tabs, the intro line and the cards line up;
- everything that works today keeps working.

This plan rests on measurements taken first (§2). They change the diagnosis. The main empty space is not outside the
content. It is inside the cards.

## 2. Measured before (throwaway stack, web `31cf74f`)

Setup:
- `next dev` on 3900 (web) and 3901 (server).
- A fresh DB `sma_timelayout_1207` on `sma-testdb:55432`, migrated and seeded with `prisma/seed.ts`.
- Mock AI (`OPENAI_API_KEY=` empty), the egress guard, and `devIndicators: false` for the run only.
- Headless Chromium, browser zone New York, signed in as the seed owner. The brand had no zone and no schedule saved.
- Script: Playwright, measuring `getBoundingClientRect`.

Terms:
- **Board**: `#content > div`, which is `SettingsBoard`'s root. It is the "content column".
- **Gap**: from the board's right edge to the docked assistant's left edge.

| Viewport | Sidebar | Main (incl. 24 px padding) | Board (content column) | Gap to assistant | Assistant | Sideways overflow |
|---|---|---|---|---|---|---|
| 1640×900 | 232 | 1024 | **976** | **24** | 384 (docked) | 0 |
| 1440×900 | 232 | 888 | **840** | **24** | 320 (docked) | 0 |
| 1280×800 | 232 | 728 | **680** | **24** | 320 (docked) | 0 |
| 1024×768 | — (drawer) | 1024 | **976** | — | drawer, closed | 0 |
| 768×1024 | — | 768 | **720** | — | drawer, closed | 0 |
| 390×844 | — | 390 (16 px padding) | **358** | — | full-screen sheet, closed | 0 |
| *1536×864 (extra)* | 232 | 920 | **872** | 24 | 384 | 0 |
| *1920×1080 (extra)* | 232 | 1304 | **1024 (capped)** | **140** | 384 | 0 |
| *2560×1440 (extra)* | 232 | 1944 | **1024 (capped)** | **460** | 384 | 0 |

Inside the cards at 1640:
- The day chips end at x≈689. The schedule card runs to x=1232, so about 540 px of each schedule row is empty.
- The zone card shows the search (459 px) beside the preview. Under the search there is a ~110 px empty block, because
  the preview is 159 px tall and the label plus search are ~70 px.

Narrow-card check:
- At 526 px the card is 494 px wide. Two-column cards at 1640 will be about 478 px wide.
- The checked states were: all seven days ticked, America/North_Dakota/New_Salem picked and not saved, the pending-zone
  notice, and both ghost buttons.
- The zone card's status badge drops under the title. The title block's width is its description, about 354 px, so
  354 + 16 + 126 is wider than the inner width.
- Ticked chips grow from about 54 px to 65–79 px, because the check icon is added. Seven ticked chips need 562 px, so
  they wrap to two rows.
- There is no sideways overflow.

Screenshots: `backups/sma-time2/screens/`:
- `before-<w>x<h>.png`, with `-bottom` where the main area scrolls;
- `before-extra-{1536x864,1920x1080,2560x1440}.png`;
- `before-states-526-{top,mid,bottom}.png`.

## 3. Root cause

1. **Outer width cap, page-local.**
   - `components/settings/settings-board.tsx:199` is the only cap: `mx-auto flex max-w-5xl flex-col gap-5`, which is 1024 px.
   - It binds only when the main area's inner width passes 1024 px. With the docked 384 px column, that is a viewport
     above about 1688 px. At 1920 the gap grows to 140 px, and at 2560 to 460 px, split evenly left and right by `mx-auto`.
   - At all six brief sizes it does not bind. The gap there is the main area's own 24 px padding (`p-4 sm:p-6`,
     `components/workspace/main-area.tsx:13`).
   - The owner's "about 875 px" matches 872 px at a 1536 px window. That is the assistant column stepping from 320 to
     384 px at `2xl` (`COLUMN_W`, `components/shell/assistant-panel.tsx:25`). It is not a cap.
2. **Inner emptiness, tab-local.** This is what reads as "a big gap before the assistant" at 1280–1640:
   - Both cards are full width and stacked.
   - Their controls are left-weighted: seven chips, a 96 px time field and a one-line summary in an 830–976 px card.
   - The zone card's preview is taller than the search beside it.
   - Nothing uses the right half of the schedule card.

The shell is already what the brief asks for:
- `app/(shell)/layout.tsx:69-79` lays out the main column `flex min-w-0 flex-1` beside a static, non-absolute assistant column.
- The gap is 24 px, from the page's padding.
- The column is 320 px, or 384 px from 1536 px.
- The assistant does not squeeze the page. Main shrinks, and the page reflows.
- No shell change is needed, and none is planned.

## 4. Design decisions (defaults; the owner decides the flagged ones, §11)

### 4.1 Outer cap (settings board)

**Default (D1): replace `max-w-5xl` with `max-w-7xl` (1280 px) on the board.**
- `max-w-7xl` is DESIGN_SYSTEM §4's dashboard width, and Library, Photoshoot, Reels and Connections already use it.
- It keeps `mx-auto`, so the tab strip does not jump between tabs.

What changes:
- Nothing at any size up to about 1688 px, which covers all six brief sizes. The cap doesn't bind there today.
- At 1920 the board fills the 1256 px it has, so the gap is 24 px.
- Above about 1950 px the board stops at 1280 px and centres, the same as the other `max-w-7xl` pages. At 2560 the gap
  to the assistant is (1896 − 1280) / 2 + 24 = 332 px.

Alternatives:
- **D1-b, no cap (`w-full`).** The workspace always fills, at 2560 too. Members, Roles and the other tables then stretch
  to about 1900 px on very wide screens.
- **D1-c, uncap this tab only.** The tab strip and the intro then move when the owner switches tab on screens above
  about 1688 px, because the board's width would depend on the open tab. Not recommended.

The cap is on the board, so **every settings tab** follows it:
- Project access, Members, Roles, Invitations, Connections and Languages;
- the board's loading, forbidden and error states.

Below about 1688 px nothing changes for any tab.

No other page changes. `MainArea`, the shell layout, `PageHeader` and `PageSection` are untouched.

### 4.2 Two cards side by side, by workspace width (container query)

Container queries are already used in the repo:
- Tailwind v4 (`tailwindcss ^4`) has them built in, so there is no plugin and no config;
- about 20 files use `@container`;
- `time-zone-tab.tsx:109` already uses one for the zone card's inner grid.

The tab's root becomes a named container (`@container/time`). The cards then follow the space the tab really has, not
the screen. The workspace shrinks when the assistant docks at 1280 px or more. The drawer and the expanded panel overlay
the page, and the expanded panel keeps a spacer, so neither changes the width.

Threshold: **`@4xl/time` (56rem = 896 px)**. It is the only Tailwind step that puts 976 on one side and 872 and 840 on the
other, and it leaves each card at least (896 − 20) / 2 = 438 px wide.

Chips in a two-column card, stated plainly:
- The unticked chip row measures 412 px (x 277 → 689 at 1640). Each ticked chip adds about 22 px for the check icon of
  the shared `ToggleChip`.
- At 1640 a card's inner width is 436 px. Seven unticked chips fit on one row, but the row wraps to two lines from the
  **second** ticked day, so Mon/Wed/Fri is always two rows there.
- At the threshold itself (896 px, 396 px inside a card), even the unticked row wraps.
- The chips wrap. They never shrink: `min-w-12`, `min-h-11`. §11 Q6 offers a stable chip width so ticking never reflows the row.

| Viewport | Workspace | Layout after |
|---|---|---|
| 2560 (D1) | 1280 | 2 columns, cards 630 |
| 1920 | 1256 | 2 columns, cards 618 |
| **1640** | 976 | **2 columns**, cards 478 |
| 1536 | 872 | stacked |
| **1440** | 840 | **stacked**, card content split inside (§4.3) |
| **1280** | 680 | **stacked**, single inner column |
| **1024** | 976 | **stacked** (revision 2: two columns need a docked-assistant viewport, `xl`, §0) |
| **768** | 720 | stacked |
| **390** | 358 | stacked, full-width cards |

The grid:
- `grid gap-5 @4xl/time:grid-cols-2 @4xl/time:items-start`. That is `minmax(0,1fr)` columns, because Tailwind v4's
  `grid-cols-2` is `repeat(2,minmax(0,1fr))`.
- The gap is 20 px, inside the brief's 16–24 and the same as the page's `gap-5`.
- With `items-start` each card is as tall as its content, with no stretching and no fixed heights.
- The two-column classes are applied only when both cards are mounted:
  `cn("grid gap-5", bz.known && "@4xl/time:grid-cols-2 @4xl/time:items-start")`.
  - When the zone can't be read (`bz.known` false, the "Couldn't read" state), `PostingSlotsSection` is not mounted.
    That is a designed state, and the zone card then takes the full width instead of half a grid.
  - `PostingSlotsSection` also returns `null` when its read is forbidden. That needs `brand.read`, which the tab itself
    already requires, so it can't happen today. If it ever did, the zone card would sit in the left half (R6).

The intro line and the read-only note (`ASK`) sit outside the grid, at full width, so they line up with the cards' left edge.

"Standard desktop: slightly less padding":
- the main area already drops from 24 to 16 px below 640 px;
- `PageSection`'s `px-5` is a DESIGN_SYSTEM §4 token, shared by about 20 files, so it stays;
- compactness comes from the inner spacing (§4.4), not from the card inset.

### 4.3 Inside the cards (the inner container)

**Time zone card**:
- Keep the existing inner `@container`. Move the split from `@2xl` (672 px) to `@3xl` (768 px). Add `items-start`.
- At 768×1024 the card's inner width is 678 px. Today that splits into two 327 px halves, and the preview wraps badly.
  At `@3xl` it stacks.
- At 1440 the inner width is 798 px, so it still splits: search on the left, preview on the right.
- In two-column mode (inner width about 436 px) it stacks: search, then preview.
- DOM order is unchanged: search, preview, notice, Save. The notice must be read before Save.

**Schedule card**:
- The days fieldset and the time block go in one `flex flex-wrap items-start gap-x-8 gap-y-4` row, not a column.
- `items-start`, not `items-end`:
  - in the default state the time block carries "Channel defaults post at 09:00." under the input, which makes it about
    22 px taller than the days block;
  - bottom alignment would lift the "Preferred time" label and field 22 px above the "Posting days" legend and chips;
  - top alignment lines the legend up with the label.
- The time block moves next to the days when both fit at their natural width, and below them when not. No threshold
  needs tuning.
- At 1440 (inner width 798): seven chips, about 400–562 px, and the time block, about 310 px, give one row when few days
  are ticked and two when all are.
- In two-column mode (inner width 436): the time block sits under the days. The chips take two rows from the second
  ticked day (§4.2).
- The chips wrap only when the fieldset alone is wider than the card. That is wrapping, never shrinking: each chip keeps
  `min-w-12` and `min-h-11`.
- Ticking a day can also move the time block. At 1440 it sits beside the days with few ticked, and drops below them as
  the row grows. That is a reflow on click; §11 Q6 removes it.

### 4.4 Compact spacing (DESIGN_SYSTEM §4 tokens only: 4 px steps, `rounded-xl` inside `rounded-2xl` cards)

| Element | Now | After |
|---|---|---|
| Zone preview box | `gap-1 p-4`, title `font-display text-lg` | `gap-0.5 p-3`, title `text-base font-medium` (zone id, clock and offset lines unchanged) |
| Schedule summary box | `mt-4 p-4` | `mt-3 p-3`; text `max-w-prose` |
| Zone-change notice | `mt-4 p-3` | `mt-3 p-3`; text `max-w-prose` |
| Days fieldset legend | `mb-2` plus the parent's `gap-2` | `mb-1.5`, no extra gap |
| `SaveRow` | `mt-4` | unchanged (shared by both sections; 16 px before the primary action) |

Target: the preview at about 125 px, down from 159 px measured, for the same lines. The final number is measured after the build.

No nested cards are added. The preview, the summary and the notice are the existing `rounded-xl` boxes inside the cards,
the pattern DESIGN_SYSTEM §4 allows. There are no gradients, no fixed heights and no shadows beyond the card's `shadow-sm`.

### 4.5 Title and status stay together

- `PageSection`'s header is `flex flex-wrap … justify-between`. The title block is as wide as its description, so in a
  478 px card the badge wraps under the title (measured at 526 px).
- `PageSection` is shared, so the fix stays local: both sections pass the description as the first line of the body
  instead of the `description` prop, and pass `className="pt-1"` to the body.
- The header then holds only the h2 and the badge.
- **Zone card**, the one the brief names:
  - "Business time zone" is about 167 px; with the 16 px gap and the widest badge (about 126 px) that is about 309 px;
  - so they stay on one line at every size, including 390 (inner width 316 px).
- **Schedule card**:
  - "Default posting schedule" is about 211 px, so 211 + 16 + 126 = 353 px;
  - they stay together from an inner width of 353 px, which is every size except 390, where the badge wraps under the
    title as it does today. Accepted: shortening the title is a copy change outside this brief.
- Spacing around the moved description:
  - it still sits 4 px under the title (body `pt-1`, where `mt-1` puts it today);
  - it gets `mb-3`, so 12 px separates it from the first control: "Find a time zone" in the zone card, "Posting days"
    in the schedule card. Today that gap is the body's 16 px top padding, so this is one compact step.
- The h2, its id and the region's accessible name (`aria-labelledby`) are unchanged.

### 4.6 Max widths for controls

- **Search**:
  - it is bounded by the inner grid: half the card when split, and the whole card only when the card's inner width is
    under 768 px;
  - its widest case is the unsplit card just under `@3xl`: 678 px at 768×1024, 638 px at 1280 and 576 px at 1920 (D1).
    When split it is at most about 470 px (1536: 830 px inner width in two);
  - accepted without a cap: those are the cases where the brief asks for a full-width search, and the preview below it
    has the same width, so the edges line up;
  - a `max-w-*` would bind only in the 672–767 px range, which in practice is just 768×1024. It is left out.
- **Time field**: stays `w-24` (96 px) and `h-11`, the same height as the search (`h-11`) and the chips (`min-h-11`). The
  zone name sits beside it and wraps under it at 358 px.
- **Summary, notice, intro**: `max-w-prose` (65ch, about 600 px) on the text so lines never run the whole card.
- Buttons keep `Button`'s default height. The `SaveRow` starts at the card inset, so it lines up with the search and the chips.

### 4.7 Tabs and intro

- The tab strip and the intro already start at the board's left edge, the same x as the cards (measured: 256 at 1640).
- With D1 they stay aligned at every size, because the board, not the tab, is the width.
- Not planned, offered as an option (O1): at 390 px the selected "Time & scheduling" tab sits off-screen in the scrolling
  tab strip (`before-390x844.png`). A small fix in `settings-board.tsx` would scroll the strip's `scrollLeft` so the
  selected tab shows, without `scrollIntoView`, which would also scroll the page. It is shared by every tab, so it is the
  owner's call (§11 Q4).

## 5. Exact changes, file by file (web)

1. **`components/settings/settings-board.tsx:199`**
   - `mx-auto flex max-w-5xl flex-col gap-5` → `mx-auto flex max-w-7xl flex-col gap-5` (D1; `w-full` for D1-b).
   - Nothing else changes, apart from O1 if accepted.
2. **`components/settings/time-zone-tab.tsx`**
   - Root `div` (`:48`): `flex flex-col gap-5` → `@container/time flex flex-col gap-5`.
   - Wrap the two sections in `<div className={cn("grid gap-5", bz.known && "xl:@4xl/time:grid-cols-2 xl:@4xl/time:items-start")}>` (revision 2, §0).
     Two columns apply only when both cards are mounted (§4.2).
     `TimeZoneSection` and `PostingSlotsSection` keep their own load, error and skeleton states. A skeleton or error sits in the cell its section would take.
   - The intro `<p>` and the `ASK` note stay outside the grid. Add `max-w-prose` to both.
   - `TimeZoneSection`:
     - drop the `description` prop and pass `className="pt-1"`;
     - the body starts with `<p className="mb-3 text-sm text-muted-foreground">Used for the calendar, new posts and agent planning.</p>`,
       with a short comment saying why it is not the `description` prop (§4.5);
     - the inner grid goes `@2xl:grid-cols-2` → `@3xl:grid-cols-2 items-start`;
     - the notice changes from `mt-4` to `mt-3` and gets `max-w-prose` on its text;
     - the read-only `<div />` placeholder stays, so the preview keeps its column when split.
3. **`components/settings/posting-slots.tsx`**
   - `PostingSlotsSection`:
     - the description moves into the body (same pattern: `className="pt-1"`, `<p className="mb-3 …">`);
     - the summary box goes `mt-4 … p-4` → `mt-3 … p-3`, with `max-w-prose` on its text.
   - `ScheduleEditor`:
     - the outer fieldset's inner layout goes `flex flex-col gap-4` → `flex flex-wrap items-start gap-x-8 gap-y-4`;
     - the days fieldset goes `flex flex-col gap-2` → `flex min-w-0 flex-col`, and its legend `mb-2` → `mb-1.5`.
   - The time block keeps its classes. The error and channel-default lines stay under the input inside that block.
4. **`components/settings/zone-preview.tsx`**
   - `ZonePreview` box: `gap-1 p-4` → `gap-0.5 p-3`.
   - Title: `font-display text-lg font-medium` → `text-base font-medium`.
   - Note: `mt-1` stays.
   - `ZoneClock` is unchanged. It is used only here.
5. **`components/settings/zone-combobox.tsx`, `shared.tsx`**: no change expected. `SaveRow` is shared by both sections and stays as it is.
6. **Docs, server repo**:
   - DESIGN_SYSTEM §4: a line for the Time & scheduling layout (the named container, the `@4xl` split, `@3xl` inside the
     cards) and the settings board width.
   - The handover section.

Not touched:
- `PageSection`, `PageHeader`, `MainArea`, `app/(shell)/layout.tsx`;
- `assistant-panel.tsx` (`COLUMN_W`), `unsaved-bar.tsx`, `ToggleChip`, `Button`, `Input`;
- every `lib/*` helper.

## 6. What does not change

- Business rules: the zone and schedule semantics, permissions (`context.edit || commercial.manage`) and the read-only view.
- Saves:
  - each section saves on its own, one PUT per save (`useSingleSave`);
  - Cancel and "Use channel defaults" (saves `null`; the time goes back to 09:00).
- The unsaved guard: `useUnsavedGuard` in both sections, the unsaved bar, and the tab and sidebar-link guard in `SettingsBoard`.
- Storage and time handling:
  - UTC storage;
  - posts already dated keep their instants;
  - the conversion helpers (`lib/zoned-time.ts`, `lib/posting-slots.ts`, `lib/time-input.ts`);
  - 24-hour time only (`TIME_INPUT_PROPS`, `typedTime`).
- Search and keyboard:
  - the combobox's search, keyboard and listbox behaviour;
  - the idle-time name fill;
  - the "Your browser" suggestion.
- All copy, except that two descriptions move from the card header into the card body with the same words.
- The assistant panel: its features, its own scrolling, its header and composer, docking at 1280 px or more, the drawer
  below that, the full-screen sheet on a phone, and the expanded view.
- Accessible names: the regions "Business time zone" and "Default posting schedule", "Find a time zone", "Preferred time",
  the day checkboxes, and the tablist and tabpanel ids.

## 7. Other pages affected

| Change | Effect elsewhere |
|---|---|
| D1 (`max-w-7xl` on `SettingsBoard`) | The other six settings tabs and the board's loading, forbidden and error states. They widen only above about a 1688 px viewport: 1256 px at 1920, 1280 px from about 1950. |
| D1-b (no cap) | The same tabs. They fill any width: about 1896 px at 2560. |
| Everything else | Tab-local. No other page. |

`unsaved-bar.tsx:51` keeps its own centred `max-w-5xl`. Above about 1688 px, the bar's text and buttons no longer sit
within the board's edges. That is the case today on every `max-w-6xl` and `max-w-7xl` page, so it is not fixed here.

## 8. Tests

- **Unit (vitest)**: no logic changes. `tests/posting-slots.test.ts` and the rest must stay green. Add no new unit test:
  classes aren't behaviour.
- **e2e, `e2e/time-scheduling.spec.ts`**: it must pass 5 / 5 unchanged, on a fresh DB, on 3900/3901. It finds everything
  by role, label and text, which this plan keeps.
- **New, `e2e/time-layout.spec.ts`**, owner role, read-only towards the brand except one `reset()`:
  - it opens `/settings?tab=timezone` at each of the six sizes, plus 1920×1080 (§11 Q3);
  - it asserts the layout facts below and takes `after-<w>x<h>.png`;
  - it uses the same port-3900 skip guard as `time-scheduling.spec.ts`.
- **Assertions, by size**:
  - **2 columns**: at 1640 and 1920, the two regions' `top` values are equal and their `left` values differ.
  - **Stacked**: at 1440, 1280, 1024, 768 and 390, the schedule card's `top` is greater than the zone card's `bottom`
    (revision 2, §0).
  - **Use of width**: the board's right edge is within 24 px of the docked assistant's left edge at 1280, 1440, 1640 and 1920.
    Without a docked assistant, it is within 24 px of the viewport.
  - **Nothing under the assistant**: every card's `right` is at or before the assistant's `left`.
  - **No overflow**: `#content.scrollWidth <= clientWidth` and `documentElement.scrollWidth <= clientWidth` at every size,
    in both the unset state and the all-days-ticked, pending-zone state.
  - **Title and badge together**:
    - the zone card's badge `top` is within 4 px of its h2's `top` at every size;
    - the schedule card's badge `top` is within 4 px of its h2's `top` at every size except 390 (§4.5).
  - **Controls**:
    - the search, the time field and the chips are at least 44 px tall;
    - the search is at least 280 px wide wherever it is shown;
    - no chip is narrower than 48 px.
  - **Text width**: the summary and notice paragraphs are at most 680 px wide.
- **Must pass**: `tsc --noEmit`, eslint on the touched files, the full vitest run, and both e2e specs.

## 9. Browser checks (by hand, after the build, same stack)

At 1640×900, 1440×900, 1280×800, 1024×768, 768×1024 and 390×844, plus 1920×1080 if agreed: an AFTER screenshot beside
each BEFORE, saved as `screens/after-*.png`. Each size answers the brief's nine checks:

1. **No excess gap**: the board-to-assistant gap is 24 px on docked sizes.
2. **The content uses the width**: the board equals the main area's inner width (up to the D1 cap).
3. **Two columns when wide**: 1640 and 1920.
4. **Stacked when narrow**: 1440, 1280, 1024, 768 and 390 (revision 2, §0).
5. **Nothing overlaps the assistant**: docked, and with the drawer open at 1024, 768 and 390 the drawer overlays with its
   scrim, as today.
6. **No overflow**: no sideways scroll, with long values (New_Salem, seven days ticked, the notice, both ghost buttons).
7. **The controls are accessible**:
   - Tab order: the tabs, the search, Save, the day chips, the time, Save;
   - the focus rings show and are not clipped by `overflow`;
   - 44 px touch targets at 390.
8. **Text is not excessively wide**: the summary, notice and intro wrap at about 65ch.
9. **Compact without hiding information**:
   - all warnings still show: "Not set · UTC", the UTC note, the zone-change notice, the browser-can't-show note, and
     "Uses … until you save";
   - "How the Planner picks dates" stays as the disclosure.

Also:
- the unsaved bar shows and the page ends above it;
- the tab guard asks;
- a read-only viewer sees the preview, and no blank column;
- a real Windows browser (Edge, `PLAYWRIGHT_CHANNEL=msedge`) at 1640 with the main area scrolling. Its classic
  scrollbar takes about 15 px (976 → about 961), and the layout must still be two columns (§10 R1).

## 10. Risks and failure modes

- **R1, scrollbar width near the threshold.**
  - Headless Chromium measured with overlay scrollbars. A classic Windows scrollbar on `#content` takes about 15 px.
  - At 1640 the workspace drops to about 961, still above 896.
  - A window of about 1560–1575 px can flip between one and two columns depending on whether the page scrolls. A long
    summary opened under "How the Planner picks dates" can tip it over.
  - The container query decides from the real width, so it cannot loop: two columns are shorter, so the scrollbar can
    only go away.
  - Named here, not engineered around. The upgrade path is `scrollbar-gutter: stable` on `MainArea`, which is shared, so
    it is a separate decision.
- **R2, 1024×768 is two columns.** Superseded by revision 2 (§0): the owner chose to stack it, with an `xl` viewport gate.
  - The brief calls it "tablet: stacked", but its workspace (976) equals 1640's. A container query cannot tell them apart,
    and the brief asks for the workspace, not the device, to decide.
  - Each card is then 478 px, the same as at 1640.
  - Owner decision (§11 Q2). Forcing it to stack would need a viewport media query, against the brief's rule 3.
- **R3, ticked chips grow** by about 22 px each (the check icon in the shared `ToggleChip`).
  - In a 478 px card (436 px inside), the row wraps from the second ticked day. At the 896 px threshold (396 px inside)
    even the unticked row wraps. The time block is below the days in that mode, so nothing else moves.
  - In the split stacked layout (1440), ticking more days can push the time block onto its own line. The time block goes
    below; the chips never shrink.
  - Accepted: `ToggleChip` is shared with the Creative tone chips, so it is not changed.
- **R4, wide screens without D1-b.** Above about 1950 px the board centres at 1280 with a gap of up to 332 px at 2560. If
  the owner wants zero gap at any width, D1-b removes it, and Members and Roles then stretch.
- **R5, the description moving into the body.**
  - A future change to `PageSection`'s header spacing won't reach these two cards' description lines.
  - Comment it at the call site.
  - Screen readers read the same text, in the same order, inside the region.
- **R6, skeletons and errors in the grid.**
  - While the schedule loads, its cell shows the skeleton.
  - When the zone read fails, `TimeZoneTab` returns early with no grid, as today.
  - "Couldn't read" (`bz.known` false) is a designed state: the schedule card is not mounted, and the grid stays one
    column because the two-column classes depend on `bz.known` (§4.2). The zone card is full width.
  - `PostingSlotsSection` returns `null` when its read is forbidden. That can't happen today: it needs `brand.read`,
    which the tab already requires. If it ever did, the zone card would sit in the left half of the grid.
    The upgrade path is `[&:has(>:only-child)]:grid-cols-1` on the grid.
- **R7, assistant at 384 px from 1536.** That is outside the brief's 300–340. It is unchanged: `COLUMN_W` is shared and
  was set so the header fits on one line (§11 Q5).
- **R8, dev-only artefacts.** `devIndicators: false` is set only for the screenshot run and reverted before commit.

## 11. Owner decisions

1. **Q1, settings board width.**
   - D1: `max-w-7xl`. The default.
   - D1-b: no cap.
   - Either one affects all seven settings tabs, and only above about a 1688 px viewport.
2. **Q2, 1024×768 two columns.** The default is to accept it: same workspace as 1640.
3. **Q3, add 1920×1080 to the validation set.** The default is yes. It is the only common size where today's cap shows a gap (140 px).
4. **Q4, O1: scroll the selected tab into view at phone width.** The default is no, as a separate small change: it touches
   every settings tab.
5. **Q5, the assistant column at 384 px from 1536.** The default is to leave it, because the shell is shared by every docked page.
6. **Q6, a stable day-chip width.**
   - The default is no: `min-w-12` stays, and a ticked chip grows by about 22 px.
   - The option is `min-w-20` (80 px) on the day chips only, passed as `className`, so `ToggleChip` itself is not
     changed. Ticking would never reflow the row or move the time block.
   - The cost: 7 × 80 + 48 = 608 px, so a two-column card always shows two rows (4 + 3), and at 1440 the time block
     always sits under the days.
7. **Q7, card padding on standard desktop.**
   - Brief item 3 asks for slightly less padding on standard desktop. This plan keeps `PageSection`'s `px-5`, a
     DESIGN_SYSTEM §4 token shared by about 20 files.
   - It gets compactness from inner spacing instead (§4.4).
   - The default is to keep `px-5`. Changing it would be a design-system change for every page.

## 12. Order of work

1. Build §5.1–§5.4 in the web worktree.
2. Run `tsc`, eslint and vitest.
3. Start a fresh stack (§2 setup). Run `time-scheduling.spec.ts` (5 / 5) and the new `time-layout.spec.ts`.
4. Take AFTER screenshots at every size, side by side with BEFORE, and answer the §9 checks per size.
5. Update DESIGN_SYSTEM §4 and the handover.
6. Four-lens review before merge.
