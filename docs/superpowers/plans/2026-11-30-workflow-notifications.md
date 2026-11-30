# Workflow notifications (stream A)

Persisted, event-based notices for content workflows, in the existing bell. Server branch `workflow-notifications`
off main 2fdbcf9; web branch `workflow-notifications` off 76276f0.

## Model

The existing `Notification` table, extended (migration `20261130600000_notification_workflow`, additive):

- `NotificationKind` gains `WORKFLOW` (not used in the migration that adds it).
- `workflowId String?` → `ContentWorkflow` (cascade: a workflow deleted on a refused start takes its notices), indexed.
- `data Json?`: what the notice says, fixed when it is written: `{ event, count, ready?, stage? }`.

One kind, many events: the bell groups unread notices by kind and business, and now also by workflow (NULL for every
other kind, so their groups don't change). A workflow's unread notices are one line, its newest, so stage completions
never stack up as separate lines.

## Events (all written on the server, from real state, never from a client timer)

| Event | When | Recipients | Text (web) | Action |
|---|---|---|---|---|
| started | not a notice | — | (the header activity indicator, stream C) | — |
| `ideas` | a run ends and the derived status is REVIEW_IDEAS | creator + brand.read/agents.read/agents.run holders | "N new content ideas are ready for review." | Review ideas |
| `plan` | … REVIEW_PLAN | same | "N posts have been planned across your selected channels." | Review plan |
| `briefs` | … REVIEW_BRIEFS (also a "brief" start that goes straight there) | same | "N briefs are ready for review." | Open briefs |
| `drafts` | … DONE (Creator and Quality finished; this is the workflow's completion) | creator + brand.read/agents.read/content.approve holders | "N drafts are ready for approval." | Review drafts |
| `blocked` | … NEEDS_ATTENTION with drafts Quality blocked | same as drafts | "N drafts need attention before approval." | Review issues |
| `failed` | … FAILED or NEEDS_ATTENTION with a stage whose latest run failed (any stage: the derived status says FAILED only for Scout and the Planner) | creator | "<Stage> couldn't finish." | Try again |
| `attention` | … NEEDS_ATTENTION otherwise (nothing found, rounds or AI allowance ran out) | creator | "It stopped before finishing. Open it to see what's left." | Open workflow |
| `cancelled` | cancelWorkflow moved it to CANCELLED | creator, unless they cancelled it | "<who> cancelled it." | Open workflow |

Precedence when the run ends in NEEDS_ATTENTION: failed > blocked > attention. DONE with nothing awaiting approval
(every post cancelled) is sent as `drafts` with count 0, worded "The workflow finished with no drafts to approve."
Each line also has a title (web): Ideas ready / Plan ready / Briefs ready / Drafts ready / Drafts need attention /
Workflow needs attention / Workflow step failed / Workflow cancelled.

Every notice links to `/calendar?workflow=<id>` (stream B opens WorkflowDialog from `workflow`), switching business first
when needed, and shows the workflow's scope line (lib/workflow `scopeLine` from its stored input) and its time.

## Where it is emitted

`notifyWorkflowSettled(scope, workflowId)` (server/notifications/workflow.ts): computes `workflowStatus`; if a run of
the workflow is still queued or running, or the status isn't one of the above, it does nothing. Called:

- by the engine after a workflow run is saved SUCCEEDED, and after onAgentRunFailure moves one to FAILED for good
  (`exhausted`, after its AgentEvent is written: workflowStatus tells "nothing to do" from a failure by that event's
  level). Also on the engine's "already finished" early returns (a job redelivered after a crash between the commit
  and the notice): the dedupe key makes a repeat a no-op. Dynamic import: no new import cycle. Never throws: a notice
  can't fail or retry a run.
- by startWorkflow when a "brief" start goes straight to REVIEW_BRIEFS (no run).
- `notifyWorkflowCancelled` by cancelWorkflow (new optional actorId; the route passes the caller) when it moved it.

## Dedupe (idempotency)

`dedupeKey` is unique already; `createMany({ skipDuplicates })`. Key:
`WORKFLOW:<userId>:<workflowId>:<event>:<episode>`, episode = the id of the workflow's newest AgentRun ("none" when it
has none; cancelled has no episode). Two parallel runs (a Creator round and a Quality round) that both end and both see
nothing going compute the same newest run, so the second write is a no-op. A job redelivered after the run ended calls it again
and writes nothing new. A retry (retryStage) or an approval creates a new run, so a later failure or
completion is a new episode and is told again. Polling never writes: GET routes don't call it.

Race reasoning: each finisher commits its own terminal status before reading; with two runs ending at once, the later
commit's read sees both ended, so at least one of them emits, and the shared key makes it at most one.

## Read side

- visibleNotificationsSql: a WORKFLOW notice is visible while the person holds brand.read and agents.read on its brand
  (what GET content-workflows/[id] needs), the brand not archived, the workflow in the same brand and workspace.
- list: joins the workflow (same brand and workspace) for its input; DTO gains `workflow: { id, event, count, ready?,
  stage?, actorName?, input }` (null for other kinds). The `actor` field carries the canceller.
- mark read: a bell group gains an optional `workflowId`, so reading one workflow's group doesn't read another's.

- Draft recipients need agents.read too (they open the workflow dialog); client reviewers and approve-only custom roles
  without it are not told (they still approve posts from the calendar as today). keyHolders with clients: true, the
  read rule's grant handling.
- The bell renders only with the web's `tasks` flag (top-bar.tsx, stream C's file, untouched); the /me/notifications
  routes aren't flag-gated. Merge-time decision whether the bell shows without `tasks`.

## Not done

- Browser push: not built (in-app only).
- Per-person notification settings: none exist for the bell (only the digest email's), so none to respect.
- Gate notices stay after someone approves; the link opens the live workflow, and the next notice supersedes the line.

## Failure modes

- Notice write fails (DB blip): logged; the run's result stands; the workflow dialog still shows the state.
- Recipients are fixed when written (as ads/SEO alerts); losing agents.read hides them at read time.
- Fan-out: per event, two keyHolders reads (three queries each) + one insert; ≤ ~8 events per workflow. Bell polling
  cost unchanged except one LEFT JOIN on ContentWorkflow by primary key for the ≤ 41 rows listed.
- Ceiling: one notice row per recipient; a brand with hundreds of approvers would want a role-level notice.

## Four-lens review (plan)

- Correctness: dedupe by newest-run episode (parallel finishers agree; retries are new episodes); notify after the
  terminal write and after the failure's event; early-return re-notify covers a crash window; failed classified from
  stages, not only the derived FAILED; "brief" start straight to REVIEW_BRIEFS covered in startWorkflow.
- Security: recipients from keyHolders on the workflow's own brand; the read rule rechecks brand.read + agents.read
  and a live brand at read time; the workflow join is fenced by brand and workspace; mark-read stays limited to the
  caller's own rows; text is built on the web from enum events and numbers, the scope line from stored ids/channels;
  the canceller's name goes through the existing personName/actor path.
- Performance: no writes on GET; polling count query only gains a column in the fenced subquery; list joins the
  workflow by primary key; fan-out ≤ 2 keyHolders reads per event.
- Maintainability: one kind + `data.event`, extending the existing table and dedupe; the web owns all wording; the deep
  link path is built on the web from `workflow.id`.
