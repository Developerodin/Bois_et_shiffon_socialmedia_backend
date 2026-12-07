# Scout ideas list: load on scroll, review mode, compact view, best first and bulk on a filter (2026-12-07)

Branch `scout-ideas-ux` in server (this doc) and, when built, in web. Plan only: nothing here is built yet.
Inspected on web main 08d396b and server main 40d9132. Builds on `2026-12-04-scout-ideas.md` (its Contract, keyboard,
bulk and Phase 4 sections stay binding unless this doc says otherwise).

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

## What exists, and whether it fits (reuse first)

| Need | Exists | Fits? |
|---|---|---|
| Paging | `useIdeasPages` (`web/components/workspace/use-ideas-pages.ts`): page 1 polled, `loadMore()`, tail refetch (`tailAction`, `tailLimits`), `hide`/`unhide`, `refresh()` burst, Scout-run restart | Yes, for load on scroll: the observer only calls `loadMore()`. Not for review mode's paging (see Phase 4: why review keeps its own cursor). |
| Generic fetch | `useLoad` (`web/components/settings/shared.tsx:140`), `useJob`/`useBrandData` (`use-job.ts`) | `useLoad` is a one-shot fetch state (no cursor, no merge): not for paging. `useJob` is what `useIdeasPages` already sits on. Nothing new needed. |
| Poll | Drawer page 1 every 20 s (`DRAWER_POLL = JOB_INTERVALS.agentWatch`), facets once per status and on total change | Yes, unchanged. |
| Single action | `act(id, body)` in `idea-list.tsx`: PATCH, `hide`, focus next, Undo toast (`offerUndo`) | Yes, for review mode, with two additive changes: it returns the server's `changed`, and it can send `expect`. |
| Bulk by ids | `POST opportunities/bulk` (`IDEA_BULK_MAX` 100 ids, all or none, 30/min/person), `applyIdeaAction` (`idea-lifecycle.ts`), bulk bar, `undoSteps`/`runUndo` | The core (`applyIdeaAction`'s transaction) is reused for bulk on a filter. The route is not: a filter can match more than 100 and the web must not load every id. |
| Keys | `listKey`/`keyDecision` (`idea-actions.ts`): Up/Down, S, D, Z (opens the Snooze menu), Enter, X, on the list container, focused card only | Yes. Review mode adds a sibling `reviewKey` (Left/Right, S, D, Z, U, Escape) in the same file, same guards. Z stays snooze everywhere. |
| Filters | `IdeasFilter` + `useIdeasFilter(base, "drawer")` (sessionStorage `scout-ideas-filter:<base>`), `NarrowMenu`, `PlatformFilter` + `PlatformChips` (`components/filters/platform-filter.tsx`), `platformOptions`/`toggleValue` (`lib/platform-filter.ts`) | Yes. The logo chips write `filter.platforms` through `toggleValue`: one state, one query, no second filter. |
| View memory | `cal.view.v1` (`content-panels.tsx:481`, localStorage, read after mount), `tasks.view.v1` | Yes: the same pattern, key `scout-ideas.view.v1`. |
| Logos | `channelIcon` (`lib/post-labels.ts`), `platformOptions(...).icon` | Yes. Instagram formats share `InstagramMark`. |
| Card | `IdeaCard` (memo, `sameCard`), an `<li>` shared with the Ideas panel | Yes: compact is a prop on it, not a second card. Review mode renders the same card, expanded. |
| IntersectionObserver | `section-strip.tsx` (root = `closest("[data-peek-body]")`, rAF-throttled scroll listener) | Yes: the same root and throttle pattern. |
| Scroller | `peek.tsx:164` `<div data-peek-body … overflow-y-auto>`; Escape on the peek's `aside` closes it unless `e.defaultPrevented` | Review mode's Escape must `preventDefault()` so it leaves review, not the drawer. |
| Server sort and filters | `opportunity-list.ts` `SORTS` (best, recent, overlooked), `Narrow` (q, product, format, fresh, timing), keyset cursor carrying its sort | Extended additively: one sort, two filter params. |

Other branches: server `scout-ideas` (546591c, plan-doc commits and the superseded 5bd4fa5) and `calendar-roadmap`
are unmerged; neither touches `opportunity-list.ts`, `idea-lifecycle.ts` or the opportunities routes today. Web has no
unmerged branch touching the drawer. Re-check before each phase starts.

## Decisions that apply to every phase

- Everything stays behind the existing `scout-ideas` flag (flag-on list only; `LegacyScoutOutputs` untouched).
- No migration, no new enum value, no new column. The only stored change is an extra AuditEvent metadata key
  (`byFilter: true`), which old code ignores (`ideaDecisionSummary` reads `action`, `until`, `reason` only). EC2's
  older code reads and writes the same rows exactly as today.
- Server merges before web for phases 3 and 5. A web build against an older server gets a 400 on `sort=fit` or
  `signal=`/`kind=`, and a 404 on `bulk-filter`: the list shows its existing `LoadFailed` with the server's detail,
  and "Clear filters" recovers. `cleanIdeasFilter` keeps only values this web knows.
- Every sort stays on the server; nothing is sorted in memory (2026-12-04 decision M4).
- Gates unchanged: reading `brand.read`; deciding (incl. review mode and bulk on a filter) `content.create`; Plan
  `agents.run`; Translate `agents.read`.
- Touch targets: every new control gets `pointer-coarse:min-h-11` (or `size-11` for icon buttons).
- Motion: every new transition carries `motion-reduce:transition-none`; programmatic scrolls use `behavior: "auto"`
  when `prefers-reduced-motion: reduce` matches (as `goToSection` does).

## Contract changes (`shared/`, then `sync:shared`)

All in `server/shared/ideas.ts` (and `idea-signals.ts` untouched):

```ts
// Phase 3
export const IDEA_SORTS = ["best", "recent", "overlooked", "fit"] as const;   // "fit" appended: old cursors still parse
export const IDEA_SIGNAL_FILTERS = ["product_fit"] as const;                  // signal= ; same predicate as the chip
export type IdeaSignalFilter = (typeof IDEA_SIGNAL_FILTERS)[number];
export const IDEA_HISTORY_KINDS = ["expired"] as const;                        // kind= ; status=history only
export type IdeaHistoryKind = (typeof IDEA_HISTORY_KINDS)[number];

// Phase 5
export const IDEA_FILTER_BULK_MAX = 500;  // Q11: owner sets the number
export type IdeaFilterBulkPreview = { count: number; max: number };
// IdeaBulkResult gains optional previous values, so Undo works for rows the web never loaded:
export type IdeaBulkResult = { ok: true; changed: { id: string; from: IdeaStatus; snoozedUntil?: string | null; dismissReason?: string | null }[] };
```

Flow, as the HANDOVER describes: after the server merge, from the server repo
`MOBILE_DIR=<scratch folder> WEB_DIR=<web worktree> npm run sync:shared` (the script deletes and rewrites each target,
so `MOBILE_DIR` points at a scratch folder: mobile is out of scope), then `npm run typecheck` in web (runs
`scripts/check-shared.mjs`, which compares `shared/.hash`). The script also rewrites the server's own
`shared/.hash`: commit that with the server change, and the web copy (`web/shared/**` and its `.hash`) with the web
change. `.hash` conflicts on merge are resolved by re-running the sync, never by hand.

API, additive (route comment in `opportunities/route.ts` updated to list them):
- `GET opportunities?…&sort=fit`: the "Best first" order below. Cursor `{ o: "fit", t, s, at, id }`.
- `GET opportunities?…&signal=product_fit`: ideas featuring at least one of this brand's non-archived products.
- `GET opportunities?status=history&kind=expired`: what the card reads as "Window passed" (`ideaView` kind
  `expired`): `status = EXPIRED`, or an open status (`IDEA_EXPIRABLE`) with `validUntil <= now`. With another status: 400.
- `POST opportunities/bulk-filter` (`content.create`, 10/min/person):
  `{ filter: { status, platforms?, unassigned?, q?, product?, format?, fresh?, timing?, signal?, kind? }, action, reason?, until?, preview: true }`
  → `{ count, max }` (no write); the same without `preview` plus `expectCount` → `IdeaBulkResult`, or 409
  `{ detail: "The group changed", count }`, or 422 `{ detail: "More than <max>: narrow the filter", count }`.
- PATCH and bulk answers: `changed[]` entries gain `snoozedUntil` and `dismissReason` (the values before). Additive;
  today's web ignores them.

## Phase 0: web test tooling (one small commit, before Phase 1)

- `jsdom` and `@testing-library/react` are approved as dev deps but NOT installed (checked: no
  `node_modules/jsdom`, no `node_modules/@testing-library`). Current `@testing-library/react` (v16) takes
  `@testing-library/dom` as a peer dependency, so the install is three packages:
  `npm i -D jsdom @testing-library/react @testing-library/dom` in web (lockfile change; nothing else). The third one
  wasn't in the approval: owner question Q17.
- `vitest.config.ts`: `include: ["tests/**/*.test.ts", "tests/**/*.test.tsx"]`; the default environment stays
  `node`. A DOM test opts in per file with `// @vitest-environment jsdom`.
- `tests/stubs/intersection-observer.ts`: a stub class the tests drive by hand (`trigger(entries)`), installed with
  `vi.stubGlobal` in the files that need it. jsdom has no layout: scroll positions are set on the element and the
  `scroll` event dispatched by hand.
- Logic stays in pure helpers (node tests, like `idea-actions.ts`); the jsdom tests cover only wiring (observer, focus,
  Escape). If the owner prefers not to add the deps after all, the jsdom tests become source-pinning tests in the
  style of `tests/drawer-focus.test.ts`, and the browser checks carry the rest.

## Phase 1: load on scroll, Jump to top, the count bar (web only)

Files: `web/components/agents/drawer/idea-list.tsx`, new `web/components/workspace/use-load-on-scroll.ts`,
`web/lib/ideas-filter.ts` (pure helpers).

- `lib/ideas-filter.ts`:
  - `AUTO_LOAD_MAX = 200` (Q13). Below it, scrolling loads; at or above it, only the button does.
  - `autoLoadOn({ hasMore, more, updating, loaded, failed }): boolean`: true only when `hasMore`,
    `more === "idle"` (never after `"failed"`: the button and its error take over until a click succeeds), not
    `updating` (a new filter's page 1 is on its way), not `failed` (page 1's own read failed), and
    `loaded < AUTO_LOAD_MAX`.
  - `countText(shown, total, hasMore): string | null`: `"Showing 40 of 151"` while more remain, `null` once all are
    loaded.
  - `jumpLabel(shown, total)`: `"40 of 151"`.
- `use-load-on-scroll.ts`: `useLoadOnScroll(sentinel: RefObject<HTMLElement>, on: boolean, load: () => void)`.
  - Root: `sentinel.current.closest("[data-peek-body]")` (the drawer's scroller), `rootMargin: "0px 0px 600px 0px"`
    (about a page ahead).
  - The observer fires on crossing only. After each load the sentinel may still be in view (short pages, a tall
    screen), so the effect re-checks on every change of `loaded` and `more`. It reads `sentinel.getBoundingClientRect()`
    against the root's, and calls `load()` again while the sentinel stays within the margin and `on` holds.
  - No observer (old browser, SSR): nothing happens; the button remains.
- `idea-list.tsx`:
  - A sentinel `<div aria-hidden data-ideas-sentinel />` after the `<ul>`, before the Load more row.
    `useLoadOnScroll(ref, autoLoadOn(...) && !reviewing, ideas.loadMore)`. Off while review mode (Phase 4) is open:
    the list is `hidden` then and the sentinel's rect is all zeros, which the re-check would read as "in view". The
    hook also treats a sentinel with no layout box (`offsetParent === null` or a zero-size rect) as not in view.
  - The button stays, always visible while `hasMore`. Its label: `Load more` (unchanged) with a `sr-only` " ideas,
    showing 40 of 151". At `AUTO_LOAD_MAX`, a line beside it: "Scroll loading stops at 200 ideas: load more by hand,
    or narrow the filters."
  - Count bar: only the `Showing … of …` span uses `countText` and hides when it returns null. The row's other
    contents (Select visible, Clear filters, keys hint) and the `role="status"` announcement stay. The announcement
    (`ideasAnnouncement`) already says "151 ideas match. Showing 40." after each load. Focus never moves on an auto load.
  - Jump to top: a button `Top · 40 of 151` (ArrowUp icon). It shows when the scroller's `scrollTop` passes 1.5 times
    its `clientHeight`, measured by a rAF-throttled passive scroll listener on `[data-peek-body]` (section-strip
    pattern). Placement:
    - `sticky` inside the list column, bottom-right, `bottom` offset by the bulk bar's height when that bar shows
      (measured once with a ResizeObserver on the bar, as a CSS variable `--ideas-bar-h`). That way it never sits on
      the bulk bar at 390 px.
    - `pointer-coarse:size-11` and min 44 px tall.
    - On click: `scrollTo({ top: 0, behavior: reduce ? "auto" : "smooth" })`, then focus the list's tab-stop card
      (`tabStop`) with `preventScroll: true`. With no cards, focus goes to the search field.
    - It is a real button in the tab order after the list; hidden (not rendered) below the threshold.
- Failure modes:
  - Failed auto load: `more === "failed"` stops scroll loading; the button and its alert show; a click retries.
  - A filter change mid-load: `useIdeasPages` cancels the old chain (`chain.current++`), and `updating` keeps the
    observer off until page 1 answers.
  - The poll moving page 1 under the tail: `tailAction` refetches; the observer is off while `more === "loading"`.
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
  - Node: `autoLoadOn` (each blocker: no more, loading, failed, updating, at the cap); `countText` (hidden when all
    loaded, total 0); `jumpLabel`.
  - jsdom: the hook calls `load` on intersect, not while off, and again after a load while the sentinel stays in view;
    the observer root is the `[data-peek-body]` ancestor.
  - SSR markup: the Load more button is still rendered while `hasMore`; the count hides when everything is loaded.

## Phase 2: compact view and logo chips (web only)

Files: `idea-card.tsx`, `idea-list.tsx`, `components/filters/platform-filter.tsx`, `lib/platform-filter.ts`, new
pure helpers in `components/agents/drawer/drawer-lists.ts`.

- View toggle:
  - A two-option switch "Cards / Lines" in the toolbar row. It is the calendar's `role="tablist"` pill pattern
    (`content-panels.tsx` `viewSwitch`), or `SegmentedRadios` size sm; reuse whichever the design doc names for view
    switches, without writing a third.
  - State: `useState<"cards" | "lines">("cards")`, read from localStorage `scout-ideas.view.v1` after mount, written
    on change, try/catch around both (blocked storage: cards), exactly as `cal.view.v1`. Per browser, all brands.
  - `parseIdeasView(raw): "cards" | "lines"` in `drawer-lists.ts` (unknown → cards).
- `IdeaCard` gains `compact?: boolean`. The memo compare already compares every non-`o` prop, so `compact` re-renders
  correctly. With `compact` and not expanded, it renders one line inside the same `<li data-idea-id
  data-idea-actions tabIndex>`, so the list's keys (Up/Down, S, D, Z, X) work unchanged:
  - checkbox (when pickable);
  - the idea's network marks (`compactMarks(channels)` in `drawer-lists.ts`: unique by `channelIcon`, so Instagram's
    four formats give one mark, max 4 then "+n"; `aria-label` on the group lists the channels in words via
    `CHANNEL_LABEL`);
  - the title, one line, truncated;
  - the date (Q8; default the found age `foundAgo(evidenceAt)` as the card shows it);
  - Shortlist and Dismiss as icon buttons with `aria-label="Shortlist <title>"`, 32 px, `pointer-coarse:size-11`,
    only when `ideaView` offers them (other actions stay reachable by expanding, or by Z on the row).
  - The rest of the line is the expand button (`data-idea-expand`, `aria-expanded`, `aria-controls`): a click or Enter
    turns this row into the full card (the existing body, `open` already true). "Less" in the full card goes back to
    the line. Expanded state stays local to the card, as today's Details.
  - Planned and held rows show their status words in place of the buttons ("Planned", "Waiting in a workflow").
  - At 390 px: title truncates, marks max 2 then "+n", date in a second muted line under the title if the line would
    wrap (`max-sm:` stack). Check explicitly in the browser: 08d396b moved logos off the card's first line because
    the date wrapped.
- Logo chips (one filter, two controls):
  - New `PlatformQuickChips({ options, selected, onChange })` in `platform-filter.tsx`, rendered right after
    `PlatformFilter` with the same `platformOptions(facets, filter.platforms)`.
  - One toggle button per option (`aria-pressed`, `aria-label="Instagram, 34 ideas"`, the option's `icon`, the count
    in text when Q9 says so). `onChange(toggleValue(selected, value))`, the same setter the menu calls.
  - Unassigned (no icon) per Q9. 32 px chips, `pointer-coarse:size-11`.
  - On a narrow drawer the chip row scrolls sideways inside `overflow-x-auto` (like the tabs row), never wrapping the
    toolbar into a third line.
  - With quick chips showing the selection (pressed state), the existing "Active filters" `PlatformChips` row is
    redundant for platforms. Recommended (Q10): hide `PlatformChips` in the drawer when quick chips render; the menu,
    the chips and "Clear filters" remain. The Ideas panel keeps `PlatformChips` as is.
- Failure modes: a platform with no ideas in this status set isn't offered (as the menu); a saved selection the counts
  lost stays at 0 so it can be turned off (`platformOptions` already does this). Storage blocked: cards, every time.
- Tests:
  - Node: `parseIdeasView`; `compactMarks` (Instagram formats once, order, the +n cut, unknown channel → FileText).
  - SSR markup: a compact card renders one line with marks, title, date and two labelled buttons, and still carries
    `data-idea-id`/`data-idea-actions`; quick chips render `aria-pressed` per the selection.
  - jsdom: a chip click calls `onChange` with `toggleValue`'s result; the view toggle writes `scout-ideas.view.v1` and
    a reload reads it.

## Phase 3: "Best first" sort and the two new filters (server, then web)

Server files: `server/content/opportunity-list.ts`, `shared/ideas.ts`, the GET route comment, tests.

- Product fit, one predicate everywhere. The chip already means "at least one of the idea's `productIds` is this
  brand's product and not archived" (`toRows`). SQL can't read that from the row alone, and a stored column would never
  be maintained by EC2's older Scout. So, per request:
  - `liveFitIds(scope)`: one raw query, the brand's non-archived products that any of the brand's ideas name:
    `SELECT DISTINCT p.id FROM "Product" p JOIN (SELECT DISTINCT unnest(o."productIds") AS id FROM "Opportunity" o
    WHERE o."workspaceId" = $1 AND o."brandId" = $2) r ON r.id = p.id WHERE p."workspaceId" = $1 AND p."brandId" = $2
    AND p."archivedAt" IS NULL`.
  - Fit = `{ productIds: { hasSome: liveIds } }` (an empty list matches nothing: Postgres `&&` with `'{}'` is false),
    not fit = `{ NOT: fit }`. Used by `signal=product_fit`, by the `fit` sort's tiers and by bulk on a filter.
  - Ceiling, as a comment: the array parameter grows with the distinct products a brand's ideas name (hundreds today).
    Past ~10,000, switch to a raw `EXISTS` subquery page query.
- `sort=fit` ("Best first"): Prisma can order by the decision enum (declared RECOMMEND, HOLD, REJECT in
  `20261021120000_content_pipeline`, and Postgres orders enums by declaration) but not by "has a live product". So
  the sort is a list of tiers, each an extra where, read in order, each ordered by `best`'s keys (score desc,
  createdAt desc, id desc):
  - Advice first (Q1 default): `[RECOMMEND∧fit, RECOMMEND∧¬fit, HOLD∧fit, HOLD∧¬fit, REJECT∧fit, REJECT∧¬fit]`.
  - Fit first (Q1 alternative): the same six tiers in the order `[RECOMMEND∧fit, HOLD∧fit, REJECT∧fit,
    RECOMMEND∧¬fit, …]`. One constant, swapped by the owner's answer.
  - `SORTS.fit = { tiers, order: best.order, after: best.after, key: (o, t) => ({ o: "fit", t, s, at, id }) }`.
  - `listIdeas` for a tiered sort:
    1. Start at the cursor's tier `t` (0 without a cursor), with `best.after(cursor)` in that tier only.
    2. `findMany({ where: AND[where, tier[t], after], orderBy, take: need + 1 })`, where `need` = `limit + 1` minus
       the rows already read; move to the next tier (no `after`) until `limit + 1` rows are read or the tiers run
       out. The lookahead row may come from a later tier, so a tier that ends exactly on the page edge still knows
       whether more follow.
    3. The page is the first `limit` rows. `nextCursor` is the `limit`-th row's key with the tier it came from, and
       only when a `limit + 1`-th row was read. If that row was the last of its tier, the next request reads its
       tier after the cursor, gets nothing, and moves on. A page touches at most 6 small queries, each served by
       `[workspaceId, brandId, status, score]`.
    4. `total` is one `count({ where })` as today.
  - `Cursor` zod: `o` gains `"fit"`, `t: z.number().int().min(0).max(5).optional()`, and the refine becomes
    "`s` present iff `o` is best or fit; `t` present iff `o` is fit". A cursor from another sort is a 400, as now.
  - `best` itself is NOT redefined: the Ideas panel, `PLAN_IDEAS_PATHS`, the legacy list and every old cursor (`o`
    defaults to best) depend on it.
- `signal=product_fit`: `Narrow.signal = z.enum(IDEA_SIGNAL_FILTERS).optional()`, `NARROW_HELP.signal`; in
  `narrowWhere` push the fit where (needs `liveIds`, fetched only when `signal` or `sort=fit` asks).
- `kind=expired`: `Narrow.kind = z.enum(IDEA_HISTORY_KINDS).optional()`; `parseIdeasQuery` refuses it unless
  `status=history` (`"kind: only with status=history"`). The where:
  `{ OR: [{ status: "EXPIRED" }, { status: { in: [...IDEA_EXPIRABLE] }, validUntil: { lte: now } }] }`, the same reading
  as `ideaView`'s `expired` and the history filter's second branch.
- `PAGED_PARAMS` gets `signal` and `kind` through `NARROW_HELP`'s keys (automatic).
- Facets: unchanged. No counts for product fit or expired in the menu; the bulk preview (Phase 5) gives the count when
  it matters, and one-click presets with counts are Q12.
- Indexes: none added. Measure first: `EXPLAIN ANALYZE` each tier query and `liveFitIds` on 5,000 ideas a brand (DB test
  helper seeds them) and record the numbers in the route comment like the existing ones. Add an index only if a page
  passes 20 ms (2026-12-04 Phase 4 rule).
- Web (after the server merge and `sync:shared`):
  - `idea-list.tsx` Sort select: "Best first" → `fit` and becomes the drawer's default (Q2). The current `best` stays
    as "Scout's ranking" (no number shown: the score stays an internal key, 2026-12-04 decision; Q2 also asks
    whether to keep it in the menu). `DEFAULT_DRAWER_FILTER.sort = "fit"`.
    `ideasPageUrl` already puts any non-`best` sort in the URL.
  - `cleanIdeasFilter` keeps `signal` and `kind` (only known values; `kind` only with `status: "history"`); a saved
    filter from before falls back cleanly.
  - `NarrowMenu`: a checkbox "Strong product fit only" (`signal`) and, on the History tab, a radio group "Show: All /
    Window passed" (`kind`). `narrowCount` counts both.
  - Tab switch away from History drops `kind` (as `overlooked` is dropped off To review).
- Failure modes: Scout rewriting a NEW idea's score or a product being archived mid-paging moves an idea between
  tiers or pages; the list de-duplicates (`mergeIdeaPages`) and a Scout run restarts the pages, as today. An archived
  product drops an idea out of the fit tier and out of `signal=product_fit` on the next read, consistent with its chip.
- Tests:
  - Server unit: `parseIdeasQuery` (`sort=fit`, cursor with `t`, `t` out of range, fit cursor with `sort=best` → 400,
    `kind` without history → 400, bad `signal` → 400).
  - Server DB, Docker `sma-testdb:55432` only (fresh `sma_test_scoutux`, dropped after): `fit` paging over 150 ideas
    across all six tiers with no duplicates or gaps and the advice/fit order held; `signal=product_fit` equals the rows
    whose `signals` include `product_fit` (archived product, another brand's product id, no products); `kind=expired`
    equals the rows the card reads as expired (EXPIRED, and SHORTLISTED with a passed `validUntil`); never another
    brand's rows.
  - Web node: `cleanIdeasFilter` (fit kept, kind dropped off History, unknown signal dropped); `ideasPageUrl` with the
    new params; `narrowCount`.

## Phase 4: review mode (web only; uses Phase 3's sort if merged, works without it)

Files: new `web/components/agents/drawer/idea-review.tsx`, `idea-list.tsx`, `idea-actions.ts` (pure helpers),
`idea-card.tsx` (props only), `web/components/workspace/use-ideas-pages.ts` (one additive return field:
`nextCursor`, the last loaded page's, which the hook computes today but doesn't return; the Ideas panel ignores it).

- Entry: a "Review ideas (151)" button in the toolbar, shown on a tab with ideas when the person has `content.create`.
  It opens the current tab, filters and sort, starting at Q5 (default: the focused card, else the first).
- Layout: inside the drawer body, in place of the list. The list stays mounted but `hidden` (the `hidden` attribute),
  so `useIdeasPages`, its loaded pages and the scroll offset survive. The sticky bottom bar stays mounted:
  `PlanWithAgents` must not unmount (its open workflow dialog would close).
- The queue:
  - On entry, review snapshots the loaded `items` (ids and rows) from the current position, and its own `cursor` =
    the list's last `nextCursor`. It does not reuse `useIdeasPages.loadMore()`: every page loaded there would make
    each later action refetch the whole tail (`tailAction`), so 150 decisions would cost far more reads.
  - Keyset cursors survive removals, so review fetches further pages itself: `request(ideasPageUrl(base, filter,
    cursor))`. It prefetches when 3 ideas remain, appending only ids it doesn't hold.
  - Rows are refreshed from the list's `items` when they are there (a later poll), kept from the snapshot otherwise.
    A Scout run's `setTail(null)` can't pull the shown idea away.
  - Pure helpers in `idea-actions.ts`: `reviewQueue` (append dedupe), `reviewNext(queue, index, decided)`,
    `reviewProgress(...)`.
- The idea: the shared `IdeaCard` with additive props `mode="review"` (renders a `<div>` root instead of `<li>`, open
  details by default, title as an `<h3 tabIndex={-1}>` focus target) and `onAction` routed to review's handler.
  Translate and More work as in the list.
- Actions:
  - Shortlist, Dismiss, Snooze (menu: Tomorrow / Next week / Pick a date) go through `act` from `idea-list.tsx`, with
    three additive changes:
    - it returns the server's `changed`;
    - it takes an optional `expect`;
    - it takes an optional row. Today it returns early when the id isn't in `itemsNow.current`, which would make the
      ideas review fetched itself undecidable. With a row given, it uses that row (for `hide`, the Undo snapshot and
      `before`).
    The list keeps calling `act(id, body)` as now.
  - Review always sends `expect: row.status`. Someone else's decision since the snapshot comes back as a 409: review
    says "Someone changed this idea meanwhile" in its status line and moves on without counting it as decided.
  - On success: the idea counts as decided, review moves to the next idea, focus goes to its `<h3>` (the clicked
    button is gone), and the live region announces it.
  - Planned and held ideas met in the queue show their status and "Next".
  - Dismiss reason: none in review (one key, one decision); the reason stays in the list's Dismiss and bulk (Q7).
- Undo the last decision:
  - An "Undo" button in review's header, enabled after a decision, and the key U (Q6). It runs the existing
    `undo(did, changed, before)` (`undoSteps` + `runUndo`) for the last decision only, then puts that idea back as the
    current one and focuses it.
  - Only one level (the last); earlier decisions keep their own toasts' Undo for the toast's life.
  - Undo of a decision someone else changed afterwards: `runUndo` reports it (existing `undoMissText`) and review
    stays on the current idea.
- Keys, on review's container only (never `document`): `reviewKey(e, onTarget)` in `idea-actions.ts`, the same guards
  as `listKey` (fields, buttons, menus, IME, modifiers), active when focus is on the container or the title. Map:
  - Right: next, without deciding (skip);
  - Left: previous;
  - S: shortlist;
  - D: dismiss;
  - Z: open the Snooze menu (`keyDecision`, as the list);
  - U: undo;
  - Escape: leave review. It calls `preventDefault()` so the peek doesn't close; an open Snooze menu takes Escape
    first, as now.
  - The hint line: "Keys: ← → move · S shortlist · Z snooze · D dismiss · U undo · Esc back to list".
- Progress:
  - "12 of 151" above the card: `position = index + 1`; the denominator is the tab's `total` at entry, fixed (Q3).
  - A second muted line "8 decided · 3 skipped".
  - If the server's total grows during review (a Scout run), a note says "4 new ideas arrived: they're at the end of
    the list". New ideas are not inserted into the queue.
  - Live region: `role="status"` (polite) announces "Idea 12 of 151: <title>" on each move and "Shortlisted" or
    "Dismissed" on a decision.
- End: after the last idea, "You've been through all 151: 120 decided, 31 skipped." with "Back to the list" (focused)
  and, when skipped > 0, "Review the skipped ones". Empty tab: the button isn't shown.
- Leaving (Escape, "Back to list", end screen):
  - The list's `hidden` comes off and the scroll offset of `[data-peek-body]` saved on entry is restored.
  - Focus goes to the card of the idea review was on, if it is still in the list. Else to the next card after it in
    the list's order, else the Review button. The card is `scrollIntoView({ block: "nearest" })` (`auto` under reduced
    motion). Q4 asks whether "same spot" means the entry position or the last reviewed idea; the default is the last
    reviewed idea.
  - Decided ideas are already hidden from the list by `act`'s `hide`.
- Phones (390): the card scrolls inside the drawer and the decision buttons sit in a sticky bottom row, each
  `min-h-11`, full-width thirds. The list's bottom bar is not hidden by review: `wantBar` raises it when 1 to 5 free
  shortlisted ideas make Plan possible, and `barShown` keeps it once shown, so shortlisting in review will bring it up.
  The bar stays mounted (`PlanWithAgents`), and review's action row sits directly above it (`bottom:
  var(--ideas-bar-h)`, the variable from Phase 1). At 390 the bar plus the action row take about 120 px; the browser
  check confirms the card keeps at least half the drawer's height. If it doesn't, the bar collapses to its Plan
  button alone while review is open (a `compact` prop on the bar's wrapper, not an unmount).
- Reduced motion: the move to the next idea is instant (no slide) under `motion-reduce`; otherwise a 150 ms opacity
  fade, never a transform on the whole drawer.
- Failure modes:
  - A failed PATCH (not 409): the error shows, the idea stays current, nothing counts.
  - Next page fetch fails: "Couldn't load more ideas. Try again" with Retry; the reviewed ones stand.
  - Filters can't change during review (the toolbar is hidden).
  - The poll and another person's decisions: the `expect` 409 above.
  - A sweep moving the idea (a snooze waking or a window passing) is another status change: the same 409.
- Ceiling: the queue holds every row reviewed (ids and rows in memory, a few hundred KB at thousands); the DOM holds one
  card. Page fetches are 20 at a time; at 5,000 ideas that is 250 requests over a whole session, one per 20 decisions.
- Tests:
  - Node: `reviewKey` (each key, ignored in a field, with a modifier, while composing; Z → snooze menu; U → undo);
    `reviewQueue` dedupe and append; `reviewNext` after decide, skip and undo; `reviewProgress` text and the "new ideas
    arrived" note.
  - jsdom: Escape leaves review and the peek's `onClose` is not called; focus lands on the next idea's heading after a
    decision; on leaving, focus is on the reviewed idea's card and the scroll offset is restored; a 409 with `expect`
    moves on and says so.

## Phase 5: bulk on a filter (server, then web)

Server files: `server/content/idea-lifecycle.ts`, `server/content/opportunity-list.ts`, new route
`app/api/v1/workspaces/[workspaceId]/brands/[brandId]/opportunities/bulk-filter/route.ts`, `shared/ideas.ts`.

- One where for the list and the write. Extract from `listIdeas` an exported `ideasListWhere(scope, query, at,
  productOk, liveIds)` (status set + platforms + narrowing + the sort's own where). `listIdeas` uses it, so its
  behaviour doesn't change; bulk on a filter uses it too. The count in the confirm is computed from that where plus
  the action's own predicate, never from the list's `total`:
  - status in `IDEA_ACTION_FROM[action]` and not already in the target (a snooze excepted, as now);
  - for a revive (shortlist, restore, snooze), `liveIdea(now)`;
  - no hold for a NEW or SHORTLISTED idea (`notHeld`).
  
  Example: "Dismiss all expired" on History counts the expired ones, not the dismissed ones already there.
- `applyIdeaAction` refactor, behaviour-preserving for its two callers (the PATCH and bulk routes):
  - Its transaction body becomes `applyIdeaActionTx(tx, scope, ids, act, now, holding, snoozedUntil)`.
  - The locked select gains `ORDER BY id`. Two people pressing the same group button lock in the same order instead
    of deadlocking; the existing callers benefit too.
  - It also reads `"snoozedUntil", "dismissReason"`, so `changed[]` carries them (the contract's additive fields).
  - `applyIdeaAction` keeps its signature and `IDEA_BULK_MAX` check.
- `applyIdeaActionToFilter(scope, query, act, { preview, expectCount }, now)`:
  1. Snooze end and `holding` resolved before the transaction, as now.
  2. Preview: `count({ where: AND[listWhere, actionWhere] })` → `{ count, max: IDEA_FILTER_BULK_MAX }`. No writes.
  3. Write: in one `prisma.$transaction` with `{ timeout: 15_000 }` (Prisma's default is 5 s; measure 500 rows in the
     DB test and keep the default if far under):
     - `tx.opportunity.findMany({ where: AND[listWhere, actionWhere], select: { id: true, status: true }, orderBy:
       { id: "asc" }, take: max + 1 })`;
     - more than `max` → 422 with `count`;
     - `ids.length !== expectCount` → 409 `{ detail: "The group changed", count }`;
     - else `applyIdeaActionTx(...)` with the same ids and a new optional `expectStatus: Map<id, status>` (the status
       each row had in that select), audit metadata `{ ..., bulk: true, byFilter: true }`.
  4. The core does NOT by itself refuse a row that left the group between the select and its lock. Under the lock it
     only checks the action's from-statuses, so if someone dismisses the group in between, "Shortlist all" would
     shortlist those rows (DISMISSED → SHORTLISTED is legal). So `applyIdeaActionTx` takes `expectStatus` (the
     per-row form of today's single `expect`, with the same rule that a row already in the action's target counts as
     done): any locked row whose status differs from the one selected and isn't the target → 409 "The group changed"
     naming those ids, nothing changed, the web re-previews. The per-row `updateMany` predicate
     repeats it (`status: from` already does, since `from` is the locked status, which must equal the selected one).
     The bulk and PATCH routes don't pass it, so they behave as today.
  5. All or none (Q11 offers skip-and-report instead).
- Route: `POST opportunities/bulk-filter`.
  - Gate `content.create`; rate limit `ideas-bulk-filter`, 10 a minute a person.
  - Body zod: `filter` validated by building `URLSearchParams` from it and calling `parseIdeasQuery`, so the list and
    the write can't drift; `cursor`, `limit` and `facets` are refused here. Then `IdeaAction`, `preview?: true`,
    `expectCount?: number` (required without `preview`).
  - Errors as `actionProblem` plus `count`.
- Racing the sweep: the sweep's batches lock with `FOR UPDATE SKIP LOCKED`, so rows this request holds are left for
  the next day's sweep. A row the sweep moved before this request locked it is refused (status changed) → 409 → the web
  re-previews with the new count. That covers both the status check (`expectStatus`) and, for a revive, the window
  check. The lists read windows and snoozes live, so nothing shows wrong meanwhile.
- Web:
  - An "All n matching…" menu in the count row, shown when the person has `content.create` and the tab has ideas.
  - Items per tab follow the bulk bar's rules (no Shortlist on Shortlisted, no Snooze on History, Back to review off
    To review, Dismiss, Archive), each labelled with the action.
  - Choosing one sends `preview` and opens an inline `role="alertdialog"` confirm (the bulk bar's existing confirm
    pattern), focus on its primary button. The confirm names the action, the count and the group in words from
    the filter: "Dismiss all 12 ideas in History · Window passed?". It shows "This can be undone for a few seconds" when
    `changed` will be undoable.
  - Dismiss shows the optional reason field, as the bulk bar does.
  - Apply sends `expectCount`. A 409 with `count` updates the confirm in place: "The group changed: now 13. Dismiss
    all 13?". A 422 says "More than 500 match: narrow the filters".
  - After success: `hide(changed ids)` for the loaded ones, `refresh()`, the toast with Undo.
  - Undo:
    - `undoSteps` reads `snoozedUntil`/`dismissReason` from `changed[]` when `before` lacks the row (a new optional
      parameter: rows not loaded);
    - each step is chunked to `IDEA_BULK_MAX` ids, as `chunkSteps(steps, max)` in `idea-actions.ts`;
    - 500 rows is at most 5 requests per step group and at most ~12 in all, under the bulk route's 30/min;
    - not atomic across chunks, which is said exactly as Undo says today.
  - The shortcuts the owner named come from Phase 3's filters plus this menu:
    - "Dismiss all 12 expired" = History tab · Window passed · All 12 matching → Dismiss (or Archive, Q11b);
    - "Shortlist all with strong product fit" = To review · Strong product fit only · All n matching → Shortlist.
    
    Q12 asks whether to add one-click presets for these two.
- Failure modes:
  - A count of 0: the menu items are disabled with "No ideas here can take this".
  - Two people at once on the same group: one wins. The other either selected after the first committed (its rows are
    in the target now, so they're not in its select: `expectCount` mismatch → 409 with the new count), or selected
    before and waited on the lock. In that case the core sees each row already in the target and counts it as done:
    `ok` with `changed: []` (or fewer than `expectCount`). The web treats a `changed` shorter than `expectCount` as
    "Someone else got there first: n of 12 changed" and refreshes. A row someone moved to any other status is a
    409 (`expectStatus`).
  - A Scout run between preview and apply changes the count → re-preview.
  - A retried request after success: the rows are in the target, the count is 0 ≠ `expectCount` → 409 with count 0
    → the confirm says "Nothing left to change".
- Ceiling: `IDEA_FILTER_BULK_MAX` rows per request, one transaction, `max` row locks and audit rows. Past it the person
  narrows the filter (or runs it again on what's left). The upgrade: a background job per filter with progress (not
  built).
- Tests:
  - Server unit: the route body (filter through `parseIdeasQuery`, cursor refused, `expectCount` required without
    preview).
  - Server DB (Docker `sma-testdb:55432`):
    - preview count equals the rows the write changes, for each action on each tab with filters combined;
    - a held NEW idea and a past-window idea for a revive are excluded from both;
    - an `expectCount` mismatch → 409 with the count and nothing changed;
    - more than max → 422 and nothing changed;
    - another brand's ideas are never counted or changed;
    - audit rows carry `byFilter`;
    - `changed[]` carries `snoozedUntil`/`dismissReason`;
    - two concurrent requests on the same group: no deadlock; one wins; the other gets a count 409 or `changed`
      shorter than `expectCount`;
    - a row moved out of the group between the select and the lock (e.g. dismissed while "Shortlist all" runs: the
      test pauses after the select): 409 naming it, nothing changed, the dismissed row stays dismissed;
    - `settleIdeas` running during a held transaction skips the locked rows and catches them next run.
    - `applyIdeaAction` behaviour unchanged (the existing `idea-lifecycle.db.test.ts` passes untouched).
  - Web node: `chunkSteps`; `undoSteps` with values from `changed[]`; the confirm text per action and group;
    `filterGroupText(filter)`.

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
- Logo chips are `aria-pressed` toggles with the platform's name and count in their label, not just a logo.
- Reduced motion: no smooth scrolls or slides under `prefers-reduced-motion`.
- 44 px: every new button, chip, toggle and line action on coarse pointers.

## Browser checks (each phase, before merge)

- Local stack only: server pointed at Docker `sma-testdb:55432` (never Neon: EC2 shares it), ~150 seeded ideas over
  every status, some with live and archived products, some past their window, two platforms or more.
- 1440 and 390 px, keyboard only, and touch emulation at 390. Do not run `next build` while `next dev` runs.
- Per phase:
  - Phase 1: scroll to the end; 151 loaded with the count gone; Jump to top clear of the bulk bar; offline mid-scroll
    shows the button's error.
  - Phase 2: the compact line on one row at 390; the chips and the menu agree.
  - Phase 3: the order by tier; a fit cursor across tiers.
  - Phase 4: a full review by keys only; Escape back to the same card; undo.
  - Phase 5: "Dismiss all expired" with a second tab deciding one in between (the 409 re-count).

## Phases and suggested order

Each phase merges on its own (server first where it has a server part, then `sync:shared` and web). Each gets the
four-lens review on its plan slice before Task 1 and again before merge (owner rule).

| # | Phase | Repos | Depends on |
|---|---|---|---|
| 0 | Web test tooling (jsdom, testing-library, include .tsx, observer stub) | web | approved deps; Q17 for the third (`@testing-library/dom`) |
| 1 | Load on scroll, Jump to top, count bar | web | 0 for its jsdom tests |
| 2 | Compact view, logo chips | web | — |
| 3 | Best first (`sort=fit`), `signal=product_fit`, `kind=expired` | server → web | — |
| 4 | Review mode | web | 1 (shares the list's state); better after 3 (the order it walks) |
| 5 | Bulk on a filter | server → web | 3 (its filters make the named groups) |

Smallest risk first: 1 and 2 are web-only and independent (they can be built in parallel; merge serially). 3 is the
first server change. 4 is the biggest web change. 5 is last: it is the only one that writes many rows.

## Questions for the owner (each with a recommendation; nothing below is decided)

1. Best first: which comes first, Scout's advice or product fit? Recommended: advice first (Recommended → hold → skip),
   product fit first within each. That way a "skip" idea with a product never outranks a recommended one.
2. Default sort in the drawer: the new Best first, or keep today's order (Scout's own ranking)? And keep "Scout's
   ranking" as a choice?
   Recommended: Best first as the default; keep the score order as "Scout's ranking" in the menu.
3. Review progress "12 of 151": the denominator fixed at entry, or live (shrinking as others decide, growing after a
   Scout run)? Recommended: fixed at entry, with a note when new ideas arrive.
4. Leaving review returns "to the same spot": the card where you entered, or the last idea you reviewed? Recommended:
   the last idea reviewed (or the next one still in the list).
5. Review order and start: the list's current order from the focused card, or from the top? Or Scout-recommended
   first whatever the sort? Recommended: the list's current sort and filters, from the focused card (else the top).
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
      Recommended: all or none, as the bulk bar.
    - b. For expired ideas, Dismiss or Archive? Dismiss tells Scout "not wanted" (negative feedback); Archive is
      neutral, and an expired idea mostly just ran out of time. Recommended: offer both, and name Archive first on
      History · Window passed.
    - c. The cap per request: 500? Recommended: 500.
    - d. Undo after a bulk on a filter: offered as for the bulk bar (chunked, not atomic)? Recommended: yes.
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
17. Web test deps: `@testing-library/react` v16 needs `@testing-library/dom` as a peer, a third dev dependency beyond
    the two approved (jsdom, @testing-library/react). Add it, or skip the DOM tests and pin the wiring from source
    (as `tests/drawer-focus.test.ts` does) plus browser checks? Recommended: add it (dev only, needed for the review
    mode focus tests).
