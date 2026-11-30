# Workflow Phase 3: Create with agents, Scout in a workflow, review screens

Parent plan: `2026-11-27-product-aware-content-workflow.md` (§3, §4, the Phase 3 row in §5, §6 and the owner's answers).
Branches: `workflow-p3` in server and web (worktrees `Desktop\sma-p3\{server,web}`). Not merged, not pushed.

## What exists (Phase 2, merged)
- `ContentWorkflow` (statuses already include SCOUTING and REVIEW_IDEAS), `ContentItem.workflowId/connectionId`,
  `Opportunity.productIds/productReasons/workflowId` (columns exist, nothing writes them yet).
- `server/content/workflow.ts`: start (Planner only), status, cancel, retry, approve `plan`/`briefs`.
- Web: no client of `content-workflows` yet. "Plan with agents" (`components/agents/plan-with-agents.tsx`) starts the
  plain Planner chain from /social, the calendar, the channel calendar, the empty state and the workflow card.

**No migration is needed**: every column and enum value Phase 3 writes is already in the schema. Ideas of a workflow
are read by `brandId` + `workflowId` (a brand has hundreds of ideas at most; an index can come with Phase 7 if needed).

## Contract (`shared/contract/content-workflow.ts`, additive; `npm run sync:shared`, MOBILE_DIR = scratch)
- `WORKFLOW_PRODUCT_MODES` + `"scout"` (Scout recommends from the catalogue; an idea may have none: brand first).
- `WORKFLOW_STAGES` = `scout, planner, brief, creator, quality` (Scout first; idle in a Planner-start workflow).
- `StartWorkflowRequest.start: "scout" | "planner"`; `schedule?: { from: "YYYY-MM-DD", postsPerDestination: 1–10 }`.
  `start:"scout"` refuses `ideaIds`; `productMode:"scout"` needs `start:"scout"`.
- `WORKFLOW_GATES` + `"ideas"`. `PatchWorkflowRequest` approve ideas: `{ action:"approve", stage:"ideas",
  ideas: [{ id, productIds? }] }` (1–5 ideas).
- `WorkflowView.review?`: present only at a gate: the workflow's ideas (REVIEW_IDEAS) or posts (REVIEW_PLAN,
  REVIEW_BRIEFS), with the products they name (name, picture, SKU, price, stock).
- `MAX_WORKFLOW_POSTS = 30` (destinations × posts per destination).

## Server tasks (TDD: DB tests in `tests/db/content-workflow.db.test.ts` on the throwaway Postgres, unit where pure)
1. **Start with Scout.** `startWorkflow` with `start:"scout"`: row in SCOUTING, Scout charged (5 credits,
   refId `workflow:<id>:scout`) and started `{workflowId}` (trigger manual, prepaid). `startPlanner` becomes
   `startPaid(stage)` for both. A refused start deletes the row, as today.
2. **Scout in a workflow** (`scout.ts`, input `{workflowId?}` strict): reads the workflow (cancelled/gone → nothing
   to do); channels limited to the targets' channels; product candidates: manual → the locked live products; scout →
   `rankCandidates(catalogue, brand knowledge + live offers)` (≤ 15, in stock or unknown); none → no products. Output
   per idea `products: [{id, reason}]`; ids not in the candidates are dropped (unknown or foreign), ≤ 3 per idea.
   Writes ideas with `workflowId`, `productIds`, `productReasons {id: reason}`; an existing NEW idea with the same
   key is refreshed and claimed only if it has no workflow or this one. No idea of this workflow → NothingToDo
   (refunded). Done → status REVIEW_IDEAS (`updateMany … status not CANCELLED`). Never chains.
3. **REVIEW_IDEAS gate** (`approveStage("ideas", ideas)`), under the workflow lock: status must be REVIEW_IDEAS
   (a double click gets `repeated`); ideas must be this workflow's, not dismissed; products per idea checked by mode
   (manual ⊆ the workflow's products; scout: live products of the brand via `linkedProducts`; none: refused), ≤ 3.
   Writes each idea's `productIds`, the chosen ids into `input.ideaIds`, then charges and starts the Planner
   (refId `workflow:<id>:planner`), then status PLANNING. A refused charge (402) leaves it at REVIEW_IDEAS.
4. **Planner** uses each idea's `productIds` for its posts in a workflow (live ones; in manual mode only those in
   the locked set); none → manual: the first chosen (as today); scout/none: no product (brand post).
   `schedule`: plans from `max(tomorrow, from)` over 30 days, and at most `postsPerDestination` posts per destination
   (a destination = the connection, else the channel's network, else the channel: Instagram's formats on one account
   count together); extras dropped deterministically, the model told the limit.
5. **Brief writer**: a scout-mode post with no product is a brand post (never ranked against the catalogue).
6. **Status**: derived per stage by name (not `stages[0]`): Scout going → SCOUTING; Scout failed with no Planner →
   FAILED; Scout found nothing → NEEDS_ATTENTION. `retryStage("scout")` (paid, `:scout:<n>`) only before the ideas
   were approved; `retryStage("planner")` refused in a Scout workflow until the ideas are approved.
7. **Plain paths unchanged**: the daily and manual Scout `{}` as before; the plain Planner's fallback (top NEW
   RECOMMEND ideas) skips ideas that belong to a workflow, so it never plans ideas waiting for a person's review.
8. **Review payload** in `GET content-workflows/[id]` at a gate (≤ 30 posts / the workflow's ideas, one product read).

## Web tasks
9. **`lib/workflow.ts`** (pure, unit-tested): destinations from connections (one row per ACTIVE account per network;
   ERROR → "Needs reconnect", draft only; none → "Not connected", draft only; LinkedIn/X "Not planned by the agents
   yet" while `plannerHandChannels` is off), targets from the chosen rows (one account per network: picking a second
   Page replaces the first), the upper bound, the scope line ("3 products · Instagram + Facebook · 8 planned posts").
10. **Wizard** replaces the body of `PlanWithAgents` (same export and props, so every entry point keeps working):
    Destinations → Products (Brand posts / Choose products / Let Scout recommend; server-paged picker
    `products?page&q&limit`, debounced search, Load more, chips) → Ideas (Find fresh ideas with Scout / use the
    shortlisted ones, ≤ 5; Scout forced when Scout recommends products) → Schedule (start date, posts per
    destination; days follow each channel's rhythm) → Start (summary, prices: Scout now and Planner after approval,
    or Planner now; > 12 posts needs a tick). A fresh requestId per opened wizard.
11. **`WorkflowDialog`**: one workflow's progress and, at a gate, its review: ideas (decision, reason, channels,
    products with Scout's reasons, removable; Recommend preselected, Reject never preselected), the plan (date,
    channel, account, idea, products) or the briefs (key message, CTA, products). Approve or Cancel the batch. The
    wizard turns into it after Start.
12. **Workflow card**: the latest workflow (not cancelled) → scope line + its status; at a gate the next-action
    banner says "Your ideas/plan/briefs are ready for review" with Review (opens `WorkflowDialog`); otherwise Open.

## Out of scope (later phases)
Editing plan rows (channel/product per post, Phase 4), `connectionId` in auto-publish, Quality product rows, calendar
filters, timeline, Analyst loop, campaign select in the wizard, preferred days/times, mobile UI.

## Four-lens review of this plan (before Task 1)
**Correctness**
- `stages[0]` assumed the Planner: adding Scout at the front would silently break status → derive by name (task 6).
- A Scout workflow's Planner retried before approval would plan the shortlisted ideas instead → refused (task 6).
- The plain Planner's fallback would plan ideas waiting at REVIEW_IDEAS → excluded (task 7). A person who shortlists
  such an idea by hand and plans it first wins; the workflow's Planner then skips it ("already planned"), as today.
- Two workflows' Scouts finding the same title: the second skips an idea the first claimed (no stealing).
- Approve-ideas ordering: writes before the paid start; a refused charge leaves REVIEW_IDEAS and the writes are
  harmless (re-sent on the next approval).
- Brief writer would rank the catalogue for a scout-mode idea the person left without products → brand post (task 5).
**Security / tenant isolation**
- Every id in the approval is checked against the brand and the workflow (ideas by `workflowId` + `brandId`;
  products by `linkedProducts` scope; manual mode only the locked set). Scout's output ids are filtered to the
  candidates it was given, which were read in scope. Agent input carries only the workflow id (runs route already
  refuses a client `workflowId`). Review payload reads by `workflowId` + `brandId`.
- Permissions: start/approve/retry need `agents.run`, reads `agents.read` (unchanged routes).
**Performance**
- Scout reads the active catalogue once (the Brief writer's ponytail: ≤ 5,000 rows of a few columns).
- The review payload: one ideas or items query (≤ 30 rows) + one `linkedProducts`; only at a gate (not while polling
  a running workflow). The card reads the list (20 rows) once and one detail; polls only while it runs.
- The product picker pages server-side (20 per page), debounced.
**Maintainability**
- One wizard (the Phase 1 dialog's body replaced, not a second dialog); destinations and scope logic in one pure lib;
  `startPaid` shared by Scout and Planner; contract additive with optional fields so older clients keep working.
- Failure modes named where the shortcuts live (ponytail comments): Scout's 15 candidates; ideas read without an index.
