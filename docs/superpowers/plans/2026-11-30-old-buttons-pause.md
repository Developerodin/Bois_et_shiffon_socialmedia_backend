# Old web buttons go through the workflow's pauses

Parent plans: `2026-11-27-product-aware-content-workflow.md` (owner answer 2, confirmed 17:22: one approval after each
agent, for web-started work) and `2026-11-30-workflow-phase-3.md` (the wizard, the review screens, the card).
Branch `old-buttons-pause` in server and web (worktrees `Desktop\sma-pause\{server,web}`). Not merged.

## Every web caller that starts Planner / Brief writer / Creator, and what it does after this change
| Caller | Today | After |
| --- | --- | --- |
| Ideas panel "Plan posts" (`content-panels.tsx` IdeasPanel) | Planner, chain on: plans every shortlisted idea and runs straight to approval | Opens the wizard (`PlanWithAgents`), source `web-ideas`, the shortlisted ideas preselected (≤ 5) → Planner → REVIEW_PLAN → … |
| Scout drawer "Plan" (`drawer/scout-outputs.tsx`) | Shortlists the selected ideas, then Planner, chain on | Opens the wizard with the selected ideas (≤ 5), else the shortlisted, preselected; no shortlisting first |
| Strip / next-action banner "Run the chain" (`agent-workflow-strip.tsx`) | Brief writer or Creator, chain on, 5 credits | Starts a workflow at the Brief writer (new `start: "brief"`, below) and opens its dialog |
| Planner's Run / Run again: agent drawer, Overview AgentView and agent list, agents board tile, chat's Start (all `startRun`) | No body → the runs route defaults the Planner to chain on | `startRun` sends `{ input: { chain: false } }` for the Planner: it plans and stops; its posts then show as "waiting for a brief" and go on through the banner's workflow |
| Brief / Creator / Quality / Scout Run (`startRun`), a post's Next step (`content-panels.tsx` NextStep, body `{}`), Quality's Rewrite (`itemId`) | One agent, one batch, no chain | Unchanged: single-agent runs never chain, so nothing runs past them without a person |
| Every `PlanWithAgents` (toolbar, calendar empty state, /social, the banner's Plan selected ideas / Create with agents) | Workflow | Unchanged |

Not changed (owner): the runs route's Planner default (`runInput`: chain on), which the phone's Generate calendar and the
monthly automation rely on; LinkedIn/X stay out of planning; Planner/Scout pricing.

## Server: a workflow that starts at the Brief writer (`start: "brief"`)
Contract (additive): `StartWorkflowRequest.start` + `"brief"`, `WORKFLOW_SOURCES` + `"web-chain"`; `targets` may be
empty only for `start: "brief"`.
- **Refused with it:** ideaIds, productIds, campaignId, schedule, targets, a product mode other than `catalogue` (the
  Brief writer treats `none`/`scout` as brand-only and would strip these posts' products).
- **Claims** the brand's waiting posts that belong to no workflow (not studio; PLANNED with no version, or BRIEF_READY),
  oldest date first, at most `MAX_WORKFLOW_POSTS` (30), with a conditional `updateMany` (`workflowId: null`), so two
  starts never share a post. ponytail: a brand with more waiting posts continues the rest with the next press.
- `targets` stored = the claimed posts' channels (first account on each), for the scope line only (only Scout and the
  Planner read targets, and neither runs in this workflow).
- **Posts waiting for a brief:** the Brief writer starts paid (5 credits, `workflow:<id>:brief`, as the button charged
  as a manual run), chain on, then stops at REVIEW_BRIEFS as in any workflow. **Only briefed posts:** the workflow is
  stored at REVIEW_BRIEFS with no run and no charge (open question: the old button charged 5 for the Creator).
- **Refused while** a Brief writer or Creator run without a workflow is queued or running (409): its last write doesn't
  check `workflowId`, so it could brief a claimed post behind the workflow's back. ponytail: a plain run starting in the
  instant between this check and the claim can still do it; the workflow then shows Needs attention.
- **Nothing to claim:** 409, no row. **Refused start** (credits, daily limit): the posts are released, then the row
  deleted (`ContentItem.workflowId` has no relation, so nothing else would clean it).
- **Cancel** releases its unwritten posts (`workflowId` back to null) instead of cancelling them: they existed before
  the workflow. **Retry** of Scout or the Planner is refused for it.

## Web
- `PlanWithAgents` gains `ideaIds?` (preset ideas, shown even if not shortlisted) and `source?` (`web-ideas`).
- IdeasPanel and ScoutOutputs: their Planner start, RunWatch and "Posts planned…" banners go; the button opens the
  wizard; copy says the plan waits for your review. `plannerChainBody` and its test go (no caller left).
- Strip: "Write the briefs" (with the Brief writer's price) when posts wait for a brief, else "Review the briefs" (no
  price); opens the new workflow's dialog. `NEXT_NOTE.chain` / `.plan` describe the pauses.
- Workflow panel: no Planner dot for a `brief` start; its cancelled note says the posts went back to the calendar.

## Tests
Server DB (`tests/db/content-workflow.db.test.ts`, throwaway `sma_pause`): claim + paid Brief writer + REVIEW_BRIEFS;
briefed-only → REVIEW_BRIEFS with no run, approve → Creator; refusals (extra fields, plain run going, nothing waiting);
two starts claim disjoint posts; cancel releases; Planner retry refused; another brand's posts never claimed.
Web unit: `startRun` body for the Planner; wizard presets are thin props (tsc + build + browser check).

## Four-lens review of this plan (before Task 1)
**Correctness**
- Claimed posts must leave the strip's queues (they carry `workflowId`, which `workflowCounts` already excludes), so
  the banner turns into the workflow's gate instead of offering a second start.
- Briefed-only start: the Brief writer would throw NothingToDo and never set REVIEW_BRIEFS → no run, gate stored.
- A Planner retry would charge and plan shortlisted ideas into a workflow that never planned → refused.
- Cancel must not cancel posts that pre-date the workflow → released.
- Planner `chain: false` from the web: its posts become the banner's "waiting for a brief", so nothing is stranded.
**Security / tenant isolation**
- The client sends no post ids; the claim filters by workspace + brand + `workflowId: null`. Routes and permissions
  unchanged (`agents.run` to start, plan required). Release and cancel are scoped by `workflowId` + brand.
**Performance**
- One `findMany` (≤ 30 ids) + one `updateMany` + one `groupBy` for targets at start; one active-run count. No polling added.
**Maintainability**
- One more `start` value on the existing workflow path (no parallel endpoint); the wizard reused with two props; the
  only new copy is on the buttons that changed. Ceilings named where they live (30 posts, the check-then-claim gap).

## Four-lens review of the finished diff
**Correctness**
- Fixed: the Ideas panel and Scout's drawer mounted the wizard only while ideas were shortlisted. The Planner marks its
  ideas PLANNED, so the open workflow dialog would have unmounted just as the plan was ready. Both now keep it mounted
  (button disabled when nothing is left to plan).
- Nit (Phase 3, not changed): the card's own "Plan selected ideas" / "Create with agents" sit in the next-action
  switch, so their dialog closes when the next action changes; the card then shows the gate's Review button.
- Nit: retrying the Brief writer in a briefed-only "brief" start answers "Approve the plan first" (nothing to retry anyway).
- Nit: `NextAction.chain.agent` is no longer read by the card (kept: pure, tested).
**Security / tenant isolation**: claim, release and cancel are scoped by workspace + brand (+ workflowId); the client
sends no post ids; routes and permissions unchanged.
**Performance**: one capped claim per start, no new polling.
**Maintainability**: one more `start` value on the existing path; the wizard reused with three optional props.
