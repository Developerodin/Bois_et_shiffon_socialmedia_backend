# Scout ideas list: load on scroll, review mode, compact view, best first and bulk on a filter (2026-12-07)

Branch `scout-ideas-ux` in server (this doc only). Plan only: nothing here is built yet. Each phase is built on its own
branch (see "Phases and suggested order").
Inspected on web main 08d396b and server main 40d9132; revised 2026-12-07 after the four-lens review against web main
a0603e8 and server main bca64cb (reports in `backups/reviews-1207/scout-plan-*.md`). Between those bases nothing
changed in `opportunity-list.ts`, `idea-lifecycle.ts`, `shared/ideas.ts`, the opportunities routes, `idea-list.tsx`,
`use-ideas-pages.ts` or `lib/ideas-filter.ts`; `shared/` and `shared/.hash` did move in both repos (see Contract
changes). Builds on `2026-12-04-scout-ideas.md` (its Contract, keyboard, bulk and Phase 4 sections stay binding unless
this doc says otherwise).

Owner's choice (2026-12-07), all four:
1. Load on scroll, with a "Load more" fallback, a "Jump to top" button with "40 of 151", and the "Showing x of y" count
   hidden once everything is loaded.
2. Review mode: one idea at a time, full size; Shortlist / Dismiss / Snooze go to the next; S, D, Z and Left/Right;
   undo of the last decision; progress ("12 of 151"); leaving returns to the same spot in the list.
3. Compact view (one line per idea, click to expand) remembered per browser, and network logo chips as one-click
   platform filters beside the existing Platforms menu.
4. A "best first" sort with Scout's advice and product fit first, and bulk actions on a whole filtered group, with a
   confirm showing the count, done on the server by filter.

Note: "Showing 20 of 151" is the drawer (`idea-list.tsx:417`); "Load more ideas" is the workspace Ideas panel's button
(`content-panels.tsx:466`). The drawer's own button says "Load more". This plan changes the drawer only; whether the
Ideas panel gets the same is owner question Q14.

The owner answered the questions on 2026-12-07 evening ("Owner answers" at the end, binding). A `(Qn)` tag marks a
requirement that follows answer Qn. One question is still open (Q25); its requirement is written at the recommended
answer until the owner says otherwise.

## What exists, and whether it fits (reuse first)

| Need | Exists | Fits? |
|---|---|---|
| Paging | `useIdeasPages` (`web/components/workspace/use-ideas-pages.ts`): page 1 polled, `loadMore()`, tail refetch (`tailAction`, `tailLimits`), `hide`/`unhide`, `refresh()` burst, Scout-run restart | Yes, for load on scroll: the observer only calls `loadMore()`. Not for review mode's paging (see Phase 4: why review keeps its own cursor). It gains three additive return fields: `loaded`, `settling` (Phase 1) and `nextCursor` (Phase 4). |
| Generic fetch | `useLoad` (`web/components/settings/shared.tsx:173`), `useJob`/`useBrandData` (`use-job.ts`) | `useLoad` is one fetch's state with a tab cache and `set()` (since web 7f8cccb), but no cursor and no page merge: not for paging. `useJob` is what `useIdeasPages` already sits on. Nothing new needed. |
| Poll | Drawer page 1 every 20 s (`DRAWER_POLL = JOB_INTERVALS.agentWatch`), facets once per status and on total change | Yes, unchanged. |
| Single action | `act(id, body)` in `idea-list.tsx`: PATCH, `hide`, focus next, Undo toast (`offerUndo`), then `void refresh()` | Yes, for review mode, with one additive options argument and a result (Phase 4). |
| Bulk by ids | `POST opportunities/bulk` (`IDEA_BULK_MAX` 100 ids, all or none, 30/min/person), `applyIdeaAction` (`idea-lifecycle.ts`), bulk bar, `undoSteps`/`runUndo` | The core (`applyIdeaAction`'s transaction) is reused for bulk on a filter. The route is not: a filter can match more than 100 and the web must not load every id. |
| Keys | `listKey`/`keyDecision` (`idea-actions.ts`): Up/Down, S, D, Z (opens the Snooze menu), Enter, X, on the list container, focused card only | Yes. Review mode adds a sibling `reviewKey` (Left/Right, S, D, Z, Ctrl/Cmd+Z, Escape) in the same file, same guards. Z stays snooze everywhere. |
| Filters | `IdeasFilter` + `useIdeasFilter(base, "drawer")` (sessionStorage `scout-ideas-filter:<base>`), `NarrowMenu`, `PlatformFilter` + `PlatformChips` (`components/filters/platform-filter.tsx`), `platformOptions`/`toggleValue` (`lib/platform-filter.ts`) | Yes. The logo chips write `filter.platforms` through `toggleValue`: one state, one query, no second filter. |
| List where (server) | `ideasWhere(s, status, platforms, at)` (`opportunity-list.ts`, exported, "the predicate the Unassigned count and the list share"); `listIdeas` adds `heldWorkflowIds`, the `product` lookup, `narrowWhere` and the sort's `where` inline | Yes: one async resolver built on `ideasWhere` serves the list, the bulk preview and the bulk write (Phase 5). No second where builder. |
| Expired predicate | `FILTERS.history.where`/`.sql` second branch (`{ status in IDEA_EXPIRABLE, validUntil <= now }`), `ideaView`'s `expired` in `idea-actions.ts` | Yes: lifted into one `expiredWhere(now)` used by `FILTERS.history` and `kind=expired` (Phase 3). |
| View memory | `cal.view.v1` (`content-panels.tsx:481`, localStorage, read after mount), `tasks.view.v1` | Yes: the same pattern, key `scout-ideas.view.v1`, an inline copy that names `cal.view.v1` as its source. (Six inline copies already exist; a shared hook is out of scope, noted for the handover.) |
| View switch | `SegmentedRadios` (`components/ui/segmented-radios.tsx`, `DESIGN_SYSTEM.md` component table), already used in `idea-list.tsx` for the tabs (`size="sm"`) | Yes, for Cards / Lines. Not the calendar's hand-rolled `viewSwitch` (`content-panels.tsx:561`, a third pill strip) and not `PillTabs` (it needs `aria-controls` panels; Cards and Lines are one list shown two ways). |
| Bar height | `UnsavedHost` (`components/shell/unsaved-bar.tsx:116-140`): `ResizeObserver` publishes `--unsaved-bar-h`, `0px` when hidden; the peek already ends above it (`peek.tsx:99`) | Yes: copied for the drawer's bulk bar as `--ideas-bar-h` (Phase 1). |
| End and empty screens | `EmptyState` (`components/ui/empty-state.tsx`: `action`, `headingId`) | Yes, for review mode's end screen. |
| Logos | `channelIcon` (`lib/post-labels.ts`), `platformOptions(...).icon` | Yes. Instagram formats share `InstagramMark`. |
| Card | `IdeaCard` (memo, `sameCard`), an `<li>` shared with the Ideas panel | Yes: compact is a prop on it, not a second card. Review mode renders the same card, expanded. |
| IntersectionObserver | `components/workspace/post-review/section-strip.tsx` (root = `closest("[data-peek-body]")`, rAF-throttled scroll listener) | Yes: the same root and throttle pattern. |
| Scroller | `peek.tsx:164` `<div data-peek-body … overflow-y-auto>`; Escape on the peek's `aside` closes it unless `e.defaultPrevented`. The drawer body is an `@container` (`agent-drawer.tsx:119`); from `lg` the drawer is `min(var(--peek-w), 75vw)` wide (`peek.tsx:98`) | Review mode's Escape must `preventDefault()` so it leaves review, not the drawer. Layout steps inside the drawer use container queries, not window breakpoints (`DESIGN_SYSTEM.md` "Container queries"). |
| Server sort and filters | `opportunity-list.ts` `SORTS` (best, recent, overlooked), `Narrow` (q, product, format, fresh, timing), keyset cursor carrying its sort | Extended additively: one sort, two filter params, one paging loop for all sorts. |
| Web tests | `jsdom`, `@testing-library/react` and `@testing-library/dom` are on web main (7f8cccb); `tests/use-load-effect.test.ts` is the pattern (`// @vitest-environment jsdom` in a `.ts` file, `createElement`) | Yes: nothing to install. |
| Browser automation | Web `e2e/` Playwright stack with a guarded throwaway DB (the settings fixture refuses anything but `localhost:55432`, see `settings-layout.spec.ts`) | Yes, for Phase 4 only (Q28). |

Other branches: server `scout-ideas` (546591c, plan-doc commits and the superseded 5bd4fa5) and `calendar-roadmap`
are unmerged; neither touches `opportunity-list.ts`, `idea-lifecycle.ts` or the opportunities routes today. Web has no
unmerged branch touching the drawer. Re-check before each phase starts.

## Decisions that apply to every phase

- Everything stays behind the existing `scout-ideas` flag (flag-on list only; `LegacyScoutOutputs` untouched) (Q15).
- No migration, no new enum value, no new column. The only stored changes are extra AuditEvent metadata keys
  (`byFilter: true`, `batch`) and one extra AuditEvent per filter run (Phase 5, Q22), which old code ignores
  (`ideaDecisionSummary` reads `action`, `until`, `reason` only). EC2's older code reads and writes the same rows exactly
  as today.
- Deploy order. The repos deploy separately and EC2 runs older server code.
  - Phases 3 and 5: the server merges first, and the EC2 server with the change is live before any web build that
    uses it is deployed (Q18).
  - `sort=fit` as the drawer's default needs a web fallback as well. `clearFilters` (`idea-list.tsx:356`) keeps
    `sort`, so "Clear filters" does NOT recover from a 400 on `sort=fit`: every tab would show `LoadFailed`. The guard:
    on a 400 whose detail starts `sort:` or `cursor:`, the drawer rewrites its stored filter once to `sort: "best"` and
    reloads (Phase 3, Q18).
  - `signal=` and `kind=` against an older server: ignored, not refused (it reads only its own narrowing keys), so the
    list shows every idea while "Filters (n)" counts them, until the server updates (EC2 deploys first). `cleanIdeasFilter`
    keeps only values this web knows.
  - `bulk-filter` against an older server: 404, shown in the confirm as an error; nothing changes.
- Every sort stays on the server; nothing is sorted in memory (2026-12-04 decision M4).
- Gates unchanged: reading `brand.read`; deciding (incl. review mode and bulk on a filter) `content.create` (Q23); Plan
  `agents.run`; Translate `agents.read`. Permission keys only, no role names.
- Touch targets: every new control gets `pointer-coarse:min-h-11` (or `size-11` for icon buttons).
- Motion: every new transition carries `motion-reduce:transition-none`; programmatic scrolls use `behavior: "auto"`
  when `prefers-reduced-motion: reduce` matches (as `goToSection` does).
- Layout inside the drawer: container steps on the drawer body's `@container` (`agent-drawer.tsx:119`), never window
  breakpoints. Each layout check runs at 390 px and at a narrow drawer in a 1440 px window.
- New props on `IdeaCard` (`compact`, `mode`, `onAction`) are stable values or `useCallback`s, so `sameCard` keeps
  skipping re-renders on the 20 s poll; each is added to the existing `sameCard` test.
- Each phase's last task: update `server/docs/DESIGN_SYSTEM.md` for what it adds and add its HANDOVER entry (listed per
  phase below).

## Contract changes (`shared/`, then `sync:shared`)

All in `server/shared/ideas.ts` (and `idea-signals.ts` untouched):

```ts
// Phase 3
export const IDEA_SORTS = ["best", "recent", "overlooked", "fit"] as const;   // "fit" appended: old cursors still parse
export const IDEA_SIGNAL_FILTERS = ["product_fit"] as const satisfies readonly IdeaSignalKey[]; // signal= ; renaming the signal breaks the build
export type IdeaSignalFilter = (typeof IDEA_SIGNAL_FILTERS)[number];
export const IDEA_HISTORY_KINDS = ["expired"] as const;                        // kind= ; status=history only
export type IdeaHistoryKind = (typeof IDEA_HISTORY_KINDS)[number];

// Phase 5
export const IDEA_FILTER_BULK_MAX = 500;  // Q11c: owner sets the number
export type IdeaFilterBulkPreview = { count: number; max: number; digest: string }; // digest: Q19
// IdeaBulkResult gains optional previous values, so Undo works for rows the web never loaded and can tell which it can't:
export type IdeaBulkResult = { ok: true; changed: { id: string; from: IdeaStatus; snoozedUntil?: string | null; dismissReason?: string | null; validUntil?: string | null }[] };
```

Flow, as the HANDOVER describes: after the server merge, from the server repo
`MOBILE_DIR=<scratch folder> WEB_DIR=<web worktree> npm run sync:shared` (the script deletes and rewrites each target,
so `MOBILE_DIR` points at a scratch folder: mobile is out of scope), then `npm run typecheck` in web (runs
`scripts/check-shared.mjs`, which compares `shared/.hash`). The script also rewrites the server's own
`shared/.hash`: commit that with the server change, and the web copy (`web/shared/**` and its `.hash`) with the web
change. `.hash` conflicts on merge are resolved by re-running the sync, never by hand.

Since this plan's first base, server `shared/` moved by 3 commits (4cfcceb, 62ef8af, efdf702) and web `shared/` by 3
(d36f6bb, fb35909, 7a354a0). So: each server phase branch is cut from (or rebased onto) current server main before its
first task, and each web phase branch is cut from current web main after the server merge and `sync:shared`. A `.hash`
conflict on these branches is certain, not occasional; the re-sync resolves it.

API, additive (route comment in `opportunities/route.ts` updated to list them):
- `GET opportunities?…&sort=fit`: the "Best first" order below. Cursor `{ o: "fit", t, s, at, id }`.
- `GET opportunities?…&signal=product_fit`: ideas featuring at least one of this brand's non-archived products.
- `GET opportunities?status=history&kind=expired`: what the card reads as "Window passed": `expiredWhere(now)`
  (`status = EXPIRED`, or an open status (`IDEA_EXPIRABLE`) with `validUntil <= now`), minus held ideas (Q25). With
  another status: 400.
- `POST opportunities/bulk-filter` (`content.create`; limits in Phase 5, Q21):
  `{ filter: { status, sort?, platforms?, unassigned?, q?, product?, format?, fresh?, timing?, signal?, kind? }, action, reason?, until?, preview: true }`
  → `{ count, max, digest }` (no write); the same without `preview` plus `expectCount` and `digest` → `IdeaBulkResult`,
  or 409 `{ detail: "The group changed", count, digest }`, or 422 with its own problem type
  (`…/errors/bulk-too-many`) `{ detail: "More than <max>: narrow the filter", count }`. `filter` is a strict object
  (Phase 5).
- PATCH and bulk answers: `changed[]` entries gain `snoozedUntil`, `dismissReason` and `validUntil` (the values before).
  Additive; today's web ignores them.

## Phase 0: IntersectionObserver stub (one small commit, before Phase 1)

- Nothing to install. `jsdom`, `@testing-library/react` and `@testing-library/dom` are already on web main (7f8cccb)
  and in `node_modules`. Do not run `npm i -D`: it would rewrite the lockfile and conflict with main.
- DOM tests follow `tests/use-load-effect.test.ts`: `// @vitest-environment jsdom` at the top of a `.ts` file, React
  through `createElement`. `vitest.config.ts` stays as it is (`include: ["tests/**/*.test.ts"]`, environment `node`).
- New `tests/stubs/intersection-observer.ts`: a stub class the tests drive by hand (`trigger(entries)`), installed with
  `vi.stubGlobal` in the files that need it. jsdom has no layout: scroll positions are set on the element and the
  `scroll` event dispatched by hand.
- Logic stays in pure helpers (node tests, like `idea-actions.ts`); the jsdom tests cover only wiring (observer, focus,
  Escape).
- Branch `scout-ux-1-scroll` (Q27): Phase 0 is its first commit.

## Phase 1: load on scroll, Jump to top, the count bar (web only)

Files: `web/components/agents/drawer/idea-list.tsx`, new `web/components/workspace/use-load-on-scroll.ts`, new
`web/components/agents/drawer/jump-to-top.tsx`, `web/components/workspace/use-ideas-pages.ts` (two additive return
fields), `web/lib/ideas-filter.ts` (pure helpers).

- `use-ideas-pages.ts`, additive return fields (the Ideas panel ignores them):
  - `loaded`: the rows loaded, hidden ones included (`items.length + hiddenCount` today has no single field);
  - `settling`: true while the loaded tail is stale or its refetch is in flight (`!!tail?.stale ||
    refetching.current !== null`, or the hook's equivalent).
- `lib/ideas-filter.ts`:
  - `AUTO_LOAD_MAX = 200` (Q13). Below it, scrolling loads; at or above it, only the button does.
  - `autoLoadOn({ hasMore, more, updating, settling, loaded, failed }): boolean`: true only when `hasMore`,
    `more === "idle"` (never after `"failed"`: the button and its error take over until a click succeeds), not
    `updating` (a new filter's page 1 is on its way), not `settling` (an action's tail refetch is running: a
    `loadMore()` now would refetch the whole tail again and cancel the running chain), not `failed` (page 1's own read
    failed), and `loaded < AUTO_LOAD_MAX`.
  - `countText(shown, total, hasMore): string | null`: `"Showing 40 of 151"` while more remain, `null` once all are
    loaded.
  - `jumpLabel(shown, total)`: `"40 of 151"`.
- `use-load-on-scroll.ts`: `useLoadOnScroll(on: boolean, load: () => unknown)`, returning the sentinel's callback ref
  (as built: it follows a sentinel that mounts again).
  - Root: `sentinel.current.closest("[data-peek-body]")` (the drawer's scroller), `rootMargin: "0px 0px 600px 0px"`
    (about a page ahead).
  - The observer fires on crossing only. After each load the sentinel may still be in view (short pages, a tall
    screen), so the effect re-checks on every change of `loaded` and `more`. It reads `sentinel.getBoundingClientRect()`
    against the root's, and calls `load()` again while the sentinel stays within the margin and `on` holds.
  - A sentinel with no layout box (`offsetParent === null` or a zero-size rect) counts as not in view.
  - No observer (old browser, SSR): nothing happens; the button remains.
- `idea-list.tsx`:
  - A sentinel `<div aria-hidden data-ideas-sentinel />` after the `<ul>`, before the Load more row.
    `useLoadOnScroll(ref, autoLoadOn(...) && !reviewing, ideas.loadMore)`. Off while review mode (Phase 4) is open:
    the list is `hidden` then and the sentinel's rect is all zeros.
  - The button stays, always visible while `hasMore`. Its label: `Load more` (unchanged) with a `sr-only` " ideas,
    showing 40 of 151". At `AUTO_LOAD_MAX`, a line beside it: "Scroll loading stops at 200 ideas: load more by hand,
    or narrow the filters."
  - Count bar: only the `Showing … of …` span uses `countText` and hides when it returns null. The row's other
    contents (Select visible, Clear filters, keys hint) and the `role="status"` announcement stay. The announcement
    (`ideasAnnouncement`) already says "151 ideas match. Showing 40." after each load. Focus never moves on an auto load.
- Bar height `--ideas-bar-h` (as built: one shared `useBarHeightVar(name, bar, shown, target?)` in
  `components/shell/use-bar-height-var.ts`, used by `UnsavedHost` for `--unsaved-bar-h` too, instead of a copy): a `ResizeObserver` on the drawer's sticky bulk bar measures `offsetHeight` on every resize (the
  bar's height changes with the reason field and the Plan button, so not once), and sets `0px` while the bar is hidden
  and on unmount. The variable is set on the drawer's element, not `:root`. The two variables don't stack inside the
  drawer: the peek already ends above `--unsaved-bar-h` (`peek.tsx:99`), so inside it only `--ideas-bar-h` applies.
- Jump to top, in its own file `jump-to-top.tsx` (keeps `idea-list.tsx`, already 540 lines, from growing): a button
  `Top · 40 of 151` (ArrowUp icon). It shows when the scroller's `scrollTop` passes 1.5 times its `clientHeight`,
  measured by a rAF-throttled passive scroll listener on `[data-peek-body]` (section-strip pattern). Placement:
  - `sticky` inside the list column, bottom-right, `bottom: var(--ideas-bar-h, 0px)` plus its gap, so it never sits on
    the bulk bar at 390 px.
  - `pointer-coarse:size-11` and min 44 px tall.
  - On click: `scrollTo({ top: 0, behavior: reduce ? "auto" : "smooth" })`, then focus the FIRST card, which becomes
    the list's tab stop, with `preventScroll: true` (owner, 2026-12-08: the card focused before, often far down, would
    pull the next key press back there; don't change this back to `tabStop`). With no cards, focus goes to the search
    field.
  - It is a real button in the tab order after the list; hidden (not rendered) below the threshold.
- Failure modes:
  - Failed auto load: `more === "failed"` stops scroll loading; the button and its alert show; a click retries.
  - A filter change mid-load: `useIdeasPages` cancels the old chain (`chain.current++`), and `updating` keeps the
    observer off until page 1 answers.
  - The poll or an action moving page 1 under the tail: `tailAction` refetches; the observer is off while
    `more === "loading"` and while `settling`.
  - A Scout run: `setTail(null)` resets to page 1. The sentinel is then near the top, so the re-check loads again. This
    is expected; the scroll position falls back to wherever the shorter list ends.
  - Empty tab or no match: no sentinel, no button, no count (the existing empty states).
- Ceiling (named in a comment by `AUTO_LOAD_MAX`):
  - Every action burst and every poll that moves page 1 refetches the whole loaded tail: `tailLimits`, 100 per
    request. 200 loaded means at most 2 requests per burst.
  - The DOM holds every loaded card (`IdeaCard` is memoised). The 2026-12-04 Phase 4 rule (virtualise past 200
    rendered cards) is the upgrade. It needs a virtualiser dependency (`@tanstack/react-virtual` is not installed;
    adding it needs the owner's OK) and moving the roving focus onto the virtual rows.
- Tests:
  - Node: `autoLoadOn` (each blocker: no more, loading, failed, updating, settling, at the cap); `countText` (hidden when
    all loaded, total 0); `jumpLabel`.
  - jsdom: the hook calls `load` on intersect, not while off, and again after a load while the sentinel stays in view;
    a zero-size sentinel doesn't load; the observer root is the `[data-peek-body]` ancestor; the bar-height variable is
    set on the drawer element and goes to `0px` when the bar hides.
  - SSR markup: the Load more button is still rendered while `hasMore`; the count hides when everything is loaded.
- Last task: `DESIGN_SYSTEM.md` gets the load-on-scroll rule (cap 200, the button stays, focus never moves, off while
  the list settles), the Jump to top button, and the `--ideas-bar-h` variable next to `--unsaved-bar-h`; HANDOVER entry.

## Phase 2: compact view and logo chips (web only)

Files: `idea-card.tsx`, `idea-list.tsx`, `components/filters/platform-filter.tsx`, `lib/platform-filter.ts`, new
pure helpers in `components/agents/drawer/drawer-lists.ts`. Branch `scout-ux-2-compact`, cut from web main after
Phase 1 merges (Phases 1 and 2 both rework `idea-list.tsx`'s toolbar and count row, so they are built in series, Q27).

- View toggle:
  - A two-option `SegmentedRadios size="sm"` "Cards / Lines" in the toolbar row (radio semantics for a mode; already
    imported in `idea-list.tsx`). Not the calendar's `viewSwitch` and not `PillTabs` (Q26).
  - State: `useState<"cards" | "lines">("cards")`, read from localStorage `scout-ideas.view.v1` after mount, written
    on change, try/catch around both (blocked storage: cards), copied from `cal.view.v1` with a comment naming it. Per
    browser, all brands (Q16).
  - `parseIdeasView(raw): "cards" | "lines"` in `drawer-lists.ts` (unknown → cards).
- `IdeaCard` gains `compact?: boolean`. The memo compare already compares every non-`o` prop, so `compact` re-renders
  correctly (a boolean, stable). With `compact` and not expanded, it renders one line inside the same `<li data-idea-id
  data-idea-actions tabIndex>`, so the list's keys (Up/Down, S, D, Z, X) work unchanged:
  - checkbox (when pickable);
  - the idea's network marks (`compactMarks(channels)` in `drawer-lists.ts`: unique by `channelIcon`, so Instagram's
    four formats give one mark, max 4 then "+n"; `aria-label` on the group lists the channels in words via
    `CHANNEL_LABEL`);
  - the title, one line, truncated;
  - the date (Q8): the found age `foundAgo(evidenceAt)` as the card shows it ("found 3 d ago"); the window end
    ("until 14 Dec") when the idea has one; the snooze date on the Snoozed tab. One pure helper `compactDate(o, tab,
    now)` in `drawer-lists.ts`;
  - Shortlist and Dismiss as icon buttons with `aria-label="Shortlist <title>"`, 32 px, `pointer-coarse:size-11`,
    only when `ideaView` offers them (other actions stay reachable by expanding, or by Z on the row).
  - No `Thumb`: non-Shopify product images load at full size, so the compact line renders no product picture.
  - The rest of the line is the expand button (`data-idea-expand`, `aria-expanded`; as built, no `aria-controls`: a closed line has nothing to point at, and the full card's Details sets it once open): a click or Enter
    turns this row into the full card (the existing body, `open` already true). "Less" in the full card goes back to
    the line. Expanded state stays local to the card, as today's Details.
  - Planned and held rows show their status words in place of the buttons ("Planned", "Waiting in a workflow").
  - Narrow drawer: title truncates, marks max 2 then "+n", date in a second muted line under the title, with a
    container step on the drawer body's `@container` (as built `@max-md:`, under 28rem: the narrowest drawer is 400 px, so `@max-sm:` never fired), not the window's `max-sm:`.
    Check at 390 px and at a narrow drawer in a 1440 px window: 08d396b moved logos off the card's first line because
    the date wrapped.
- Logo chips (one filter, two controls):
  - New `PlatformQuickChips({ options, selected, onChange })` in `platform-filter.tsx`, rendered right after
    `PlatformFilter` with the same `platformOptions(facets, filter.platforms)`.
  - One toggle button per option (`aria-pressed`, `aria-label="Instagram, 34 ideas"`, the option's `icon`, the count
    as small text beside the logo, Q9). `onChange(toggleValue(selected, value))`, the same setter the menu calls.
  - Unassigned: a text chip, only when some ideas have no platform (Q9). 32 px chips, `pointer-coarse:size-11`.
  - On a narrow drawer the chip row scrolls sideways inside `overflow-x-auto` (like the tabs row), never wrapping the
    toolbar into a third line.
  - With quick chips showing the selection (pressed state), the existing "Active filters" `PlatformChips` row is
    redundant for platforms. So (Q10): hide `PlatformChips` in the drawer when quick chips render; the menu,
    the chips and "Clear filters" remain. The Ideas panel keeps `PlatformChips` as is.
- Failure modes: a platform with no ideas in this status set isn't offered (as the menu); a saved selection the counts
  lost stays at 0 so it can be turned off (`platformOptions` already does this). Storage blocked: cards, every time.
- Tests:
  - Node: `parseIdeasView`; `compactMarks` (Instagram formats once, order, the +n cut, unknown channel → FileText);
    `compactDate` (found age, window end, snooze date on Snoozed);
    `sameCard` with `compact` added.
  - SSR markup: a compact card renders one line with marks, title, date and two labelled buttons, no thumbnail, and
    still carries `data-idea-id`/`data-idea-actions`; quick chips render `aria-pressed` per the selection.
  - jsdom: a chip click calls `onChange` with `toggleValue`'s result; the view toggle writes `scout-ideas.view.v1` and
    a reload reads it.
- Last task: `DESIGN_SYSTEM.md` component rows for `PlatformQuickChips` and `IdeaCard`'s `compact` prop (one line, no
  thumbnail, container step); HANDOVER entry, which also notes the six inline localStorage view-memory copies as a
  later shared-hook candidate.

## Phase 3: "Best first" sort and the two new filters (server, then web)

Server files: `server/content/opportunity-list.ts`, `shared/ideas.ts`, the GET route comment, tests. Branch
`scout-ux-3-fit` in server, cut from current server main; the web branch of the same name is cut from web main after
the server merge and `sync:shared`.

- Product fit, one predicate everywhere. The chip already means "at least one of the idea's `productIds` is this
  brand's product and not archived" (`toRows`). SQL can't read that from the row alone, and a stored column would never
  be maintained by EC2's older Scout. So, per request:
  - `liveFitIds(scope, status, at)`: one tagged-template `prisma.$queryRaw` (never `$queryRawUnsafe`, like
    `ideaFacets` and the locked select), the brand's non-archived products that the tab's ideas name:
    ``SELECT DISTINCT p.id FROM "Product" p JOIN (SELECT DISTINCT unnest(o."productIds") AS id FROM "Opportunity" o
    WHERE o."workspaceId" = ${s.workspaceId} AND o."brandId" = ${s.brandId} AND <FILTERS[status].sql(at)>) r ON r.id =
    p.id WHERE p."workspaceId" = ${s.workspaceId} AND p."brandId" = ${s.brandId} AND p."archivedAt" IS NULL``.
    The status predicate (the same `FILTERS[status].sql(at)` the facets use) keeps it to the tab's rows instead of every
    idea the brand ever had, read from the same `[workspaceId, brandId, status, …]` index.
  - Fit = `{ productIds: { hasSome: liveIds } }` (an empty list matches nothing: Postgres `&&` with `'{}'` is false),
    not fit = `{ NOT: fit }`. Used by `signal=product_fit`, by the `fit` sort's tiers and by bulk on a filter.
  - Product fit is now read in three places: `ideaSignals` (shared), `toRows`' `archivedAt: null` product filter and
    `liveFitIds`. A comment at each names the other two and the DB test that keeps them equal.
  - Ceiling, as a comment: the array parameter grows with the distinct products a tab's ideas name (hundreds today).
    Past ~10,000, switch to a raw `EXISTS` subquery page query.
- One paging loop for every sort. Every entry in `SORTS` gets `tiers` (`best`, `recent`, `overlooked`: one tier,
  `[{}]`) and `key(o, t)`; `listIdeas` and `toCursor` have one path, and the existing DB tests for best, recent and
  overlooked check the loop too. The cursor's `t` is optional and defaults to 0, so old cursors parse as tier 0.
- `sort=fit` ("Best first"): Prisma can order by the decision enum (declared RECOMMEND, HOLD, REJECT in
  `20261021120000_content_pipeline`, and Postgres orders enums by declaration) but not by "has a live product". So
  the sort is a list of tiers, each an extra where, read in order, each ordered by `best`'s keys (score desc,
  createdAt desc, id desc):
  - Advice first (Q1 default): `[RECOMMEND∧fit, RECOMMEND∧¬fit, HOLD∧fit, HOLD∧¬fit, REJECT∧fit, REJECT∧¬fit]`.
  - Fit first (Q1 alternative): two tiers `[fit, ¬fit]`, each ordered decision asc, then `best`'s keys. One constant,
    swapped by the owner's answer.
  - `SORTS.fit = { tiers, order: best.order, after: best.after, key: (o, t) => ({ o: "fit", t, s, at, id }) }`.
  - The loop:
    1. Start at the cursor's tier `t` (0 without a cursor), with `sort.after(cursor)` in that tier only. `t` indexes
       `tiers[t]` only after zod has checked it; no `tiers[t] ?? {}` fallback (it would turn an unknown tier into "no
       extra where").
    2. `findMany({ where: AND[where, tier[t], after], orderBy, take: need })`, where `need` = `limit + 1` minus the
       rows already read; move to the next tier (no `after`) until `limit + 1` rows are read or the tiers run out. The
       lookahead row may come from a later tier, so a tier that ends exactly on the page edge still knows whether more
       follow.
    3. The page is the first `limit` rows. `nextCursor` is the `limit`-th row's key with the tier it came from, and
       only when a `limit + 1`-th row was read. If that row was the last of its tier, the next request reads its
       tier after the cursor, gets nothing, and moves on.
    4. `total` is one `count({ where })` as today.
  - Cost: these tier reads are sequential round trips. A `fit` page can take `heldWorkflowIds` + `liveFitIds` + up to
    6 tier queries before `toRows` (2 tiers under "fit first"). `liveFitIds` runs in the same `Promise.all` as
    `heldWorkflowIds` and the `product` lookup (today's code already runs those two together), inside the shared
    resolver (Phase 5's `resolveIdeasWhere` is introduced here, see below). If the measurement below shows the tier
    chain hurts, the remaining tiers are read together with a cap on parallel reads (they use pool connections). No
    raw-SQL page query: it would need SQL copies of `narrowWhere` and `channelsWhere`.
  - `Cursor` zod: `o` gains `"fit"`, `t: z.number().int().min(0).max(5).optional()`, and the refine becomes
    "`s` present iff `o` is best or fit; `t` only with `o` fit". A cursor from another sort is a 400, as now.
  - `best` itself is NOT redefined: the Ideas panel, `PLAN_IDEAS_PATHS`, the legacy list and every old cursor (`o`
    defaults to best) depend on it.
- `resolveIdeasWhere(s, q, now)`: the one async resolver, exported from `opportunity-list.ts`, built on `ideasWhere`
  (not beside it). It runs the lookups (`heldWorkflowIds`, the brand-scoped `product` lookup for `productOk`,
  `liveFitIds` when `signal` or `sort=fit` asks) in one `Promise.all` and returns `{ where, at, tiers }` (status set +
  platforms + `narrowWhere` + the sort's own `where`). `listIdeas` uses it, so its behaviour doesn't change; Phase 5's
  preview and write use it too. `ideasWhere`'s docblock names the new caller.
- `signal=product_fit`: `Narrow.signal = z.enum(IDEA_SIGNAL_FILTERS).optional()`, `NARROW_HELP.signal`; in
  `narrowWhere` push the fit where.
- `kind=expired`: `Narrow.kind = z.enum(IDEA_HISTORY_KINDS).optional()`; `parseIdeasQuery` refuses it unless
  `status=history` (`"kind: only with status=history"`).
  - One `expiredWhere(now)` (plus `expiredSql(now)` beside it, for `FILTERS.history.sql`) replaces the History
    filter's inline second branch; `FILTERS.history` and `kind=expired` both use it. A comment links it to `ideaView`'s
    `expired` in `idea-actions.ts`.
  - `kind=expired` = `{ OR: [{ status: "EXPIRED" }, expiredWhere(now)] }` AND `notHeld`: `ideaView` returns `held`
    before `expired`, so a held NEW idea past its window shows "Waiting in a workflow", not "Window passed" (Q25, still open: written at the recommendation).
- Read limit (Q24): the paged GET `opportunities` gets a per-person limit, `hitRateLimit(limitKey("ideas-read",
  userId), 300, 60_000)` (120 in the first build; raised after the Phase 3 review counted fast keyboard triage at 80
  to 160 paged reads a minute), answered 429 like the other idea routes. Today it has none (not in the route, not in
  `middleware.ts`). A 429 on page 1
  shows `LoadFailed` with the server's detail, and the next poll retries.
- `PAGED_PARAMS` gets `signal` and `kind` through `NARROW_HELP`'s keys (automatic).
- Facets: unchanged (their URL carries no sort, so `fit` adds nothing there). No counts for product fit or expired in
  the menu; the bulk preview (Phase 5) gives the count when it matters, and there are no one-click presets with counts (Q12: later, if used often).
- Measure, then decide on indexes (none added up front):
  - The route end to end (handler time, not only `EXPLAIN ANALYZE`) on 5,000 ideas a brand (DB test helper seeds
    them), on To review and History (multi-status tabs: each tier is a bitmap scan plus a top-N sort) as well as
    Shortlisted, for a first page, a middle page, a page crossing a tier boundary and the last page with empty trailing
    tiers.
  - Record each case's query count and time in the route comment as "N sequential queries × Neon round-trip time"
    (Docker's near-zero latency hides the chain).
  - Add an index only if a page passes 20 ms (2026-12-04 Phase 4 rule). The cheapest candidate is
    `[workspaceId, brandId, decision, score]` (additive; each tier walks in score order whatever the status).
- Web (after the server merge and `sync:shared`; deploy only after EC2 has the server change, Q18):
  - `idea-list.tsx` Sort select: "Best first" → `fit` and becomes the drawer's default (Q2). The current `best` stays
    as "Scout's ranking" in the menu (no number shown: the score stays an internal key, 2026-12-04 decision).
    `DEFAULT_DRAWER_FILTER.sort = "fit"`.
    `ideasPageUrl` already puts any non-`best` sort in the URL.
  - Fallback (Q18): a 400 on page 1 whose detail starts `sort:` or `cursor:` rewrites the stored drawer filter once to
    `sort: "best"` and reloads; a second 400 shows `LoadFailed` as today (no loop).
  - `cleanIdeasFilter` keeps `signal` and `kind` (only known values; `kind` only with `status: "history"`); a saved
    filter from before falls back cleanly.
  - `NarrowMenu`: a checkbox "Strong product fit only" (`signal`) and, on the History tab, a radio group "Show: All /
    Window passed" (`kind`). `narrowCount` counts both.
  - Tab switch away from History drops `kind` (as `overlooked` is dropped off To review).
- Failure modes: Scout rewriting a NEW idea's score or a product being archived mid-paging moves an idea between
  tiers or pages; the list de-duplicates (`mergeIdeaPages`) and a Scout run restarts the pages, as today. An idea moved
  to an earlier, already-passed tier is skipped until the next restart (acceptable for a UI list). An archived product
  drops an idea out of the fit tier and out of `signal=product_fit` on the next read, consistent with its chip.
- Tests:
  - Server unit: `parseIdeasQuery` (`sort=fit`, cursor with `t`, `t: 6` → 400, `t` with `o: "best"` → 400, fit cursor
    with `sort=best` → 400, an old cursor without `t` → tier 0, `kind` without history → 400, bad `signal` → 400).
  - Server DB, Docker `sma-testdb:55432` only (fresh `sma_test_scoutux`, dropped after): `fit` paging over 150 ideas
    across all six tiers with no duplicates or gaps and the advice/fit order held; the existing best/recent/overlooked
    paging tests pass on the one loop; `signal=product_fit` equals the rows whose `signals` include `product_fit`
    (archived product, another brand's product id, no products); `kind=expired` equals the rows the card reads as
    expired (EXPIRED, and SHORTLISTED with a passed `validUntil`) and excludes a held NEW idea past its window; History
    without `kind` unchanged after the `expiredWhere` extraction; never another brand's rows.
  - Web node: `cleanIdeasFilter` (fit kept, kind dropped off History, unknown signal dropped); `ideasPageUrl` with the
    new params; `narrowCount`; the `sort:`/`cursor:` 400 fallback fires once.
- Last task: `DESIGN_SYSTEM.md` notes the drawer's Sort and Narrow additions if it lists them; HANDOVER entry with the
  deploy order (EC2 server before web) and the measured numbers.

## Phase 4: review mode (web only; uses Phase 3's sort if merged, works without it)

Files: new `web/components/agents/drawer/idea-review.tsx`, `idea-list.tsx`, `idea-actions.ts` (pure helpers),
`idea-card.tsx` (props only), `web/components/workspace/use-ideas-pages.ts` (one additive return field:
`nextCursor`, the last loaded page's, which the hook computes today but doesn't return; the Ideas panel ignores it).
Branch `scout-ux-4-review`.

- Entry: a "Review ideas (151)" button in the toolbar, shown on a tab with ideas when the person has `content.create`.
  It opens the current tab, filters and sort, starting at the focused card, else the first (Q5).
- Layout: inside the drawer body, in place of the list. The list stays mounted but `hidden` (the `hidden` attribute),
  so `useIdeasPages`, its loaded pages and the scroll offset survive. The sticky bottom bar stays mounted:
  `PlanWithAgents` must not unmount (its open workflow dialog would close). The hidden list keeps its 20 s poll
  (intended: state survives).
- The queue:
  - On entry, review snapshots the loaded `items` (ids and rows) from the current position, records `startOffset` (the
    entry card's index in the list), and its own `cursor` = the list's last `nextCursor`. It does not reuse
    `useIdeasPages.loadMore()`: every page loaded there would make each later action refetch the whole tail
    (`tailAction`).
  - Keyset cursors survive removals, so review fetches further pages itself: `request(ideasPageUrl(base, filter,
    cursor))`. It prefetches when 3 ideas remain, appending only ids it doesn't hold.
  - Rows are refreshed from the list's `items` when they are there (a later poll), kept from the snapshot otherwise.
    A Scout run's `setTail(null)` can't pull the shown idea away.
  - Pure helpers in `idea-actions.ts`: `reviewQueue` (append dedupe), `reviewNext(queue, index, decided)`,
    `reviewProgress(...)`.
- The idea: the shared `IdeaCard` with additive props `mode="review"` (renders a `<div>` root instead of `<li>`, open
  details by default, title as an `<h3 tabIndex={-1}>` focus target) and `onAction` routed to review's handler (a
  `useCallback`, so `sameCard` still skips list re-renders). Translate and More work as in the list.
- `act` in `idea-list.tsx`, additive (the list keeps calling `act(id, body)` and ignoring the result):
  - `act(id, body, opts?: { row?: IdeaRow; expect?: IdeaStatus; quiet?: boolean })`.
    - `row`: today `act` returns early when the id isn't in `itemsNow.current`, which would make the ideas review
      fetched itself undecidable. With a row given, it uses that row (for `hide`, the Undo snapshot and `before`).
    - `expect`: sent with the PATCH.
    - `quiet`: `hide([id])` and the Undo snapshot as usual, but no `void refresh()` and no list error line. Without it,
      every review decision would run a full burst (page 1 with its count, the facets, the stale tail, and the legacy
      and Plan lists): about 6 to 8 requests and 30 to 50 SQL statements per idea on the shared Neon DB, for a list
      that is hidden.
  - It returns a result: `{ ok: true; changed } | { ok: false; status: number; detail: string }`. Today it catches
    every error into the list's `error` state and returns nothing, so review couldn't tell success, a 409 and another
    failure apart.
- Actions in review:
  - Shortlist, Dismiss, Snooze (menu: Tomorrow / Next week / Pick a date) call `act(id, body, { row, expect:
    row.status, quiet: true })`.
  - Refresh (Q4, Q20): one `refresh()` when review closes (Escape, "Back to the list", end screen), never per
    decision. A review Undo keeps `runUndo`'s existing single refresh at its end (idea-list.tsx:217) and adds none of
    its own. The list's 20 s poll keeps page 1 current meanwhile; other panels (the Overview's shortlisted count, the workflow
    strip, Plan's lists) lag by up to one poll during review.
  - Review owns its own status and error line (the list's is hidden). It reads the result:
    - success: the idea counts as decided, review moves to the next idea, focus goes to its `<h3>` (the clicked button
      is gone), and the live region announces it;
    - 409 with the `expect` mismatch detail ("changed since you saw it", `idea-actions.ts`' 409 detail constant):
      "Someone changed this idea meanwhile", move on, not counted as decided;
    - 409 with the refusal detail (planned, waiting in a workflow, or past its window: a window passing mid-review, or
      Scout holding the idea): "This idea can't take that now: <reason>", move on, not counted;
    - any other failure: the error shows in review's line, the idea stays current, nothing counts.
  - Planned and held ideas met in the queue show their status and "Next".
  - Dismiss reason: none in review (one key, one decision); the reason stays in the list's Dismiss and bulk (Q7).
- Undo the last decision:
  - An "Undo" button in review's header, enabled after a decision, and the key Ctrl/Cmd+Z (Q6; see Keys for where it
    is handled and where it is left to the browser). It runs the existing
    `undo(did, changed, before)` (`undoSteps` + `runUndo`) for the last decision only, then puts that idea back as the
    current one and focuses it (`runUndo` refreshes once, as today).
  - Only one level (the last); earlier decisions keep their own toasts' Undo for the toast's life.
  - Undo of a decision someone else changed afterwards: `runUndo` reports it (existing `undoMissText`) and review
    stays on the current idea.
- Keys, on review's container only (never `document`): `reviewKey(e, onTarget)` in `idea-actions.ts`, the same guards
  as `listKey` (fields, buttons, menus, IME, modifiers; Ctrl/Cmd+Z is the one modifier key it accepts), active when
  focus is on the container or the title. Map:
  - Right: next, without deciding (skip);
  - Left: previous;
  - S: shortlist;
  - D: dismiss;
  - Z: open the Snooze menu (`keyDecision`, as the list);
  - Ctrl+Z, or Cmd+Z on a Mac (`ctrlKey` or `metaKey`, without Shift or Alt: Shift is the browser's redo): undo the
    last review decision (Q6). Rules, so it never clashes with the browser's own undo:
    - handled only while focus is on review's container or the idea's title (`onTarget`), i.e. review mode has focus;
    - never when the event's target is a text field (`input`, `textarea`, `select`, `[contenteditable]`, e.g. the
      Snooze menu's date field or a Translate field), when a menu or dialog is open, or while composing (IME): the
      event is left alone, not `preventDefault`ed, so the field's own undo works;
    - `preventDefault()` only when review actually runs an Undo (there is a last decision to undo); with nothing to
      undo, the event is left alone;
    - the list (outside review) gets no Ctrl/Cmd+Z;
  - Escape: leave review. It calls `preventDefault()` so the peek doesn't close; an open Snooze menu takes Escape
    first, as now.
  - The hint line: "Keys: ← → move · S shortlist · Z snooze · D dismiss · Ctrl+Z undo · Esc back to list" ("⌘Z" in
    place of "Ctrl+Z" on a Mac).
- Progress (Q3):
  - "40 of 151" above the card: the place in the tab, `position = startOffset + index + 1`; the denominator is the
    tab's `total` at entry, fixed. Starting at the 40th card shows "40 of 151", not "1 of 151".
  - A second muted line "8 decided · 3 skipped".
  - If the server's total grows during review (a Scout run), a note says "4 new ideas arrived: they're at the end of
    the list". New ideas are not inserted into the queue.
  - Live region: `role="status"` (polite) announces "Idea 40 of 151: <title>" on each move and "Shortlisted" or
    "Dismissed" on a decision.
- End: an `EmptyState` (`headingId` for focus, `action` "Back to the list", focused) that counts what was walked:
  "You've been through 112 of 151: 90 decided, 22 skipped." ("all 151" only when the walk started at the top and
  reached the end), and, when skipped > 0, "Review the skipped ones". Empty tab: the Review button isn't shown.
- Leaving (Escape, "Back to the list", end screen):
  - The list's `hidden` comes off, the scroll offset of `[data-peek-body]` saved on entry is restored, and one
    `refresh()` runs.
  - Focus goes to the card of the idea review was on, if it is still in the list. Else to the next card after it in
    the list's order, else the Review button. The card is `scrollIntoView({ block: "nearest" })` (`auto` under reduced
    motion). "Same spot" is the last idea reviewed (Q4).
  - Decided ideas are already hidden from the list by `act`'s `hide`.
- Narrow drawer (390 px, and a narrow drawer at 1440): the card scrolls inside the drawer and the decision buttons sit
  in a sticky bottom row, each `min-h-11`, full-width thirds. The list's bottom bar is not hidden by review: `wantBar`
  raises it when 1 to 5 free shortlisted ideas make Plan possible, and `barShown` keeps it once shown, so shortlisting
  in review will bring it up. The bar stays mounted (`PlanWithAgents`), and review's action row sits directly above it
  (`bottom: var(--ideas-bar-h, 0px)`, from Phase 1). At 390 the bar plus the action row take about 120 px; the browser
  check confirms the card keeps at least half the drawer's height. If it doesn't, the bar collapses to its Plan button
  alone while review is open (a `compact` prop on the bar's wrapper, not an unmount).
- Reduced motion: the move to the next idea is instant (no slide) under `motion-reduce`; otherwise a 150 ms opacity
  fade, never a transform on the whole drawer.
- Failure modes:
  - A failed PATCH (not 409): the error shows in review's line, the idea stays current, nothing counts.
  - Next page fetch fails: "Couldn't load more ideas. Try again" with Retry; the reviewed ones stand.
  - Filters can't change during review (the toolbar is hidden).
  - The poll and another person's decisions: the `expect` 409 above.
  - A sweep moving the idea (a snooze waking or a window passing) is another status change: the same 409; a window
    passing on an idea still in its status is the refusal 409.
- Ceiling: the queue holds every row reviewed (ids and rows in memory, a few hundred KB at thousands); the DOM holds one
  card. Page fetches are 20 at a time; at 5,000 ideas that is 250 requests over a whole session, one per 20 decisions.
  With `quiet`, decisions add only their PATCH.
- Tests:
  - Node: `reviewKey` (each key, ignored in a field, with a modifier, while composing; Z → snooze menu; Ctrl+Z and
    Cmd+Z → undo; Ctrl+Shift+Z, Ctrl+Alt+Z and plain U → nothing; Ctrl+Z with the target an `input`, `textarea` or
    `[contenteditable]` → nothing and not prevented);
    `reviewQueue` dedupe and append; `reviewNext` after decide, skip and undo; `reviewProgress` text with a
    `startOffset`, the end text for a mid-list start, and the "new ideas arrived" note.
  - jsdom: Escape leaves review and the peek's `onClose` is not called; focus lands on the next idea's heading after a
    decision; on leaving, focus is on the reviewed idea's card and the scroll offset is restored; the two 409 details
    give the two messages and move on; another failure keeps the idea; N decisions make 0 `refresh` calls and leaving
    makes 1; `sameCard` with `mode` and `onAction`; Ctrl+Z on the title undoes the last decision and is prevented,
    Ctrl+Z in the Snooze date field is not prevented and undoes nothing, Ctrl+Z with nothing to undo is not
    prevented.
  - Playwright on the guarded e2e stack (Q28): a full review by keys only (Ctrl+Z included), then Escape back to the
    same card. Review mode is the only phase with Playwright specs; the other phases' browser checks stay manual.
- Last task: `DESIGN_SYSTEM.md` gets review mode (layout, key map, focus rules, `act`'s `quiet` option); HANDOVER
  entry.

## Phase 5: bulk on a filter (server, then web)

Server files: `server/content/idea-lifecycle.ts`, `server/content/opportunity-list.ts`, new route
`app/api/v1/workspaces/[workspaceId]/brands/[brandId]/opportunities/bulk-filter/route.ts`, `shared/ideas.ts`, the
`ideas-bulk` route (shared row budget, Q21). Web: new `web/components/agents/drawer/ideas-filter-bulk.tsx` (the menu,
the confirm and its 409 re-preview state), `idea-list.tsx`, `idea-actions.ts`. Branch `scout-ux-5-bulk-filter`, server
then web.

- One where for the list and the write: `resolveIdeasWhere(s, q, now)` from Phase 3, nothing new. Its lookups
  (`holding`, `liveIds`, `productOk`) and the snooze end are all read before `$transaction`, on the global client, and
  passed in: a read on the global client inside the transaction "would take a second connection while this one holds
  the rows locked" (`applyIdeaAction`'s own comment), and two concurrent requests could stall a small Neon pool. The
  preview needs no transaction at all.
- The action's own predicate, ANDed onto that where for both the count and the write, never the list's `total`:
  - status in `IDEA_ACTION_FROM[action]` and not already in the target (a snooze excepted, as now);
  - for a revive (shortlist, restore, snooze), `liveIdea(now)`;
  - no hold for a NEW or SHORTLISTED idea (`notHeld`).
  
  Example: "Dismiss all expired" on History counts the expired ones, not the dismissed ones already there.
- `applyIdeaAction` refactor, behaviour-preserving for its two callers (the PATCH and bulk routes):
  - Its transaction body becomes `applyIdeaActionTx(tx, scope, ids, act, opts: { now, holding, snoozedUntil,
    expectStatus? })` (an options object, not seven positional parameters).
  - The locked select gains `ORDER BY id`, matching the sweep's `ORDER BY o.id`. Two people pressing the same group
    button lock in the same order instead of deadlocking; the existing callers benefit too. During the rollout, old EC2
    code still locks bulk ids in no set order on the same Neon rows, so a rare deadlock between the two stacks is
    possible: Postgres aborts one; map 40P01 (and serialization failures) to the 409 "changed meanwhile" rather than a
    500 (named in a comment).
  - It also reads `"snoozedUntil", "dismissReason", "validUntil"`, so `changed[]` carries them (the contract's additive
    fields).
  - `applyIdeaAction` keeps its signature and `IDEA_BULK_MAX` check.
- `applyIdeaActionToFilter(scope, query, act, { preview, expectCount, digest }, now)`:
  1. `resolveIdeasWhere`, the snooze end and `holding` resolved before the transaction.
  2. Preview: `findMany({ where: AND[where, actionWhere], select: { id }, orderBy: { id: "asc" }, take: max + 1 })`.
     At most `max` ids: `{ count, max: IDEA_FILTER_BULK_MAX, digest }`, `digest` = sha256 of the sorted ids. More than
     `max`: one `count()` with the same where, so the number is real (not 501), answered as the over-cap problem below.
     No writes.
  3. Write: in one `prisma.$transaction` with Prisma's default timeout (5 s). Measure 500 rows in the DB test and record
     the time in a comment; raise it only if the test gets near it (a longer timeout only lets a stuck transaction hold
     up to 500 row locks longer, blocking PATCHes on them):
     - `tx.opportunity.findMany({ where: AND[where, actionWhere], select: { id: true, status: true }, orderBy:
       { id: "asc" }, take: max + 1 })`;
     - more than `max` → 422 over-cap problem (its own type URI, `…/errors/bulk-too-many`, so the web branches on the
       type, not on the body's shape) with `count` from a `count()`;
     - the sha256 of the sorted ids differs from `digest`, or `ids.length !== expectCount` → 409
       `{ detail: "The group changed", count, digest }` (the new ones). The digest catches a group whose count stayed
       the same while one idea left and another joined (a Scout run, a snooze waking, a colleague): without it the
       write would change an idea the person never confirmed (Q19). It also makes a retried apply after success a clean
       409.
     - else `applyIdeaActionTx(...)` with the same ids and `expectStatus: Map<id, status>` (the status each row had in
       that select), audit metadata `{ ..., bulk: true, byFilter: true, batch }` (`batch`: one cuid per request), plus
       one AuditEvent `opportunity.bulk_filter` `{ batch, filter, action, count }` with the filter as given (`q` is
       already ≤ 200 chars) (Q22).
  4. `expectStatus` under the lock. The core does NOT by itself refuse a row that left the group between the select
     and its lock: it only checks the action's from-statuses, so if someone dismisses the group in between, "Shortlist
     all" would shortlist those rows (DISMISSED → SHORTLISTED is legal). So `applyIdeaActionTx` compares each locked row
     with `expectStatus` over the same `change` set today's single `expect` uses: a row already in the action's target
     counts as done, except for snooze, where `change` includes rows already SNOOZED, so a row a colleague snoozed
     meanwhile is still compared (and a 409), never overwritten with another date. Any mismatch → 409 "The group
     changed" naming those ids, nothing changed, the web re-previews. The per-row `updateMany` predicate repeats it
     (`status: from` already does). The bulk and PATCH routes don't pass it, so they behave as today. Not re-checked
     under the lock: `q`, platforms, `product` and fit (Scout's dedupe can rewrite a NEW idea's title or channels in
     between; it is the brand's own row and the person asked for that action a moment earlier). Named in the comment.
  5. All or none (Q11a offers skip-and-report instead).
- Route: `POST opportunities/bulk-filter`.
  - Gate `content.create` (Q23).
  - Body: a strict zod object, `.strict()` at both levels.
    - `filter`: string values only (`platforms` as the same CSV string the GET takes); `status` required and one of
      `IDEA_TABS` minus `planned` (no action moves a PLANNED idea), so a body without `status`, or with `all` or
      `open`, is a 422 and never turns into "every status" (`parseIdeasQuery` defaults a missing status to `all`);
      `sort` carried (the list's where includes the sort's own where: `SORTS.overlooked.where` is `{ status: "NEW" }`,
      so on To review sorted Overlooked, a bulk without `sort` would also act on NEEDS_REFRESH and woken snoozes the
      person isn't looking at); `cursor`, `limit`, `facets` and any unknown key refused by the schema itself. Then the
      validated `filter` is turned into `URLSearchParams` and run through `parseIdeasQuery`, so the list and the write
      can't drift.
    - `IdeaAction` (`action`, `reason?`, `until?`); `preview?: true`; without `preview`, `expectCount`
      (`z.number().int().min(0).max(IDEA_FILTER_BULK_MAX)`) and `digest` (a 64-char hex string) are required.
  - Errors as `actionProblem` plus `count` (and `digest` on the 409).
  - Limits (Q21):
    - the write is counted in rows, not requests: one shared row budget per person across `ideas-bulk` and
      `ideas-bulk-filter` (`hitRateLimit(limitKey("ideas-rows", userId), 2_000, 10 * 60_000, ids.length)`, charged
      after the select). Today the two separate request limits allow about 8,000 rows a minute (30 × 100 plus
      10 × 500);
    - the write also keeps a request limit, `ideas-bulk-filter`, 10 a minute;
    - previews get their own looser key, `ideas-bulk-filter-preview`, 30 a minute, so a busy group's 409 re-previews
      don't use up the write's limit;
    - Undo is exempt from the row budget (owner's answer): a bulk request carrying `expect` (the form `runUndo`
      sends) is not charged to `ideas-rows`. Any client can send `expect`, so the exemption is bounded by what still
      applies to it: `ideas-bulk`'s own 30 a minute × 100 ids, today's ceiling for that route, and `expect` must match
      each row's status or nothing changes. Named in a comment at the check.
- Racing the sweep: the sweep's batches lock with `FOR UPDATE SKIP LOCKED`, so rows this request holds are left for
  the next day's sweep. A row the sweep moved before this request locked it is refused (status changed) → 409 → the web
  re-previews with the new count. That covers both the status check (`expectStatus`) and, for a revive, the window
  check. The lists read windows and snoozes live, so nothing shows wrong meanwhile.
- Web (`ideas-filter-bulk.tsx`):
  - An "All n matching…" menu in the count row, shown when the person has `content.create` and the tab has ideas.
  - Items per tab follow the bulk bar's rules (no Shortlist on Shortlisted, no Snooze on History, Back to review off
    To review, Dismiss, Archive), each labelled with the action. The request always carries the drawer's current
    `status` and `sort`.
  - Choosing one sends `preview` and opens an inline `role="alertdialog"` confirm (the bulk bar's existing confirm
    pattern), focus on its primary button. The confirm names the action, the count and the group in words from
    the filter: "Dismiss all 12 ideas in History · Window passed?".
  - Undo wording in the confirm, known before the write:
    - History · Window passed (`kind=expired`): Archive and Dismiss are both offered, Archive first (Q11b), and both
      are final: the confirm says "Can't be undone: these ideas' windows have passed", and no Undo toast follows
      (Q11d), whatever `changed` holds;
    - any other group: "This can be undone for a few seconds" (Q11d: Undo as for the bulk bar, chunked, not atomic).
  - Dismiss shows the optional reason field, as the bulk bar does.
  - Apply sends `expectCount` and `digest`. A 409 with `count` and `digest` updates the confirm in place: "The group
    changed: now 13. Dismiss all 13?" (count 0: "Nothing left to change"). The over-cap problem type says "More than 500
    match: narrow the filters". A 429 says which limit and when to try again.
  - After success: `hide(changed ids)` for the loaded ones, `refresh()`, and the toast: with Undo when any step is
    undoable and the group isn't `kind=expired`; without Undo on `kind=expired`.
  - Undo:
    - `undoSteps` reads `snoozedUntil`/`dismissReason`/`validUntil` from `changed[]` when `before` lacks the row (a new
      optional parameter: rows not loaded);
    - rows whose window has passed go to `skipped` (EXPIRED rows already do; past-window open rows would otherwise
      become revive steps the server refuses with a 409), using `before` or `changed`;
    - `offerUndo` stays silent when every row is skipped (no toast whose Undo can only fail);
    - each step is chunked to `IDEA_BULK_MAX` ids, as `chunkSteps(steps, max)` in `idea-actions.ts`;
    - 500 rows is at most 5 requests per step group and at most ~12 in all;
    - a 429 between chunks (the `ideas-bulk` request limit, which still applies to Undo) stops Undo with "Undo stopped after n of 500: try again in a minute", keeping the remaining
      steps so a second click retries them;
    - not atomic across chunks, which is said exactly as Undo says today.
    - The `skipped` change also fixes the same latent gap in the single-card list today (one past-window idea).
  - The shortcuts the owner named come from Phase 3's filters plus this menu:
    - "Archive (or Dismiss) all 12 expired" = History tab · Window passed · All 12 matching → Archive or Dismiss
      (Archive first, Q11b), final;
    - "Shortlist all with strong product fit" = To review · Strong product fit only · All n matching → Shortlist.
    
    No one-click presets for these two now: the generic "All n matching" menu only, presets later if used often (Q12).
- Failure modes:
  - A count of 0: the menu items are disabled with "No ideas here can take this".
  - Two people at once on the same group: one wins. The other either selected after the first committed (its rows are
    in the target now, so they're not in its select: digest and count mismatch → 409 with the new count), or selected
    before and waited on the lock. In that case the core sees each row already in the target and counts it as done
    (snooze excepted: compared, 409): `ok` with `changed: []` (or fewer than `expectCount`). The web treats a
    `changed` shorter than `expectCount` as "Someone else got there first: n of 12 changed" and refreshes. A row someone
    moved to any other status is a 409 (`expectStatus`).
  - A Scout run between preview and apply: the digest changes even if the count doesn't → re-preview.
  - A retried request after success: the rows are in the target, the digest differs → 409 with count 0 → the confirm
    says "Nothing left to change".
- Ceiling: `IDEA_FILTER_BULK_MAX` rows per request, one transaction, `max` row locks and audit rows, and the row budget
  per person. Past it the person narrows the filter (or runs it again on what's left). The upgrade: a background job
  per filter with progress (not built).
- Tests:
  - Server unit: the route body (missing `status` → 422; `status` `all`, `open` or `planned` → 422; an unknown key →
    422; an array or object value → 422; `cursor` refused; `expectCount` and `digest` required without preview;
    `expectCount` out of range → 422).
  - Server DB (Docker `sma-testdb:55432`):
    - preview count equals the rows the write changes, for each action on each tab with filters combined;
    - To review + Overlooked: the preview count equals the list's `total`;
    - a held NEW idea and a past-window idea for a revive are excluded from both;
    - a `digest` mismatch with the same count (one row out, one in) → 409 and nothing changed;
    - an `expectCount` mismatch → 409 with the count and nothing changed;
    - more than max → the over-cap 422 with the real count and nothing changed;
    - another brand's ideas are never counted or changed;
    - audit rows carry `byFilter` and one `batch`; one `opportunity.bulk_filter` event per run;
    - `changed[]` carries `snoozedUntil`/`dismissReason`/`validUntil`;
    - two concurrent requests on the same group: no deadlock; one wins; the other gets a 409 or `changed`
      shorter than `expectCount`;
    - a row moved out of the group between the select and the lock (e.g. dismissed while "Shortlist all" runs: the
      test pauses after the select): 409 naming it, nothing changed, the dismissed row stays dismissed;
    - a row snoozed by someone else between select and lock during "Snooze all": 409, its date kept;
    - the transaction uses only `tx` (no global-client read inside); 500 rows' time recorded;
    - the shared row budget: a bulk plus a bulk-filter past the budget → 429;
    - `settleIdeas` running during a held transaction skips the locked rows and catches them next run.
    - `applyIdeaAction` behaviour unchanged (the existing `idea-lifecycle.db.test.ts` passes untouched).
  - Web node: `chunkSteps`; `undoSteps` with values from `changed[]` and past-window rows skipped; `offerUndo` silent
    when all are skipped; the confirm text per action and group, including "Can't be undone"; `filterGroupText(filter)`.
- Last task: `DESIGN_SYSTEM.md` gets the "All n matching" menu and its confirm (count, group words, undo wording);
  HANDOVER entry with the deploy order and the limits.

## Accessibility summary

- Load on scroll never moves focus. The Load more button stays as the keyboard and screen-reader path. The polite
  status announces the new count; `aria-busy` on the list while a page loads.
- Jump to top focuses the list's tab-stop card after scrolling.
- Review mode:
  - focus is on the idea's heading after each move;
  - polite progress and outcome announcements;
  - Escape leaves review (prevented from closing the drawer);
  - focus returns to the reviewed idea's card on leaving;
  - every key has a visible button.
- Compact lines keep the roving `tabIndex` and `data-idea-*` attributes, so keys and screen-reader names (the
  `aria-label` = title) are as the full card. The expand control has `aria-expanded`.
- Cards / Lines is a native radio group (`SegmentedRadios`) with a legend.
- Logo chips are `aria-pressed` toggles with the platform's name and count in their label, not just a logo.
- Reduced motion: no smooth scrolls or slides under `prefers-reduced-motion`.
- 44 px: every new button, chip, toggle and line action on coarse pointers.

## Browser checks (each phase, before merge)

- Local stack only: server pointed at Docker `sma-testdb:55432` (never Neon: EC2 shares it), ~150 seeded ideas over
  every status, some with live and archived products, some past their window, two platforms or more.
- 1440 and 390 px, a narrow drawer in the 1440 window, keyboard only, and touch emulation at 390. Do not run
  `next build` while `next dev` runs.
- Per phase:
  - Phase 1: scroll to the end; 151 loaded with the count gone; Jump to top clear of the bulk bar; an action near the
    bottom doesn't start a second tail refetch; offline mid-scroll shows the button's error.
  - Phase 2: the compact line on one row at 390 and in a narrow drawer at 1440; the chips and the menu agree.
  - Phase 3: the order by tier; a fit cursor across tiers; web against a server without `fit` falls back to Scout's
    ranking once.
  - Phase 4: a full review by keys only; Escape back to the same card; undo; a start mid-list shows "40 of 151"
    (Playwright spec for the key loop and Escape, Q28).
  - Phase 5: "Archive all expired" with a second tab deciding one in between (the 409 re-count); the confirm says
    "Can't be undone" there and no Undo toast appears.

## Phases and suggested order

Each phase merges on its own (server first where it has a server part, then `sync:shared` and web), on its own
branch, worktree under `backups/` (Q27). Each gets the four-lens review on its plan slice before Task 1 and again
before merge (owner rule). Each phase's last task updates `DESIGN_SYSTEM.md` and the HANDOVER.

| # | Phase | Branch | Repos | Depends on |
|---|---|---|---|---|
| 0 | IntersectionObserver stub (first commit of Phase 1's branch) | `scout-ux-1-scroll` | web | — |
| 1 | Load on scroll, Jump to top, count bar | `scout-ux-1-scroll` | web | 0 |
| 2 | Compact view, logo chips | `scout-ux-2-compact` | web | 1 merged (same JSX in `idea-list.tsx`) |
| 3 | Best first (`sort=fit`), `signal=product_fit`, `kind=expired`, one paging loop, `resolveIdeasWhere`, `expiredWhere` | `scout-ux-3-fit` | server → EC2 → web | — |
| 4 | Review mode | `scout-ux-4-review` | web | 1 (shares the list's state and `--ideas-bar-h`); better after 3 (the order it walks) |
| 5 | Bulk on a filter | `scout-ux-5-bulk-filter` | server → EC2 → web | 3 (its filters, `resolveIdeasWhere`) |

Smallest risk first: 1 then 2, in series (both rework `idea-list.tsx`'s toolbar and count row; built in parallel they
would conflict in the same JSX). 3 is the first server change and can run beside 1 and 2 (different repo). 4 is the
biggest web change. 5 is last: it is the only one that writes many rows. `idea-list.tsx` is already 540 lines; the
planned extractions (`jump-to-top.tsx`, `idea-review.tsx`, `ideas-filter-bulk.tsx`) keep it from passing ~900.

## Questions for the owner (as asked, each with its recommendation)

The owner's answers are in "Owner answers" below and are binding. Q25 is still open.

1. Best first: which comes first, Scout's advice or product fit? Recommended: advice first (Recommended → hold → skip),
   product fit first within each. That way a "skip" idea with a product never outranks a recommended one. Cost note:
   advice first reads up to 6 tiers per page (about 3 times the queries of fit first's 2 in the worst case); the
   Phase 3 measurement shows whether that matters.
2. Default sort in the drawer: the new Best first, or keep today's order (Scout's own ranking)? And keep "Scout's
   ranking" as a choice?
   Recommended: Best first as the default; keep the score order as "Scout's ranking" in the menu. This depends on Q18
   (EC2 server deployed first, plus the web fallback).
3. Review progress: the denominator fixed at entry, or live (shrinking as others decide, growing after a Scout run)?
   And when review starts from a card mid-list, does progress show the place in the tab ("40 of 151") or count from
   that card ("1 of 112")? Recommended: fixed at entry, with a note when new ideas arrive; show the place in the tab
   ("40 of 151"), and the end screen counts what was walked ("You've been through 112 of 151").
4. Leaving review returns "to the same spot": the card where you entered, or the last idea you reviewed? Recommended:
   the last idea reviewed (or the next one still in the list).
5. Review order and start: the list's current order from the focused card, or from the top? Or Scout-recommended
   first whatever the sort? Recommended: the list's current sort and filters, from the focused card (else the top),
   with progress as in Q3.
6. Undo key in review: U, or Ctrl/Cmd+Z? (Z is snooze.) Recommended: U, plus the visible Undo button.
7. Dismiss in review: one key with no reason, or ask for an optional reason each time? Recommended: no reason in review
   (speed); the reason stays in the list and bulk.
8. The compact line's date: when Scout found it (`found 3 d ago`, as the card), its window end ("until 14 Dec"), or
   the snooze date on Snoozed? Recommended: found age, but the window end when the idea has one, and the snooze date on
   the Snoozed tab.
9. Logo chips: show the count on each chip ("Instagram 34"), and include Unassigned? Recommended: the count in the
   label for screen readers and as small text; Unassigned as a text chip only when some ideas have no platform.
10. With logo chips, hide the "Active filters" chip row for platforms in the drawer? Recommended: hide it there (the
    pressed chips show the same); keep it in the Ideas panel.
11. Bulk on a filter:
    - a. All or none (a race means "the group changed, confirm again"), or apply to what it can and report the rest?
      Recommended: all or none, as the bulk bar. (Q19 decides what "the group" means.)
    - b. For expired ideas, Dismiss or Archive? Dismiss tells Scout "not wanted" (negative feedback); Archive is
      neutral, and an expired idea mostly just ran out of time. Recommended: offer both, and name Archive first on
      History · Window passed.
    - c. The cap per request: 500? Recommended: 500. (Q21 adds a per-person row budget across both bulk routes.)
    - d. Undo after a bulk on a filter: offered as for the bulk bar (chunked, not atomic)? And for expired ideas,
      whose windows have passed, Undo can never work (the server refuses to revive them): say "Can't be undone" in the
      confirm and show no Undo, or block Dismiss there and offer Archive only? Recommended: Undo as for the bulk bar
      where it can work; for expired ideas allow both actions, say "Can't be undone" in the confirm, and show no Undo.
12. Bulk on a filter covers every page (server-side by filter) or only the loaded ideas? Recommended: every page (the
    point of the feature); the confirm says "all 12 matching", not "12 shown". Add one-click presets ("Dismiss all
    expired (12)", "Shortlist all with strong product fit (8)") or keep the generic "All n matching" menu only?
    Recommended: generic menu now; presets later if used often.
13. Scroll loading cap: stop auto-loading at 200 ideas (the button continues)? Recommended: 200, the size past which
    the 2026-12-04 plan says to virtualise.
14. The workspace Ideas panel ("Load more ideas"): same load on scroll, compact view and chips, or the drawer only?
    Recommended: drawer only now; the panel after the drawer has been used for a while.
15. Flags: these ship inside the existing `scout-ideas` flag, or each behind its own? Recommended: inside `scout-ideas`.
16. Compact view remembered per browser for all brands (as the calendar's List/Month), or per brand? Recommended: per
    browser, as asked.
17. Moot: web test deps. `jsdom`, `@testing-library/react` and `@testing-library/dom` are already on web main
    (7f8cccb), so there is nothing to approve or install. No answer needed.
18. Deploy order and fallback for Best first as the default: is "server to EC2 first, then web" enough, or should the
    web also fall back to Scout's ranking once when a server refuses `fit`? ("Clear filters" doesn't recover: it keeps
    the sort.) Recommended: both. Server to EC2 first, and a one-time web fallback to Scout's ranking.
19. Bulk on a filter: does "Apply" mean exactly the ideas counted in the confirm, or whatever matches at apply time?
    (With the same count, one idea could leave the group and another join unseen.) Recommended: exactly the counted
    set (the preview's digest of the ids); if it changed, confirm again with the new number.
20. While someone is in review mode, should the rest of the page (the Overview's shortlisted count, the workflow strip,
    Plan's lists) update after every decision, or once when they leave review? Per-decision costs one full list
    refresh per idea. Recommended: once on leaving review (and after a review Undo), plus the normal polls meanwhile;
    other panels lag by up to one poll.
21. Limits on mass changes:
    - a. One shared limit per person counted in rows across "bulk" and "bulk on a filter" (today's separate limits
      allow about 8,000 ideas a minute)? Recommended: yes, 2,000 rows per person per 10 minutes, with headroom for
      Undo. (The security review suggested exempting Undo; an exemption keyed on the request's form would be open to
      any client, so headroom is the safer form.)
    - b. Should the count preview share the 10-a-minute limit with the change itself, or get its own looser limit?
      Recommended: its own limit, 30 a minute; keep 10 a minute for the change.
22. Should a by-filter run be traceable as one action in the audit (a batch id on each row, and the filter stored once
    in one extra audit event)? Recommended: yes. It costs one metadata key and lets an admin find and reverse a bad
    "Dismiss all" after the toast has gone.
23. Bulk on a filter is open to every role with `content.create`, which includes Creator. Keep it that way, or give it
    its own permission key in the matrix (e.g. `ideas.bulk`)? Recommended: keep `content.create`. Creator can already
    bulk-change 100 at a time, and the row budget in Q21 limits the damage. Revisit if clients get decider roles.
24. Should the paged ideas GET get a loose read limit now that Best first and review mode cost more per page?
    Recommended: yes, 120 requests a minute per person. The drawer's 20 s poll and load on scroll stay far under it.
25. "Window passed" on History: include ideas past their window that are held in a workflow (the card shows them as
    "Waiting in a workflow", not "Window passed")? Recommended: exclude them, so the filter matches what the card
    says (bulk actions skip held ideas anyway).
26. Cards / Lines control: use `SegmentedRadios`, the radio pill group the drawer already uses for its tabs?
    Recommended: yes, `SegmentedRadios size="sm"`, not a new tab strip and not the calendar's switch.
27. Branch layout: one `scout-ideas-ux` branch with phase commits, or one branch per phase, merged in order 1 → 2 → 3
    (server, then web) → 4 → 5? Recommended: one branch per phase, Phases 1 and 2 built in series.
28. Automated browser checks: add Playwright specs on the throwaway e2e stack for load on scroll and review mode, or
    keep manual browser checks only? Recommended: add them for Phase 4 (review mode), whose focus and Escape behaviour
    is easy to break later; keep the rest manual.

## Owner answers (2026-12-07 evening, binding)

Source: `backups/reviews-1207/owner-answers.md`, section "Scout ideas UX plan". The plan body above follows them.

- Q1: advice first (Recommended → hold → skip), product fit first within each. Six tiers.
- Q2: Best first is the drawer's default; "Scout's ranking" stays in the menu.
- Q3: progress shows the card's place in the tab ("40 of 151"); the total is fixed at entry, with a note when new
  ideas arrive; the end screen counts the ideas actually reviewed.
- Q4: leaving review goes to the last idea reviewed (or the next one still in the list).
- Q5: review uses the list's current sort and filters, from the focused card (else the top).
- Q6: the Undo key is Ctrl/Cmd+Z, not U, plus the visible Undo button. Handled only while review mode has focus and no
  text field is focused; the browser's own undo in fields is never overridden (Phase 4, Keys).
- Q7: no dismiss reason in review; the reason stays in the list and bulk.
- Q8: the compact line shows "found 3 d ago"; the window end when the idea has one; the snooze date on Snoozed.
- Q9: the chip count as small text and in the screen-reader label; Unassigned as a text chip only when needed.
- Q10: hide the platform "Active filters" row in the drawer; keep it in the Ideas panel.
- Q11a: all or none.
- Q11b: for expired ideas offer both Archive (named first) and Dismiss.
- Q11c: 500 per request.
- Q11d: expired bulk actions are final: the confirm says "Can't be undone", and there is no Undo toast. Other bulk on a
  filter keeps Undo as the bulk bar (chunked, not atomic).
- Q12: every page (by filter), "all 12 matching"; the generic menu only, presets later.
- Q13: auto-load cap of 200.
- Q14: drawer only; the Ideas panel later.
- Q15: inside the `scout-ideas` flag.
- Q16: Cards/Lines remembered per browser.
- Q17: moot (the deps are on main).
- Q18: the EC2 server deploys first, and the web falls back to Scout's ranking once if the server refuses `sort` or
  `cursor`.
- Q19: apply changes exactly the previewed ideas (id digest); if the group changed, a 409 and a re-confirm.
- Q20: the page refreshes once on leaving review, not after every decision (`act`'s `quiet`).
- Q21a: one shared per-person row budget across both bulk routes, 2,000 rows per 10 minutes, Undo exempt.
- Q21b: the preview gets its own limit, 30 a minute.
- Q22: a batch id on each audit row, plus the filter stored once in the audit.
- Q23: keep `content.create`.
- Q24: 120 a minute per person on the paged ideas GET; raised to 300 after the Phase 3 review (owner, M2).
- Q25: not answered; still open. The plan excludes held ideas from "Window passed" (the recommendation) until the owner
  says otherwise.
- Q26: `SegmentedRadios size="sm"` for Cards/Lines.
- Q27: one branch per phase, 1 → 2 → 3 (server, then web) → 4 → 5, with 1 and 2 in series.
- Q28: Playwright specs for review mode only.

### Follow-up answers (2026-12-07 evening, binding)
- **Q25:** EXCLUDE held ideas from History · Window passed, so the filter matches the card.
- **Q21a, revised:** Undo is offered after a bulk change on a filter, except for expired groups, which stay final. There is no flat exemption: the per-person budget leaves headroom for one full undo (2,000 rows + 500 headroom per 10 min). Nothing is exempted by the form of the request.
