# Time & scheduling (Settings → Time zone redesign): implementation plan

Date: 2026-12-07. Branch `time-scheduling` in both worktrees (`backups/sma-time/web`, `backups/sma-time/server`).
Scope: web only. No server code change, no migration, no new dependency. Mobile is out of scope.
Revision 2 (2026-12-07): after the four-lens review. The owner accepted all ten defaults in §10.

## 1. Goal

Settings → Time zone becomes "Time & scheduling". It has two sections at the same width: Business time zone and
Default posting schedule. The zone picker becomes a searchable combobox with a preview. The posting days become seven
day chips with a 24-hour time read in the saved business zone, and a plain summary. Each section saves on its own. The
tabs, the assistant panel, the shell and the design system stay as they are.

One spelling everywhere: "time zone" (two words), as the existing copy has it.

## 2. Current behaviour (web `f5b1860`, server `8003c27`)

Web:
- `components/settings/time-zone-tab.tsx:20-85` renders the tab. It reads with `useBrandZone` (`:22`) and saves with `saveBrandZone` (`:39`).
- `:31-33` is the "Not set" bug. With no saved zone, `shown` falls back to the browser's zone (`:32`), so `changed` is true on load and Save is live. The header at `:62` still says "Not set — times show in UTC".
- `:57` is the long paragraph.
- `:66` uses `ZonePicker` (`components/shell/zone-picker.tsx:25-59`). It is a search box over a native `<select size=8>` of all ~418 zones, labelled "City (Long generic name)" (`lib/zone-options.ts:5-30`). It shows no country, offset or DST.
- `:82` mounts `PostingSlotsSection` with `zones.brand = current ?? "UTC"`. The saved zone is the right one to read the time in, but with nothing saved the label reads "Time (UTC)".
- `components/settings/posting-slots.tsx`:
  - `:13-15` hold the days, Sun-first, shown Mon-first.
  - `:65-67` are a long paragraph.
  - `:72-77` are plain checkboxes.
  - `:81` is `<Input type="time">`, which follows the OS 12/24-hour setting and can show AM/PM.
  - `:87` disables Save with no days.
  - `:90-94` "Use each channel's usual days" saves `null` at once.
  - `:50` reloads after a save.
- `components/settings/settings-board.tsx`:
  - `:30` labels the tab "Time zone", with key `timezone`.
  - `:65-72` set the tab straight from `?tab=` and switch it with `history.replaceState`. Nothing asks about unsaved work, including sidebar links to another `?tab=` (`:63-64`), because the link guard skips same-path links (`components/context/unsaved.ts:184`).
  - `:154` sets `canEdit = context.edit || commercial.manage`.
  - `:172` is the page description.
- `components/shell/brand-zone-notice.tsx:9` links to `/settings?tab=timezone`. The key stays.
- `components/shell/brand-zone.ts`:
  - `:51-70` `useBrandZone` returns `{ zone, set, known, viewer, failed }` from one shared read per brand.
  - `:105-118` `saveBrandZone` PUTs, writes the answer into the shared cache and refetches campaigns, content and upcoming.
- `lib/zoned-time.ts` helpers: `wallIn`, `checkWall`/`instantOf` (a gap is refused; in the fall-back hour the later instant is taken), `zoneDay`, `canonicalZone`, `zoneLabel`, the private `offsetOf` (`:101-104`), `zoneShort`, `savedText`, `yourTimeHint`, `usableZone`, `brandZoneOf`, and the `formatter` cache (500 entries, `:17-26`).
- `lib/posting-slots.ts:5-9` `nextWeekdayAt`.
- The 24-hour field:
  - `components/products/campaigns.tsx:152` `timeProps` is the app's 24-hour text field.
  - `components/workspace/post-date-field.tsx:25-28` `typedTime` normalises "9:05" or "0905".
- `components/social/analytics/audience-insights.tsx:2-15` `countryName` (`Intl.DisplayNames`, the reader's language). Imported by `components/social/channel-analytics.tsx:9`.
- Unsaved changes: `components/context/unsaved.ts`.
  - `useUnsavedGuard(isDirty, { label, save, discard })` (`:259-271`).
  - `okToDiscard(proceed, stay)` (`:111-117`).
  - `saveFromBar` treats any result `!== false` as success (`:148`).
  - The bar is `components/shell/unsaved-bar.tsx`. It offers Save only with exactly one dirty entry (`:48`).
  - The URL-follows-after-asking pattern is `components/workspace/workspace.tsx:187-215`.
- `components/filters/platform-filter.tsx` is the one hand-built ARIA 1.2 combobox. `nextActive` is in `lib/platform-filter.ts:68-75`.
- `PageSection` (`components/ui/page-section.tsx:12-25`): h2 heading, with `description` and `actions` slots.
- `StatusBadge` (`components/ui/status-badge.tsx`): `quiet` pill, tones `good | warn | bad | muted | info` (`lib/status.ts:1`).
- `components/agents/plan-with-agents.tsx:315` names "(Settings, Time zone)".

Server (unchanged):
- `prisma/schema.prisma:296` `BrandProfile.timeZone String?`; `:299` `postingSlots Json?`, holding `{ days: 0..6 (0 = Sunday), time: "HH:MM" }`.
- `.../brands/[brandId]/time-zone/route.ts` and `server/brand-zone.ts:71-87`:
  - PUT `{ timeZone }` (setters: context.edit or commercial.manage).
  - Stores the canonical name. Refuses offsets and `Etc/GMT±N` with a 400 and accepts `UTC`.
  - A no-op PUT writes nothing. Only `timeZone` is written, with an audit row. No stored instant moves.
- `.../posting-slots/route.ts`:
  - PUT `{ postingSlots }`. Empty days give a 400 (`shared/posting-slots.ts:51-58`). Only `null` means channel defaults, and it drops the time.
  - A no-op PUT writes nothing. It answers with the stored value.
- `server/content/calendar.ts` (the source of truth for the summary copy):
  - `WEEKDAYS_BY_CHANNEL` (`:11-23`): YouTube has `[]` and is never dated in either mode.
  - `nextSlot` (`:40-71`):
    - Prefs replace every channel's usual days and 09:00.
    - Without `until`, the search spans 30 days, so a post can stay undated when free days run out.
    - With a dated campaign window (`until`): preferred days first, then any weekday. Without prefs: any weekday at the later of 09:00 and `from`.
    - At most one post per channel per brand-local day.
    - A time in a DST gap skips that day.
- `server/agents/definitions/planner.ts`:
  - `:85-87` read the zone and prefs once per run.
  - `:90` dates from tomorrow, or a workflow's `schedule.from` day in the brand zone.
  - `:112-120` need SHORTLISTED (or NEW recommended) ideas.
  - `:191-196`: the mock gives one `INSTAGRAM_CAROUSEL` and one `PINTEREST_PIN` per idea.
- `server/ai/provider.ts:74-75` uses `mock` when `OPENAI_API_KEY` is empty.
- Credits: `UNLIMITED_CREDIT_WORKSPACES` (`server/services/credits.ts:20`); `requirePlan` (`server/services/subscriptions.ts:33`) answers 402 without a plan.
- An archived brand is refused by `server/auth/access.ts:69`, so its GET fails and the tab shows the load error.

**Server code change needed: none.** Only this plan, `docs/HANDOVER.md` and `docs/DESIGN_SYSTEM.md` change in the server repo.

Design system: `docs/DESIGN_SYSTEM.md` §4, §5, §10, §12. Its colour table still shows the old purple. The built tokens are in web `app/globals.css:17-45` (ink `--primary #1c1917`, `--accent #ebe8e3`, `--control`). Follow globals.css. The table is fixed in task 11 (owner OK).

## 3. Zone data source

- **Zone list:** `allZoneIds()` in `lib/zone-options.ts`, pulled out of `zoneOptions`. It is `Intl.supportedValuesOf("timeZone")` through `canonicalZone`, deduplicated. The search adds `"UTC"`, which the server accepts.
- **Country:** Intl has no zone-to-country lookup. Add `lib/zone-countries.ts`, mapping IANA id to ISO alpha-2.
  - It is generated from IANA `zone.tab` (public domain) by `scripts/zone-countries.mjs`. The header names the tzdb version and the command.
  - About 420 entries. It is loaded with a dynamic `import()` inside the index build, so only this page pays for it.
- **Country names:** `countryName` moves from `audience-insights.tsx` to `lib/country-name.ts`, and both importers are updated. It keeps the reader's language by default. The zone search passes `"en"`, because the settings labels are English (§9). English wins on this page.
- **Abbreviations and long names:** `zoneShort` and a new `zoneLongName` (pulled out of `zoneName`). They are filled in during idle time, in chunks (§5.1).
- **Offsets and DST:** computed only for the rows shown (memoised on the hits list) and for the selected zone.
- **Older browsers:** format with `usableZone(id)` or the browser's own id. Show the canonical name. Catch errors per row, so one bad zone shows its city and id only.

## 4. Reuse

| Need | Reuse | Change |
|---|---|---|
| Read and save the zone | `useBrandZone`, `saveBrandZone` | none |
| Read and save the schedule | `request`, `useLoad` | use the PUT answer, no reload |
| Zone math | `wallIn`, `savedText`, `instantOf`, `zoneDay`, `canonicalZone`, `usableZone`, `zoneShort`, `yourTimeHint` | add `offsetMinutes(zone, at)`; `offsetOf` formats from it |
| Zone list and names | `lib/zone-options.ts` | pull out `allZoneIds` and `zoneLongName`; the search lives here |
| Country names | `countryName` | move to `lib/country-name.ts` with an optional locale |
| Combobox keys | `nextActive` | move to `lib/listbox.ts`, re-exported from `lib/platform-filter.ts` |
| 24-hour field | `timeProps`, `typedTime` | new `lib/time-input.ts`: `typedTime` plus `TIME_INPUT_PROPS` (`type: "text"`, `inputMode: "numeric"`, placeholder `HH:mm`, `maxLength: 5`), used by campaigns, settings and post-date-field |
| Unsaved | `useUnsavedGuard`, `okToDiscard`, the `workspace.tsx:187-215` pattern | none |
| Sections | `PageSection` (h2, `description`, `actions`) | none |
| Badges | `StatusBadge quiet` | none |
| Load and error | `ListSkeleton`, `LoadError` | none |

`ZoneSelect` (the campaigns dialog) and `zoneOptions` keep their behaviour. `ZonePicker` and `findZones` lose their callers and are deleted, together with their test block.

## 5. Page design

- Tab label: "Time & scheduling" (key `timezone`).
- Board description (`settings-board.tsx:172`): "Configure your business time zone and the default posting schedule used by your AI agents." This is the owner's subtitle with the house spelling.
- Inside the tab: two `PageSection`s (h2, `gap-5`), with no extra tab heading and no nested cards.
  - **"Business time zone":** description "Used for the calendar, new posts and agent planning."; `actions` holds the badge.
  - **"Default posting schedule":** description "When the Planner dates the posts it plans."; `actions` holds the badge.
- Badges (`StatusBadge quiet`):

  | Badge | Tone |
  |---|---|
  | Saved | `good` |
  | Not set · UTC | `warn` |
  | Unsaved change | `muted` |
  | Couldn't read | `bad` |
  | Custom days | `good` |
  | Channel defaults | `muted` |

- The combobox and preview sit side by side from a container query (`@container`, `@2xl:grid-cols-2`), not a viewport breakpoint.
- Read-only roles see values with no buttons, and one muted line naming who can change them.

### 5.1 Time zone combobox (`components/settings/zone-combobox.tsx`)

- ARIA 1.2 combobox, inline (no portal). `input role="combobox"` with `aria-expanded`, `aria-controls`, `aria-autocomplete="list"` and `aria-activedescendant`, over a `ul role="listbox"` of `li role="option"`.
- Keys:
  - Arrows wrap; Home and End work (`nextActive`).
  - Enter selects and closes.
  - Escape closes, or clears the query when already closed.
  - Tab closes.
  - A clear button labelled "Clear search" empties the query.
- Results:
  - At most 8 rows: the city, then "Country · IANA id · UTC+05:30" in `text-xs`.
  - The accessible name is "Kolkata, India, Asia/Kolkata, UTC+05:30".
  - Below the rows: "N more, keep typing", and a `role="status"` count.
  - Highlights are React spans; text is never injected as HTML.
- Search:
  - Matching uses `String.includes` on folded text (lower case, accents removed, "_" read as a space), never `new RegExp(query)`.
  - Rank order: city prefix, country name or code, IANA id, abbreviation (exact), long name. Ties sort by city.
  - Old names match through `RENAMED_ZONES`.
- Empty query: "Suggested". The browser's zone comes first, as "Your browser", when it differs from the saved zone. Then come Paris, London, New York, Los Angeles, Kolkata, Dubai, Singapore and Sydney. Picking one only fills the draft.
- Index (`lib/zone-options.ts`):
  - `buildZoneIndex()` runs when the tab opens, with no Intl date formatting. It holds id, city, country code and name, aliases, and pre-folded text.
  - `fillZoneNames(index, now)` then adds abbreviations and long names (pre-folded) while each idle turn has time left (`requestIdleCallback`'s `timeRemaining() > 2`, falling back to `setTimeout` with an 8 ms budget). It runs once per index from when the tab opens, not tied to the list being open, and skips zones already named, so a fill cut short by leaving the tab resumes. Search uses whatever is filled so far.
  - Built once per page load.
- Row offsets are computed with `useMemo` on the hits list, not in JSX.

### 5.2 Preview (inside the time zone section)

- Shows city and country, the IANA id, the local date and time now (`savedText(now, zone)`, 24-hour), the UTC offset, and DST:
  - "Daylight saving: changes to UTC+01:00 on Sun 25 Oct"; or
  - "No daylight saving".
- The clock is a leaf `<ZoneClock zone>` that re-renders once a minute, aligned to the minute. Nothing else re-renders on the tick.
- `lib/zone-info.ts` `nextOffsetChange(zone, now)`:
  - Steps one day at a time for up to 366 days, then halves down to the minute.
  - Uses one formatter per scan, memoised per zone and day.
  - Africa/Casablanca (two changes around Ramadan) must pass.
- States come from a pure `zoneSectionState({ known, failed, set, saved, draft, usable })`:
  - Not known (forbidden or unreadable): "Couldn't read". It is never dirty and has no Save.
  - Known, not set, no draft: "Not set · UTC". The preview shows UTC, with "The calendar and agents use UTC until you save a time zone."
  - Draft different from saved: "Unsaved change". The preview shows the draft, with "Saved: Europe/Paris" (or "Saved: none, UTC").
  - Saved, no draft: "Saved".
  - A stored zone this browser can't use shows its id ("Europe/Kyiv"), never "Not set · UTC".
- The browser zone is never pre-selected, so the page is not dirty on load.

### 5.3 Notice before saving a zone change (inline, owner OK)

Shown while the draft differs from the saved zone:
- "Posts already scheduled keep their exact moment. Their local times may read differently."
- "Future planning, the calendar and your preferred posting time (09:00) will use Europe/Paris."

### 5.4 Default posting schedule (`components/settings/posting-slots.tsx`, edited in place)

- Day chips:
  - Seven native checkboxes in labels, Mon to Sun, each with `aria-label` "Monday" and so on, in a `fieldset` with legend "Posting days".
  - `min-h-11 min-w-12`, wrapping. Comment: "matches SegmentedRadios; change both".
- Time:
  - `Input` with `TIME_INPUT_PROPS`, normalised on blur with `typedTime`. An invalid entry shows an inline error (`aria-describedby`) and keeps Save disabled.
  - The readout reads "· Asia/Kolkata", or "· UTC (no business time zone yet)".
  - Then `yourTimeHint` for the first ticked day.
  - Always the saved zone. While the zone section has a draft, one line says: "Uses Asia/Kolkata until you save the new time zone."
- "Use channel defaults" (ghost button) clears the ticked days in the draft. Save then sends `null`. Deliberate: unticking every day means channel defaults, and the time goes back to 09:00, because the server stores no time with `null`. With no days ticked, the time field is disabled.
- The editor body is an unexported `ScheduleEditor` in the same file.
- Summary: `scheduleSummary(slots, zone)` in `lib/posting-slots.ts`. Its source-of-truth comment names `calendar.ts` `nextSlot` and `WEEKDAYS_BY_CHANNEL`.
  - With days:
    - "The Planner dates the posts it plans on Monday, Wednesday and Friday at 09:00 Kolkata time."
    - "At most one post per channel a day. Campaigns with an end date use these days first, then any free day in the campaign."
    - "Posts can stay undated if no free day is left in the next 30 days."
    - "YouTube videos are never dated."
    - "Posts already on the calendar keep their date."
  - Channel defaults:
    - "No days chosen. The Planner dates posts on each channel's usual days at 09:00 Kolkata time. Campaigns with an end date can take any day in the campaign."
    - The same YouTube and "keep their date" lines.
  - With no zone saved, "Kolkata time" reads "UTC". Day lists use `Intl.ListFormat("en-GB")`, Monday first, and "every day" for all seven.
  - Tests check the meaningful parts (days, time, zone, mode), not the whole sentence.

### 5.5 Saving

- Each section has its own draft, Save, Cancel and status line (`role="status"` or `role="alert"`).
  - The zone section uses `saveBrandZone`, whose answer goes into the shared cache.
  - The schedule section PUTs and keeps the answer as `stored`, with no reload.
- `save()` validates and normalises the time itself, because the bar can call it. Invalid input returns `false`.
- No duplicates: an in-flight ref holds the pending promise. A second call returns that same promise, never `undefined`. The result is `true` or `false`, as `saveFromBar` expects.
- Save is disabled when nothing changed, while saving, or when the time is invalid. The reason is shown as visible text.
- Errors keep the draft.
- Unsaved guard: each section calls `useUnsavedGuard(dirty, { label, save, discard })`.
- The board uses the `workspace.tsx:187-215` pattern:
  - It renders from a local `shownTab`.
  - An effect on `?tab=` (clicks, arrow keys and sidebar links all change the URL) calls `okToDiscard(show)`. If that returns false, the URL is put back at once with `replaceState`. Discard runs `show`, which sets `shownTab` and writes the URL. Keep editing leaves the restored URL.
  - Arrow-key focus moves only when the tab actually shows.
- With both sections dirty, the bar shows Discard only, with generic text (`components/shell/unsaved-bar.tsx:48`). This is accepted.
- Only the section's own field is sent, so unrelated settings are untouched.

## 6. Tasks

Every task ends with: web `npx tsc --noEmit`, `npx eslint <touched files>`, `npx vitest run` green, and its own commit in the web worktree.

1. **Time-input helpers.** Create `lib/time-input.ts` with `typedTime` and `TIME_INPUT_PROPS`. Remove the definition from `post-date-field.tsx` (import it there) and `timeProps` from `campaigns.tsx`. Use the props in both, and fix the test import.
   - Done: `grep timeProps` finds nothing, and there is one `typedTime` definition.
2. **Small moves.** Create `lib/country-name.ts` (with an optional locale), `lib/listbox.ts` (`nextActive`, re-exported from `lib/platform-filter.ts`), and `offsetMinutes` in `lib/zoned-time.ts` (with `offsetOf` built on it). Update the importers.
   - Done: existing tests pass, and there are tests for `offsetMinutes` in Paris summer and winter and in Kolkata.
3. **Zone info.** Create `lib/zone-info.ts` with `nextOffsetChange` and `observesDst`.
   - Done: tests pass for Paris (2026-03-29 and 10-25), New York (03-08 and 11-01), Sydney, Kolkata (none), and Casablanca.
4. **Country table and search.**
   - Create `scripts/zone-countries.mjs` (reads a downloaded `zone.tab` given as a path) and the generated `lib/zone-countries.ts`.
   - In `lib/zone-options.ts`: `allZoneIds`, `zoneLongName`, `buildZoneIndex`, `fillZoneNames` and `searchZones(index, query, limit = 8)`.
   - Done when tests pass for:
     - coverage: every id resolves to a country, or is on a short allow-list (noted as depending on Node's ICU version);
     - Asia/Kolkata found by "kolkata", "india", "IN", "calcutta" and "Asia/Kol", and by "IST" with names filled at a winter `now`;
     - Europe/Paris found by "paris" and "france", and by "CET" at a winter `now`;
     - "utc" finds UTC; "zzz" finds nothing; "(" is safe.
5. **Schedule summary.** In `lib/posting-slots.ts`: `scheduleSummary` and `scheduleDirty`.
   - Done when tests pass for:
     - zero days with any time equals saved `null`;
     - 1, 2, 3 and 7 days;
     - Monday-first order;
     - channel defaults;
     - UTC and Kolkata;
     - a Sunday after Thu 31 Dec 2026 with `nextWeekdayAt`.
6. **Section state.** `zoneSectionState`.
   - Done when tests pass for: not known; unset with no draft; unset with a draft; the old spelling equal to the saved zone; a draft that differs; a zone this browser can't use.
7. **`ZoneCombobox` and `ZoneClock`.**
   - Done: it type-checks. Keyboard behaviour is checked in the browser (vitest runs with no DOM).
8. **Sections.** The time zone section (new, in `time-zone-tab.tsx`) and `posting-slots.tsx` edited in place, with guard, in-flight promise and PUT answer.
   - Done: type-checks; tasks 5 and 6 tests pass.
9. **Board and copy.**
   - Tab label, board description, the `shownTab` guard, and delete `ZonePicker` and `findZones`.
   - Copy and comments use "time zone" (`plan-with-agents.tsx:315` gets "(Settings, Time & scheduling)", plus the comments in `posting-slots.tsx`, `time-zone-tab.tsx` and `brand-zone-notice.tsx`). The synced `shared/` comment stays.
   - Done:
     - the full suite, tsc and eslint are clean;
     - `check-shared` is unchanged;
     - `?tab=timezone` opens the tab;
     - in the browser, a dirty section plus a sidebar link to `?tab=languages` asks first;
     - a grep of the new and changed files finds no `getHours`, `getDate(`, `getDay(`, `setHours`, no `toLocale*String` or `Intl.DateTimeFormat` without `timeZone`, and no `new Date(` on a wall string.
10. **Browser check** (§7). Commit the UI spec `e2e/time-scheduling.spec.ts`.
11. **Docs (server worktree).**
    - `docs/DESIGN_SYSTEM.md` colour table to the built tokens, in its own commit.
    - §7 rows for `ZoneCombobox` and the day chips, plus a `docs/HANDOVER.md` section with results and the Planner checks.

## 7. Verification

Unit tests: tasks 1–6.

Stack:
- Throwaway worktrees under `backups/sma-time/run/`. Server on 3901, web on 3900 (`next dev -p 3900`, `SERVER_URL=http://localhost:3901`). Never 3100 or 3101, and never `apps/*`.
- A dedicated server `.env`, written fresh, never copied from `apps/server/.env`, holding only:
  - `DATABASE_URL` and `DATABASE_URL_UNPOOLED`, both `localhost:55432/sma_time_1207`. Print both hosts before migrating.
  - `OPENAI_API_KEY=` and empty `SMTP_*`.
  - `AUTH_SECRET`, `AUTH_URL`, `AUTH_TRUST_HOST`, `WEB_ORIGINS`, `SEED_OWNER_PASSWORD`, `UNLIMITED_CREDIT_WORKSPACES=<seed workspace>`, and `E2E_*`.
  - No storage or integration secrets.
- Egress guard: `NODE_USE_ENV_PROXY=1 HTTP_PROXY=http://127.0.0.1:9 HTTPS_PROXY=http://127.0.0.1:9 NO_PROXY=localhost,127.0.0.1`.
- `prisma migrate deploy`, then the seed. The viewer is made with `joinFromInvitation` on a local fake address.
- `page.clock` moves only the browser clock, never the server's.

UI cases (committed spec, at 1440, 1280 and 390; browser `timezoneId` America/New_York):
1. No saved zone: "Not set · UTC", UTC preview and label, browser suggestion, Save disabled.
2. Type "kolk", press Enter: "Unsaved change", notice shown, no PUT.
3. Save: one PUT, then "Saved"; the label reads "· Asia/Kolkata"; a refresh keeps it.
4. Search "france", pick Paris, Cancel: back to Kolkata, not dirty.
5. Dirty, then a tab click, then a sidebar link to `?tab=languages`: the dialog asks both times. Keep editing stays; Discard leaves.
6. Save Mon, Wed and Fri: one PUT, the summary matches, a refresh keeps it.
7. Type "1830": it shows 18:30, never AM/PM.
8. Use channel defaults, then Save: PUT `null`, the defaults summary shows.
9. Double-click Save, and the bar's Save: one PUT each.
10. 390 px: chips wrap, `scrollWidth <= 390`.
11. Viewer: read-only.
12. DST: `page.clock` at 2026-03-28 with Paris: the change on 29 Mar shows; at 2026-10-24 the fall-back date shows.
13. Save Pacific/Kiritimati, clock at 2026-12-31 23:30Z: the preview reads 1 Jan 2027.

Planner cases (a scripted check run once and recorded in HANDOVER; fresh SHORTLISTED ideas seeded before each run):
- P1. Channel defaults, zone Paris: carousels on Wednesdays and pins on Mon, Wed and Fri, at 09:00 Paris (08:00Z in December).
- P2. Mon, Wed and Fri at 18:30, zone Paris: both channels only on those days at 17:30Z.
- P3. Change the zone to Kolkata and run again: 18:30 Kolkata = 13:00Z. A seeded post at `2026-12-10T09:00:00Z` keeps its instant (SQL before and after).
- P4. Audit rows: one `brand.timezone_set` per real change.

Screenshots go to `backups/sma-time/screens/`. Afterwards, stop the servers, drop the database and remove the worktrees.

## 8. Failure modes

- **Double save:** the in-flight promise and the disabled button stop it. Two people saving at once: last write wins. The audit "before" may be stale (the known note in both routes).
- **Zone saved while the schedule is dirty:** the label follows the shared cache and the draft stays.
- **Planner mid-run:** it keeps the zone it read at the start.
- **A pending workflow:** its `schedule.from` day is read in the zone at run time, so after a zone change it starts on that day in the new zone.
- **Old spelling stored:** `canonicalZone` on both sides, so it is not dirty.
- **A zone the browser can't format:** `usableZone`, a per-row catch, and the city and id shown.
- **Profile row missing and both sections saved at once:** one upsert can 500. The error shows and Retry works.
- **Preferred time in a DST gap:** the server skips that day, with no UI warning (owner OK).
- **Archived brand:** the GET is refused (`access.ts:69`), so the tab shows the load error and no Save.
- **Both sections dirty:** the bar shows Discard only. One dialog covers both.

## 9. Ceiling

- One zone and one schedule per brand. Per-channel days would need a new `postingSlots` shape and server rules.
- The index build when the tab opens has no date formatting (a few ms for about 420 entries). Filling the names takes about 140–410 ms in total (measured), spread over idle turns by `timeRemaining`, never in one long task. Search is a linear scan under 1 ms. The country table is fetched once, when the tab opens.
- The country table is static. A new IANA zone shows city-only until the script is rerun, and the coverage test names it.
- The clock ticks each minute.
- Labels are English only.

## 10. Owner decisions (2026-12-07, all defaults accepted)

1. The tab label is "Time & scheduling"; the URL stays `?tab=timezone`.
2. An inline notice before a zone change, with no dialog.
3. Common zones: Paris, London, New York, Los Angeles, Kolkata, Dubai, Singapore, Sydney.
4. Channel defaults are described in text only (`WEEKDAYS_BY_CHANNEL` stays on the server).
5. No recent zones.
6. No DST-gap warning.
7. No clearing back to UTC.
8. UTC is selectable.
9. The design-doc colour table is fixed in this branch, in its own commit.
10. The sidebar-link guard is built.
