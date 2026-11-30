# Workflow Phase 6 (calendar items): product and stage filters, card labels, wizard presets, /social row action

Parent plan: `2026-11-27-product-aware-content-workflow.md` (§3(b) item 3, §4, the Phase 6 row, the owner answers) and the
brief §7.1–7.2. Branches: `calendar-phase-6` in server and web (worktrees `Desktop\sma-cal\{server,web}`), off main
(server 8668a94, web 158df1f). Not merged, not pushed. Out of scope here: the /social workflow status component
(Phase 7), a campaign step in the wizard, the CSV export's filters, a week view (the calendar has List and Month only).

## Server
1. **GIN index** on `ContentItem.productIds`: `@@index([productIds], type: Gin)` in the schema; migration
   `20261130500000_content_product_ids_gin` holds one statement, `CREATE INDEX CONCURRENTLY IF NOT EXISTS ... USING GIN`.
   Alone in its file, Postgres runs it outside a transaction block (Prisma sends the file as one script; two statements
   would become one implicit transaction, which CONCURRENTLY refuses). Writes keep going while it builds. No client
   change (an index), so no `prisma generate`.
2. **`GET content?product=a,b`** (`server/content/product-filter.ts`, a few lines in the route):
   - ≤ 10 ids, id-shaped, else 400. Each is read in the workspace + brand (archived too: a post may name one);
     foreign or unknown ids are dropped. None left → `items: []` (never the unfiltered list).
   - A picked product stands for its variant group (`groupKey`: same source and `/products/<handle>`), because a post
     stores its group's representative id, not always the row the person picked. The filter is
     `productIds && <the group's ids>` (Prisma `hasSome`), on both halves of the window and on `?from&to`; not on `?id=`.
   - The answer echoes `filterProducts: [{id, name, imageUrl, sku}]` (the picked ones that are the brand's), so the web
     names the filter after a reload.
3. **Labels:** each item gets `products: [{id, name}]` (names via `productName`, one read of the brand's rows by the
   ids on the page, skipped when no row names a product; ids not in the brand are left out).

## Web
4. **`CalendarFilter.product?: string[]` and `stage?: PostStage`**, URL `cf_product=a,b` and `cf_stage=…`; empty arrays
   normalise to absent; the other filters unchanged. `filterItems` also tests both (so stale data or an older server that
   ignores `product` still filters right).
5. **`postStage(item)`** (lib/agent-workflow.ts, one pure function over every ContentStatus, the same tests as
   `stageQueue`/`isBlocked`): publish issue, BLOCKED or a blocker draft → attention; PLANNED → planned; BRIEF_READY →
   brief; DRAFT_REVIEW → check; AWAITING_APPROVAL → awaiting; APPROVED; SCHEDULED; PUBLISHED/REVIEWED → published;
   REJECTED/CANCELLED → none. `workflowCounts` and `stageQueue` are unchanged.
6. **Reads:** the panel keeps its shared unfiltered read (empty state, options, channel counts); with a product filter
   the rows shown come from `content?product=` (and the month's `?from&to&product=`).
7. **Filters UI:** "Stage" select beside Status; "Product" button opening the existing `ProductPicker` (server-paged)
   in a small dialog, ≤ 5 products; chips' names from `filterProducts`.
8. **Cards:** the agent stage text where an agent is next ("Waiting for a brief", "Waiting for a draft", "Waiting for
   the quality check") added to the existing status words, never a second badge; the product name ("Oak chair", "+1")
   in the list row's detail line, the day rows' meta, and the month card's top line and tooltip (no new row: the
   month's card heights feed `dayCards`).
9. **Wizard presets** (`PlanWithAgents`): `date` (clamped to tomorrow…+60 days), `campaign {id, name}` (read-only
   line on the Start step with ×, sent as `campaignId`), `connectionId` (preselects that destination when it is a
   connected row). One helper sets the initial state and the reset on open. A controlled mode (`open`/`onOpenChange`)
   lets the calendar's day popover and agenda open it outside the popover (which unmounts on an outside press).
10. **Entry points:** the toolbar's Generate with agents gets the campaign filter and, on a channel calendar whose
    network has exactly one working account, that account. A day in Month (popover/agenda) from tomorrow to +60 days
    offers "Generate with agents" next to New post. `MonthGrid` gets an additive `dayAction` prop.
11. **/social rows:** "Create posts with AI" in each plannable row's connection cell (`preselectedChannels(row.filter)`
    non-empty: not LinkedIn, X or YouTube while PLANNER_HAND_CHANNELS is off), agents.run only; one controlled wizard
    for the page.

## Four-lens review of this plan (before Task 1)
**Correctness**
- Variant ids: a plain `hasSome(picked)` would miss posts that store a sibling variant's id → expand to the group.
- Empty array filter (`[]` is truthy): normalised away in parse, `set()` and the count.
- The list's empty-state branch returns before the toolbar: kept on the unfiltered read, so a product filter with no
  match shows "No posts match these filters" with Clear, not "Nothing planned yet".
- The wizard's open-reset overwrote `from`: presets go through one helper used by both.
- An ended or archived campaign preset: the server accepts any campaign of the brand, and the Planner plans only
  campaigns live in the window, so the line says the agents plan "for" it; nothing breaks.
**Security / tenant isolation**
- Product ids read with `workspaceId + brandId`; dropped otherwise; the group expansion reads within the brand only; the
  item query keeps its brand scope. A foreign id can't widen the list (empty answer). `filterProducts` names only the
  brand's own products. Campaign and connection presets are re-checked by `startWorkflow` (unchanged). The row action
  shows only with agents.run (the wizard already returns null without it).
**Performance**
- `productIds && $1` uses the GIN index (bitmap) and ANDs with the brand indexes; the window's caps (200/500) stay.
- Expansion: one read of the picked rows + one OR read for their handles (≤ 10 groups). Labels: one PK read per list
  answer, skipped when no item names a product. The shared 6 s poll is unchanged; a filtered read is one more URL
  polled only while the filter is on.
- CONCURRENTLY: no write lock while it builds. Failure mode: a failed build leaves an INVALID index that IF NOT EXISTS
  would skip → recovery in the merge notes (drop it concurrently, mark the migration rolled back, deploy again).
**Maintainability**
- One stage function, one preset helper, one picker (made to take the few fields it shows), the route edit a few lines
  (parsing and reads in their own file: the fix branch edits the same route's Zod messages).

## Split (2026-11-30, coordinator)
This branch does items 1–8 (server filter, GIN index, labels, the web filters and the cards). Items 9–11 (the wizard's
presets, the day action and the /social row action) moved to `calendar-presets` (`Desktop\sma-cal2`).

## Four-lens review of the finished diff
**Correctness**
- Found and fixed: while a product filter's list loaded, the panel fell back to its skeleton, which unmounted the
  product dialog mid-pick; and the dialog sat at a different place in the list, "no match" and Month trees, so it
  remounted (closed) when the results went empty. Now the window's posts are filtered on the client until the
  server's list arrives (also the fallback if that read fails), and the dialog lives in the toolbar all views share.
- With a product filter on, Month's channel counts count that month's matching posts (Month reads the filtered range);
  the list's counts stay unfiltered. Left as is: the header says what it counts over.
- The month card's visible line shows the product, not the stage hint (no room in a 34 px card); the hint is in its
  tooltip and accessible name, the day popover's and agenda's rows, and the list rows. The tone edge carries the status.
**Security / tenant isolation**
- Every product id read is scoped by workspace + brand (picked rows, siblings, names). A foreign id gives an empty
  list. Names go only to roles that read the list (brand.read), who can read the catalogue anyway.
**Performance**
- `&&` uses the GIN index (EXPLAIN on a 100k-row sample: Bitmap Index Scan on the GIN index). The names read is one
  primary-key `IN` per list answer, skipped when no post names a product. The shared poll's URL is unchanged.
**Maintainability**
- One `postStage`/`stageHint`, one picker (now generic over the fields its chips show), parsing and reads in
  `server/content/product-filter.ts`; the route change is a few lines.
