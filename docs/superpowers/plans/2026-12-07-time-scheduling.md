# Time & scheduling (Settings → Time zone redesign): implementation plan

Date: 2026-12-07. Branch `time-scheduling` in both worktrees (`backups/sma-time/web`, `backups/sma-time/server`).
Scope: web only. No server change, no migration, no new dependency. Mobile is out of scope.

## 1. Goal

Settings → Time zone becomes a "Time & scheduling" page. It has two sections at the same width: Business timezone and
Default posting schedule. The zone picker becomes a searchable combobox with a preview card. The posting days become
seven day chips with a 24-hour time read in the saved business zone, and a plain summary sentence. Each section
saves on its own. The tabs, the assistant panel, the shell and the design system stay as they are.

## 2. Current behaviour (web `f5b1860`, server `8003c27`)

Web:
- `components/settings/time-zone-tab.tsx:20-85` renders the tab. It reads the zone with `useBrandZone` (`:22`) and saves with `saveBrandZone` (`:39`).
- `:31-33` has the "Not set" bug. With no saved zone, `shown` falls back to the browser's zone (`:32`). So the picker shows a zone, `changed` is true on load and Save is live. The header at `:62` still says "Not set — times show in UTC".
- `:57` is the long paragraph.
- `:66` uses `ZonePicker` (`components/shell/zone-picker.tsx:25-59`): a search box over a native `<select size=8>` of all ~418 zones, labelled "City (Long generic name)" (`lib/zone-options.ts:5-14,22-30`). It shows no country, no offset and no DST.
- `:82` mounts `PostingSlotsSection` with `zones.brand = current ?? "UTC"`. That is right for interpretation (the saved zone), but the label then reads "Time (UTC)" when nothing is saved.
- `components/settings/posting-slots.tsx:13-15` holds the days (Sun-first array, shown Mon-first). `:65-67` is a long paragraph. `:72-77` are plain checkbox labels. `:81` is `<Input type="time">`, which follows the OS 12/24-hour setting, so it can show AM/PM.
- `posting-slots.tsx:87` disables Save with no days ticked. `:90-94` "Use each channel's usual days" saves `null` at once, without the Save button.
- `components/settings/settings-board.tsx:30` labels the tab "Time zone" (key `timezone`). `:66-71` switches tabs with `history.replaceState`. `:154` mounts the tab with `canEdit = context.edit || commercial.manage`. `:172` is the page description, which ends "and its time zone".
- `components/shell/brand-zone-notice.tsx:9` links to `/settings?tab=timezone`. The key must not change.
- `components/shell/brand-zone.ts:51-70` (`useBrandZone`): one shared read per brand. `:105-118` (`saveBrandZone`) PUTs, writes the answer into the shared cache (`putShared`) and refetches campaigns, content and upcoming. So every panel shows the new zone at once.
- `lib/zoned-time.ts` holds the zone helpers: `wallIn`, `checkWall`/`instantOf` (a gap is refused, never shifted; in the fall-back hour the later one is taken), `zoneDay`, `canonicalZone` (= shared `modernZoneName`), `zoneLabel`, a private `offsetOf` (`:101-104`), `zoneShort`, `yourTimeHint`, `usableZone`, `brandZoneOf`, and the `formatter` cache (500 entries, `:17-26`).
- `lib/posting-slots.ts:5-9` `nextWeekdayAt` gives the next instant for a weekday and wall time in a zone.
- `components/products/campaigns.tsx:152` `timeProps` is the app's 24-hour text field (pattern, `HH:MM` placeholder, title). `components/workspace/post-date-field.tsx:25-28` `typedTime` normalises "9:05" or "0905" to "09:05".
- The unsaved-changes convention is `components/context/unsaved.ts`. `useUnsavedGuard(isDirty, { label, save, discard })` (`:259-271`) guards in-app links, the tab and reload keys, and feeds the bar (`UnsavedHost`, mounted in `app/(shell)/layout.tsx:88`). `guardedNavigate` (`:99-104`) asks before a programmatic switch. The link guard skips same-path moves (`:184`), so settings tab switches are not guarded today. No settings tab uses the guard yet.
- `components/filters/platform-filter.tsx:150-230` is the one hand-built ARIA 1.2 combobox, with `nextActive` and `popoverPlacement` in `lib/platform-filter.ts:68-97`. Radix Popover is not installed.
- `components/ui/page-section.tsx:12-25` (`PageSection`) is the section card, but the heading is hard-coded `h2`. `components/ui/status-badge.tsx` has a `quiet` pill. `components/ui/segmented-radios.tsx` shows the chip styling (`has-[:checked]:bg-accent ring-control`).

Server (unchanged by this plan):
- `prisma/schema.prisma:296` `BrandProfile.timeZone String?`. `:299` `postingSlots Json?` holds `{ days: 0..6 (0 = Sunday), time: "HH:MM" }`.
- `app/api/v1/workspaces/[workspaceId]/brands/[brandId]/time-zone/route.ts` handles GET and PUT `{ timeZone }` (setters: context.edit or commercial.manage). `server/brand-zone.ts:71-87` `putBrandZone` stores the canonical name and refuses offsets and `Etc/GMT±N` with a 400. A no-op PUT writes nothing. Only `timeZone` is written, with an audit row. No stored instant moves.
- `.../posting-slots/route.ts` handles GET and PUT `{ postingSlots }`, with the same setters. `shared/posting-slots.ts:51-58` `parsePostingSlots` returns null for `days: []`, so a PUT with empty days gets a 400. "Channel defaults" can only be `PUT { postingSlots: null }`, and that drops the time. A no-op PUT writes nothing. Only `postingSlots` is written.
- `server/content/calendar.ts:11-23` `WEEKDAYS_BY_CHANNEL` holds each channel's usual days. YouTube has `[]` and is never dated.
- `calendar.ts:40-71` `nextSlot` applies the fallback:
  - Prefs set: they replace every channel's days (`:42`), except a channel with no usual days, which stays undated. The time replaces 09:00 (`:43`).
  - Prefs null: each channel's usual days at 09:00 brand-local.
  - Campaign window with prefs: preferred days at the preferred time first, then any weekday (`:46`). This is the owner decision of 2026-12-04.
  - Campaign window without prefs: any weekday, at the later of 09:00 and `from`.
  - At most one post per channel per brand-local day (`taken`, `:64-66`).
  - A preferred time in a DST gap skips that day (`:53-59`).
- `server/agents/definitions/planner.ts:85-87` reads the zone and prefs once at the start of a run. `:212` keys taken days in the brand zone.
- The AI provider is `mock` when `OPENAI_API_KEY` is unset (`server/ai/provider.ts:74-75`).

**Server change needed: none.** Both routes exist. They are independent, write only their own column, and skip no-op writes. The plan adds no schedule model.

Design system: `docs/DESIGN_SYSTEM.md` §4 (PageSection, touch sizes, disabled-button reasons), §5, §10, §12. Its colour table still shows the old purple `--primary`. The built tokens are in web `app/globals.css:17-45`: ink `--primary #1c1917`, `--accent #ebe8e3`, `--control`. Follow globals.css. Fixing the doc table is a separate small task (see the owner questions).

## 3. Zone data source

- **Zone list:** `Intl.supportedValuesOf("timeZone")` through `canonicalZone`, as `zoneOptions` does today, plus `"UTC"`. The server accepts UTC (`server/brand-zone.ts:29`), and someone searching "UTC" should find it. Etc offsets are not in the Intl list and the server refuses them.
- **Country:** Intl has no zone-to-country lookup, and the repo has no table. Add a static table: `web/lib/zone-countries.ts`, IANA id → ISO 3166 alpha-2 (`"Asia/Kolkata": "IN"`).
  - Generate it once from IANA `zone.tab` (public domain). The header comment names the tzdb version.
  - About 420 lines, roughly 3 KB gzipped.
  - Country names come from `Intl.DisplayNames(["en"], { type: "region" })`, which is native.
  - It lives in web `lib/`, not `shared/`: the server needs no countries, so no sync is needed.
  - A zone missing from the table shows its city alone.
- **Abbreviation:** `zoneShort(zone, now)` gives "IST", "CET" or "EST", else the offset. It is computed once per index build with plain `new Intl.DateTimeFormat`, not the shared `formatter` cache, so 420 zones don't evict the calendar's formatters (`zoned-time.ts:21`).
- **Offset and DST:** computed only for the 5–8 rows shown and for the selected zone, at a `now` captured when the list opens. Nothing is hard-coded.
- **Why not a library:** none is installed (`package.json:17-34`). A table plus Intl covers the brief.

## 4. Components and helpers reused

| Need | Reuse | Change |
|---|---|---|
| Read and save the zone, shared cache | `useBrandZone`, `saveBrandZone` (`components/shell/brand-zone.ts`) | none |
| Read and save the schedule | GET/PUT `.../posting-slots` via `request` (`components/settings/api`) and `useLoad` | none |
| Zone math | `wallIn`, `instantOf`, `zoneDay`, `canonicalZone`, `usableZone`, `zoneShort`, `yourTimeHint` (`lib/zoned-time.ts`) | export `offsetOf` and add `offsetMinutes(zone, at)` (additive) |
| Next posting instant | `nextWeekdayAt` (`lib/posting-slots.ts`) | none |
| Combobox keys | `nextActive` (`lib/platform-filter.ts`), the markup pattern of `PlatformFilter` (inline here, so no `popoverPlacement` or portal) | none |
| 24-hour field | `timeProps` (`campaigns.tsx:152`), `typedTime` (`post-date-field.tsx:25`) | move `timeProps` to `lib/time-input.ts` as `TIME_24H_PROPS`; campaigns imports it from there (same value) |
| Unsaved warning | `useUnsavedGuard`, `guardedNavigate` (`components/context/unsaved.ts`) | none |
| Section card | `PageSection` | optional `headingLevel?: 2 \| 3`, default 2 (existing callers unchanged) |
| Badges | `StatusBadge quiet` with an explicit `tone` | none |
| Load and error | `ListSkeleton`, `LoadError` (`components/settings/shared`) | none |
| Buttons and inputs | `Button`, `Input` | none |

`ZoneSelect` (the campaigns dialog) and `zoneOptions` stay as they are, so the campaigns dialog does not get heavier.
`ZonePicker` loses its only caller and is deleted in this change.

## 5. Page design (inside the existing tab panel)

```
Time & scheduling                                  (h2, text-lg font-medium)
Configure your business timezone and the default posting schedule used by your AI agents.

[ Business timezone (h3)                    Saved · Asia/Kolkata | Not set · UTC | Unsaved change ]
  Used for the calendar, new posts and agent planning.
  [ combobox: Search city, country or timezone  (x) ]   | Preview card
                                                        |  Kolkata, India
                                                        |  Asia/Kolkata · UTC+05:30
                                                        |  Mon 7 Dec 2026 · 14:32
                                                        |  No daylight saving
  (notice, when the selection differs from the saved zone)
  [Save timezone] [Cancel]  status text

[ Default posting schedule (h3)       Custom days | Channel defaults ]
  Days  [Mon][Tue][Wed][Thu][Fri][Sat][Sun]   [Use channel defaults]
  Time  [09:00] · Asia/Kolkata   = 10:02 your time
  Summary: New posts will be planned on Monday, Wednesday and Friday at 09:00 Kolkata time.
           At most one post per channel a day. Posts already on the calendar keep their date.
  [Save schedule] [Cancel]  status text
```

- Two `PageSection` cards with `headingLevel={3}`, the same width (the board's `max-w-5xl`), and `gap-5` between them. The tab title and subtitle are a plain `h2` and `p` above them. There are no nested cards. The preview is a `rounded-xl bg-muted/…` box inside the card, which DESIGN_SYSTEM §4 allows ("`rounded-xl` is for boxes inside `rounded-2xl` cards").
- The combobox and preview sit side by side from a container query (`@container`, `@2xl:grid-cols-2`), not a viewport breakpoint. At 1280 with the sidebar and assistant docked, the content is narrower than on a tablet.
- Helper text is one line per section. Badges use `StatusBadge quiet` with `Tone` values from `lib/status.ts`:
  - "Saved", tone `good`.
  - "Not set · UTC", tone `warn`.
  - "Unsaved change", tone `muted`.
- Read-only roles (`canEdit` false) see the saved zone, the preview and the schedule, with no buttons. They get one muted line: "Ask someone who edits the business context or manages campaigns to change these."

### 5.1 Timezone combobox (`components/settings/zone-combobox.tsx`)

- ARIA 1.2 combobox, inline (no portal: it sits in the page flow, not in a clipped panel). `input role="combobox"` with `aria-expanded`, `aria-controls`, `aria-autocomplete="list"` and `aria-activedescendant`, plus a `ul role="listbox"` with `li role="option" aria-selected`.
- Keys:
  - ArrowDown and ArrowUp wrap, and Home and End work (`nextActive`).
  - Enter selects the active option and closes.
  - Escape closes, or clears the query if the list is already closed.
  - Tab closes without selecting.
  - A clear button (`X`, `aria-label="Clear search"`) empties the query and refocuses the input.
- Results:
  - At most 8 rows are shown. Each row has the city in `font-medium`, then "Country · IANA id · UTC+05:30" in `text-xs` muted.
  - Each option's accessible name is "Kolkata, India, Asia/Kolkata, UTC+05:30".
  - Below the rows: "12 more, keep typing" (`text-xs`), and a `role="status"` count for screen readers.
  - With no match: "No timezone matches "xyz"."
- Matching is case-insensitive, with "_" and space treated alike and accents folded. Ranking, best first:
  1. city starts with the query;
  2. country name or ISO code;
  3. IANA id contains the query;
  4. abbreviation equals the query;
  5. Intl long name contains it.

  Ties sort by city. Old names match their modern zone ("calcutta" finds Asia/Kolkata through `RENAMED_ZONES`).
- Empty query (on focus): a "Suggested" group. It shows the browser's zone first, labelled "Your browser", only when it differs from the saved zone. Then a short common list (see owner questions). A suggestion only fills the selection. Nothing is saved without Save.
- Selecting sets the section's draft and puts the city in the input. It never calls the API.
- Index: built lazily on first focus by `buildZoneIndex(now)` in `lib/zone-search.ts` (pure, testable). It is memoised per page load.

### 5.2 Preview card

- Shows the city and country, the IANA id, the current local date and 24-hour time (ticking each minute, aligned to the minute), the UTC offset now, and DST info:
  - "Daylight saving: now CEST (UTC+02:00), changes to UTC+01:00 on Sun 25 Oct"; or
  - "No daylight saving".
- `nextOffsetChange(zone, now)` scans up to 366 days, then halves down to the minute.
- States:
  - Saved and not changed: "Saved" badge, preview of the saved zone.
  - Selected but not saved: "Unsaved change" badge and preview of the selection. One line: "Saved: Europe/Paris." Cancel puts the saved zone back.
  - Nothing saved and nothing selected: "Not set · UTC" badge. The preview shows UTC with one line: "The calendar and agents use UTC until you save a timezone." The browser zone is offered only as a suggestion.
  - Read failed: the existing `LoadError` with Retry.
- The "Not set" header bug is fixed because a selected zone always shows as selected, and the badge reflects saved vs selected. The browser zone is never pre-selected, so the page is not dirty on load.

### 5.3 Safety notice (before saving a zone change)

This shows inline above Save whenever the selection differs from the saved zone, so there is no extra dialog:
- "Posts already scheduled keep their exact moment. Their local times may read differently."
- "Future planning, the calendar and your preferred posting time (09:00) will use Europe/Paris."
- With no saved zone yet: "Times shown in UTC until now will show in Europe/Paris."

### 5.4 Default posting schedule (`components/settings/posting-schedule.tsx`, replaces `posting-slots.tsx`)

- Day chips: seven native `<input type="checkbox">` inside labels. They read Mon to Sun visibly, and each input has `aria-label` "Monday" and so on. They sit in a `fieldset` with legend "Posting days".
  - Chips are `min-h-11 min-w-12` (44 px), `rounded-full`, styled like SegmentedRadios (`has-[:checked]:bg-accent ring-control`, `has-[:focus-visible]:ring-2`).
  - Space toggles a chip and Tab moves between chips, as native checkboxes do.
  - They wrap with `flex-wrap`, so there is no horizontal overflow at 390 px.
- Time: `Input` with `TIME_24H_PROPS` (`HH:MM`), normalised on blur with `typedTime`. An invalid entry shows an inline error linked with `aria-describedby`, and Save stays disabled.
  - The label is "Preferred time". After the field comes the zone readout "· Asia/Kolkata", or "· UTC (no business timezone yet)" when none is saved.
  - Then `yourTimeHint` for the first ticked day ("= 04:30 your time") when the viewer's clock differs.
  - The zone is always the saved zone. When the zone section has an unsaved selection, one line says: "Uses Asia/Kolkata until you save the new timezone."
- "Use channel defaults" is a ghost button. It clears the ticked days in the draft. It does not save on its own; Save sends `{ postingSlots: null }`. With no days ticked:
  - the time field is disabled;
  - the summary reads: "No days chosen. The Planner uses each channel's usual days at 09:00 Kolkata time. YouTube videos are never planned."
- The header badge says "Custom days" or "Channel defaults" for the saved value.
- Summary: `scheduleSummary(slots, zone, set)` in `lib/posting-slots.ts` (pure). It uses `Intl.ListFormat("en-GB", conjunction)`, Monday-first order, and "every day" for all seven:
  - "New posts will be planned on Monday, Wednesday and Friday at 09:00 Kolkata time."
  - "At most one post per channel a day. Campaign posts use these days first, then any free day in the campaign."
  - "Posts already on the calendar keep their date."
  - Unset zone: "… at 09:00 UTC."
- Structure for later per-channel overrides: the chips and time live in `ScheduleEditor({ value, onChange, zone, disabled })`. The section wraps it with load and save. A per-channel row could reuse the editor later. No per-channel field or semantics are added now.

### 5.5 Saving

- Each section has its own draft, Save, Cancel and status line (`role="status"` or `role="alert"`). The zone uses `saveBrandZone`. The schedule PUTs to `.../posting-slots`.
- Save is disabled when nothing changed, while saving, or when the time is invalid. The reason is shown as visible muted text, per DESIGN_SYSTEM §4.
- No duplicate requests:
  - A `useRef` in-flight flag in each section's `save()` returns early if a save is already running. This covers a double click, and the unsaved bar's Save and the button firing together.
  - The server also skips no-op writes.
- States:
  - "Saving…" on the button.
  - "Saved" in the status line and the badge.
  - An error uses `errorMessage(e, …)`, keeps the draft, and keeps Save enabled to retry.
- Unsaved warning: each section calls `useUnsavedGuard(dirty, { label: "the timezone" | "the posting schedule", save, discard })`. `save` resolves `false` on failure, as `UnsavedOpts` requires, so the bar knows it failed. `discard` resets the draft.
  - `settings-board.tsx` `setActive` is wrapped in `guardedNavigate(() => …)`. Tab clicks and arrow keys then ask first. In `onTabKey`, the `focus()` call moves inside the continuation, so focus doesn't jump to a tab that was not opened. This is a small change outside the tab, needed because `replaceState` bypasses the link guard.
  - A sidebar link to another `/settings?tab=…` (the agents' links, `settings-board.tsx:63-64`) has the same path, so `unsaved.ts:184` skips it and the tab unmounts without asking. Fix it in the board: the `useSearchParams` change is applied through `guardedNavigate`. If the person keeps editing, the URL is put back with `replaceState`. If this proves fiddly, leave it and keep it under Failure modes; the owner decides.
  - With both sections dirty, the bar shows Discard only, not Save (`unsaved-bar.tsx:48` needs exactly one entry). Its text is generic, not "to the timezone". This is accepted and documented.
- Unrelated settings are safe: each PUT body carries only its own field, and the server writes only that column.

## 6. Tasks

Each task ends with web `npx vitest run <files>`, `npx tsc --noEmit` and `npx eslint <files>`. Commit per task in the web worktree.

1. **Zone helpers (pure).**
   - `lib/zoned-time.ts`: export `offsetOf`; add `offsetMinutes(zone, at)`.
   - New `lib/zone-info.ts`: `nextOffsetChange(zone, now)`, `observesDst(zone, year)`, and `zoneNow(zone, now)` returning `{ date, time }` as 24-hour text.
   - Done when tests pass for:
     - Europe/Paris on 2026-03-29 (spring forward) and 2026-10-25 (fall back);
     - America/New_York on 2026-03-08 and 2026-11-01;
     - Asia/Kolkata (no DST);
     - Australia/Sydney (southern DST);
     - Pacific/Kiritimati (UTC+14) on 31 Dec giving 1 Jan.
2. **Country table and search index.**
   - `lib/zone-countries.ts`, generated from `zone.tab`.
   - `lib/zone-search.ts`: `buildZoneIndex(now)` and `searchZones(index, query, limit = 8)` returning `{ hits, more }`.
   - Done when tests pass for:
     - every `supportedValuesOf` id resolving through `canonicalZone` to a table entry, or an explicit allow-list of city-only zones;
     - "kolkata", "india", "IN", "IST", "calcutta" and "Asia/Kol" finding Asia/Kolkata;
     - "paris", "france" and "CET" finding Europe/Paris;
     - "utc" finding UTC;
     - no hit for "zzz".
3. **24-hour props.**
   - Move `timeProps` to `lib/time-input.ts` (`TIME_24H_PROPS`) and import it in `campaigns.tsx`.
   - Done when the campaigns dialog still renders the same props (check with a grep: the old const is gone) and the campaigns tests pass.
4. **Schedule summary (pure).**
   - `scheduleSummary` and `scheduleDirty` in `lib/posting-slots.ts`.
   - Done when tests pass for:
     - `scheduleDirty`: zero days with any typed time equals saved `null` (tick Mon, type 18:30, untick Mon is not dirty);
     - 1, 2, 3 and 7 days;
     - Monday-first order from Sun-first input;
     - null slots (channel defaults);
     - an unset zone (UTC);
     - Kolkata;
     - a Sunday-only schedule across a year boundary with `nextWeekdayAt` from Thu 31 Dec 2026.
5. **`PageSection` heading level.**
   - Add the optional `headingLevel`.
   - Done when existing callers type-check unchanged.
6. **`ZoneCombobox`.**
   - Done when it type-checks, and the pure parts (option label text, ranking) are covered by task 2.
   - Keyboard and focus are checked in the browser (task 10). The web vitest runs in `node` with no DOM library.
7. **`TimeZoneSection`.**
   - Badge, combobox, preview, safety notice, Save, Cancel and the unsaved guard. Saved vs selected logic in a pure `zoneSectionState(saved, set, draft)`.
   - Done when tests pass for:
     - unset with no draft: "Not set", not dirty;
     - unset with a draft: dirty;
     - saved and draft equal (old spelling vs new): not dirty;
     - saved and draft differ: notice shown.
8. **`PostingScheduleSection` and `ScheduleEditor`.**
   - Replace `posting-slots.tsx`.
   - Done when it type-checks, the summary tests pass, and `posting-slots.tsx` is deleted with no importers left.
9. **Wire the tab and board.**
   - `time-zone-tab.tsx`: title, subtitle, and the two sections.
   - `settings-board.tsx`: `guardedNavigate` in `setActive`, and the tab label "Time & scheduling" with key `timezone` unchanged. Update the board description's last clause to "and its time and posting schedule".
   - Delete `ZonePicker`. `findZones` then has no caller outside `tests/zone-options.test.ts`, so delete it and that test block. Keep `zoneOptions`, `zoneName` and `ZoneSelect`.
   - Done when the full web `vitest run`, `tsc` and `eslint` are clean, `check-shared` is unchanged, and `/settings?tab=timezone` still opens the tab.
   - Done also when a grep of the new and changed files finds none of these (requirement 4, no browser-local leakage or double conversion): `getHours`, `getDate(`, `getDay(`, `setHours`, `toLocale*String` or `Intl.DateTimeFormat` without a `timeZone` option, and `new Date(` on a wall-time string with no `Z` or offset. The allowed pattern for wall time is `instantOf`/`checkWall`.
10. **Browser check on a local stack** (see §7). Screenshots go to `backups/sma-time/shots/`.
11. **Docs.**
    - Server `docs/HANDOVER.md`: a short merge note, the open questions, and the browser-check results.
    - `docs/DESIGN_SYSTEM.md` §7: add `ZoneCombobox` and the day chips to the table.
    - Commit in the server worktree.

Review: four-lens review (correctness, security, performance, maintainability) by four separate agents, once on this plan before task 1 and again before merge.

## 7. Verification

Unit (web vitest): tasks 1, 2, 4 and 7 above. Server: no code change. Run the existing server `tests/campaign-calendar.test.ts` and `tests/db/posting-slots.db.test.ts` once against `sma-testdb:55432` to confirm the semantics the summary describes.

Browser check:
- Throwaway worktrees of the branch. Server on 3901 and web on 3900 (`next dev -p 3900`, `SERVER_URL=http://localhost:3901`). Never 3100 or 3101.
- A fresh database on Docker `sma-testdb:55432` (`sma_time_1207`): `prisma migrate deploy` plus `prisma/seed.ts`.
- `OPENAI_API_KEY` unset, so the mock provider is used.
- Accounts: `playwright.t2.config.ts` runs `e2e/global-setup.ts`, so set `E2E_ROLES=owner,viewer` and `E2E_OWNER_*` / `E2E_VIEWER_*` in the shell (`e2e/README.md`). Make the viewer on the local database as the README says.
- Planner fixture (cases 9 and 11):
  - Two `SHORTLISTED` opportunities on the brand. With none, the run stops with "No ideas to plan" (`planner.ts:112-120`).
  - Under the mock, each idea gives one `INSTAGRAM_CAROUSEL` and one `PINTEREST_PIN` post (`planner.ts:191-196`). Assert on those two channels.
  - With channel defaults: carousels on Wednesdays (`[3]`) and pins on Mon/Wed/Fri, at 09:00 brand time, from tomorrow on (`planner.ts:90`), and never two of one channel on one day.
  - With Mon/Wed/Fri at 18:30 saved: both channels only on those days, at 18:30 brand time.
  - Start the run with POST `.../brands/{brandId}/agents/planner/runs`, or the agent's Run button. Read each run's results from `ContentItem.scheduledFor` in SQL and compare in the brand zone. Check whether the seed workspace needs credits for a run; if so, give it some on the local database only.
  - Case 10 needs one seeded post with a fixed `scheduledFor` (for example `2026-12-10T09:00:00Z`).
- `PLAYWRIGHT_BASE_URL=http://localhost:3900 npx playwright test -c playwright.t2.config.ts e2e/time-scheduling.spec.ts`. The spec is added in task 10 and kept.
- Viewports 1440, 1280 (assistant docked) and 390. Browser `timezoneId: "America/New_York"`, which differs from the brand zone. Fixed clock with `page.clock` where a date matters.

Cases:
1. No saved zone: "Not set · UTC" badge, UTC preview, schedule label "· UTC", browser suggestion shown, Save disabled.
2. Select Kolkata by typing "kolk" and pressing Enter: "Unsaved change", Kolkata preview, notice shown. Nothing saved: a network log shows no PUT.
3. Save: one PUT, then "Saved". The schedule label becomes "· Asia/Kolkata". Refresh keeps it.
4. Change to Paris (search "france"): the notice names Paris. Cancel puts Kolkata back and the guard clears.
5. Unsaved, then switch tab or click a sidebar link: the site's dialog asks. Keep editing stays. Discard leaves.
6. Save days Mon, Wed and Fri: one PUT. The summary sentence matches. Refresh persists.
7. Save time "18:30" (and "1830" normalised): the field shows 24-hour at 390 px and 1440 px, never AM/PM.
8. Use channel defaults, then Save: `PUT null`, the defaults summary shows, refresh persists.
9. Per-channel fallback: with defaults saved, run the Planner (mock). New Instagram posts land on Tue/Fri at 09:00 Kolkata. With Mon/Wed/Fri saved, a new run dates on those days at the saved time, one per channel a day.
10. Existing post keeps its instant: record `scheduledFor` of a seeded post (SQL on the local DB), change the zone Kolkata → Paris, check that `scheduledFor` is unchanged and the calendar shows the new local time.
11. A Planner run after the zone change uses Paris: slots at the saved time in Paris wall time.
12. DST:
    - clock at 2026-03-28 (Paris): the preview shows the change on 29 Mar;
    - preferred time "02:30" Paris on a Sunday: the summary is unchanged, and the server skips that day (existing test);
    - clock at 2026-10-24: the fall-back date shows.
13. Month and year boundaries: clock at 2026-12-31 23:30 UTC with Pacific/Kiritimati selected. The preview shows 1 Jan 2027, and the "your time" hint names the right day.
14. Repeated saves: double-click Save, and press Save while the bar's Save is pressed. Exactly one PUT, and the audit table gets one row (`brand.timezone_set` / `brand.posting_slots_set`).
15. Responsive at 390 px: chips wrap and `document.documentElement.scrollWidth <= 390`. The combobox list fits. No console errors.
16. Read-only role (viewer): no buttons, values shown.

Afterwards: stop the servers, drop the database, and remove the worktrees.

## 8. Failure modes

- **Double save:** the in-flight ref plus the disabled button stop it. The server skips no-op writes. Two people saving at once means last write wins, and the audit "before" may be stale (the known `ponytail` note in both routes). Accepted.
- **Zone saved while the schedule is dirty:** the schedule re-reads its label from the shared zone cache. The draft is kept, and the time is now read in the new zone. The notice said so before saving.
- **Planner mid-run during a zone change:** the run read the zone at its start (`planner.ts:85`), so its posts use the old zone. This is not handled. The next run uses the new one.
- **Old spelling stored ("Asia/Calcutta"):** `canonicalZone` on both sides, so it is not dirty and the old name still matches in search.
- **Browser without a zone in the table or with an older ICU:** the row shows the city only. `usableZone` guards formatting. The server still validates on PUT.
- **Abbreviations are ambiguous ("IST" = India, Israel, Ireland):** all of them are shown. Ranking does not guess.
- **Profile row missing and both sections saved at the same instant:** the two upserts race on `brandId` and one can 500. That save shows an error and Retry works. Rare, because the profile exists after onboarding. Documented, not handled.
- **Preferred time in a DST gap:** the server skips that day (existing). The UI does not warn. See owner questions.
- **Fall-back hour (an ambiguous time):** the server's `zonedInstant` takes one instant. The UI shows only wall time, so nothing is lost.
- **Read fails:** `LoadError` with Retry. Never shown as "Not set".
- **Tab switch with both sections dirty:** one dialog. Discard drops both.
- **Sidebar link to another settings tab while dirty:** the link guard skips it (same path). Planned fix in §5.5. If that is not built, the draft is lost without asking.

## 9. Ceiling

- One zone and one schedule per brand. Per-channel days or times need a new `postingSlots` shape and server semantics. `ScheduleEditor` is shaped for it.
- Search is a linear scan of about 420 entries per keystroke, well under 1 ms. The index build is about 30–80 ms once per page, on first focus. If the list grows a lot, debounce or prebuild.
- The country table is static. A new IANA zone shows city-only until the table is regenerated. The coverage test names it.
- The local time ticks once a minute. A tab left open across a DST change updates at the next tick.
- English labels only (`Intl.DisplayNames` "en"). Translating the settings page is a separate job.

## 10. Owner questions (most blocking first)

1. Rename the tab label to "Time & scheduling", keeping the URL `?tab=timezone`? Default: yes.
2. Is the inline notice before saving a zone change enough, or do you want a confirm dialog when a zone was already saved? Default: inline.
3. Which common zones should the suggestions show? Default: Paris, London, New York, Los Angeles, Kolkata, Dubai, Singapore, Sydney.
4. Should the page list each channel's usual days under "Channel defaults"? This needs `WEEKDAYS_BY_CHANNEL` moved to `shared/`, which is a server change. Default: no, text only.
5. "Recently selected" zones (kept in this browser): add now, or skip? Default: skip.
6. Should the schedule warn when the preferred time falls in a DST gap on some days (02:30 in Paris)? Default: no warning; the server skips that day.
7. Should a saved zone be clearable back to UTC from this page? The server allows it. Default: no.
8. Should "UTC" be offered as a selectable zone in search? Default: yes.
9. DESIGN_SYSTEM.md's colour table still shows purple. Update it to the built ink tokens in this branch's docs task? Default: yes, table only.
