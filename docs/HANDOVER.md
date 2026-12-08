# Handover: mobile app on the real backend, Posts to Photoshoot (end of day 2026-11-02)

Branch `ai-reels` (not pushed, not merged). Today moved the app's Figma screens from sample data to the real server,
one module at a time. Each module was given a review for correctness, security, performance and maintainability,
tested on the emulator, fixed, and committed.

## Phase 1: tasks, projects, notifications, search (2026-11-23)

Branch `phase-1` in server, web and mobile (from main: server 73cb793, web 07cfa07, mobile f94e058). Spec:
`docs/superpowers/specs/2026-11-23-phase-1-tasks-design.md`; plan: `docs/superpowers/plans/2026-11-23-phase-1-tasks.md`.
Ledger and task reports: `.superpowers/sdd/2026-11-23-phase-1-tasks/`.
**Not checked in a browser, and the DB-backed suite has never run** (see "Before go-live").

Words: in roles and permissions, "project" means a business (a Brand, as in "project role"); a "work project" (the
Projects page, `WorkProject`) is a group of tasks inside one business.

### What changed for people
- Tasks: a list and a board per brand, with filters and a Needs-action rule shared with Today. A task opens in a panel
  (side peek on the Overview, full page under Tasks): status actions, owner and reviewer, due day, checklist, comments,
  attachments (before/after screenshots), links to a post, report or project. Review cannot be skipped; the reviewer is
  frozen while a task is in review; a blocked task records who it waits on.
- Projects: work projects with milestones and a progress count; a name-only "New project" form (the only way to create
  one from the web).
- Website and SEO queues: tasks with an area; SEO tasks carry the findings' page URLs and can be closed by hand ("checked
  live") or cleared automatically when a later audit no longer shows the finding.
- Make a task on findings: a button on each audit finding (one task per finding, or one per page list). A second task on
  the same finding is refused with "close the older task first".
- Today groups, a bell (notifications, 90-day prune), search (Ctrl/Cmd+K, five kinds) and quick create ("+"), notes to
  tasks (paste notes, the AI proposes tasks, you confirm; free, capped). These five are Tasks 19 and 20.
- LinkedIn and X posts are written with their own limits (3,000 and 280 characters) and recorded as posted by hand
  (link optional). The Planner offers them only with `PLANNER_HAND_CHANNELS=on` (default off). Publishing to them is
  refused; there is no connection.

### Flag
`WEB_FEATURES=tasks`, or per workspace `WEB_FEATURE_WORKSPACES=tasks:<id>` (`web/lib/features.ts`). The server API ships
unflagged but permission-checked, so it is harmless with the web flag off.

### Migrations and deploy order
- `20261123052135_phase1_tasks`: `pg_trgm`, Task, work project, checklist, attachment, comment, notification tables,
  partial and trigram indexes, role keys.
- `20261123180000_phase1_channels`: LinkedIn and X channels.
- Order: server `prisma migrate deploy` first, then web. The phone labels for the new channels are on mobile `phase-1`
  (Task 1); they reach people only with the next phone build.

### Permissions
- New keys `tasks.read` and `tasks.manage` (project scope, group "tasks"; `shared/permissions.ts`).
- Defaults: `tasks.read` for owner, admin, project-admin, manager, creator, approver, viewer and client-reviewer.
  `tasks.manage` for owner, admin, project-admin, manager and creator; `tasks.all` for owner, admin and project-admin
  (2026-11-23: commercial-owner merged into manager, see the task-assignment plan). `member` has none. Custom PROJECT roles holding `content.create` get `tasks.read`.
- Notes to tasks needs `tasks.manage`. Search filters each kind by that kind's own list permission.

### Rulings that change behaviour
- Custom workspace-scope roles with `content.create` do not get `tasks.read`; give the key by hand.
- A due day is a calendar day in the brand's time zone; a brand without one counts in UTC.
- The person a task is blocked on may unblock it, as well as owner and managers.
- Editing a task's project re-checks owner and reviewer visibility; changing areas does not.
- `view=mine` returns posts only when no area filter, or the Content area, is set. Today groups sort by due day, then id.
- GET task detail includes checklist and attachments; comments have their own route. Staff comments are internal unless
  shared; the detail carries `clientVisible` and `viewerIsClient`.
- A positional finding that already has an open task returns 409 (`task.findingTaken`) rather than reusing an old task.
- The pagespeed clearing job does nothing when PageSpeed did not run in the audit.
- Screenshots upload through the existing stories upload flow (slot, PUT, verify).
- A new "tasks" nav entry sits in an unrendered "page" group, not "more".
- A reviewer swapped in on a task in review gets a REVIEW_REQUESTED notice.
- Final review rulings:
  - The Planner offers LinkedIn and X only when `PLANNER_HAND_CHANNELS=on` (default off), until the phone build with
    their labels is released. Cost: nobody gets them planned until it is turned on.
  - The audit clear never closes a task that has a reviewer (SYSTEM comment only, as for a task in review): reviewed
    tasks finish only by approval. Cost: reviewed SEO tasks need a manual approve after the audit clears.
  - PATCH `reviewerId: null` is refused (409 `task.reviewed`) on a task with an APPROVED or CHANGES_REQUESTED comment,
    which closes the cancel, reopen, mark done path around review. Cost: a manager picks another reviewer instead.
  - GET tasks/people is 403 for client reviewers; every task person carries `client`. Owner, blocked-on and
    project-owner pickers list staff only; the reviewer picker includes clients.

### Ceilings
- Daily checks run in the 05:00 UTC `system.daily-sweep`: brands west of UTC get daily notifications a day late. Fix:
  run hourly and fire each brand once its local day has started.
- Search is `ILIKE` ranked by trigram similarity, always limited to the open business; 3 to 100 characters (shorter
  answers empty); 5 results per kind; 30 requests/min per user. Ceiling: the trigram indexes span every brand, so common short queries scan other brands'
  matches before filtering; add `btree_gin` (brandId, title gin_trgm_ops) if search slows on large catalogues.
- Notes to tasks: 10/hour per user, 100/day per workspace. Batch create: 20 tasks. Task create, batch and comment:
  60/min per user each.
- Task list is keyset-paged; Today uses one count query.

### Before go-live
- Done 2026-11-23: `npm run test:db` on a Docker Postgres 17 (`docker run -d --name sma-testdb -e POSTGRES_PASSWORD=test
  -p 55432:5432 postgres:17-alpine`, then `TEST_DATABASE_URL=postgresql://postgres:test@localhost:55432/<db>`): every
  migration applies from empty; 10 files, 30 tests pass.
- Done 2026-11-23: browser pass (Playwright, seeded throwaway DB, `WEB_FEATURES=tasks`): project create and page, quick
  create, panel, start, checklist, comment, send for review, block with reason, every view, board, Ctrl+K search, Overview
  Today and Blockers, bell, and approval as the reviewer. Not covered: brand switch on a project page (the seed has one
  brand), screenshot upload (needs bucket CORS), notes to tasks (needs AI credits).
- Second four-lens review 2026-11-23 fixed: owner made their own reviewer while in review (409 `task.reviewerIsOwner`),
  month 00/13 dates crashing date checks (now 400).
- Merged to main 2026-11-23 (server 7bf4717, web 9e76bb7, mobile f843cdd); not pushed. Third four-lens review on main
  fixed: whoever sent a task for review can't approve it unless sole staff (409 `task.selfApproval`; closes hand the
  task away, name yourself reviewer, submit, approve), and the bell count no longer seq-scans Notification (measured
  38 ms → 0.08 ms at 1M rows). Known: the panel still shows Approve to the submitter (allowedActions doesn't know who
  submitted); the click answers with the refusal.
- Fourth four-lens review 2026-11-23 (evening) on main (server 1367941..69672c7, web fefbe27..a3b0252, mobile 1d113f1; not
  pushed). Owner decisions: the submitter hears approve / changes (TASK_APPROVED, TASK_CHANGES_REQUESTED, bell only:
  phone push exists only for reels); rechecks catch up a missed week, keyed by recheckOn; overdue fires once, then
  weekly, keyed by dueOn + week; unread bell notices group per kind and business (count, opens /tasks?view=…, marks
  the group read up to its newest); a staff reviewer's note is staff-only unless "Share with client"; both New project
  forms stay. Fixes: clearFindings locks each task and re-reads under the lock; post picker searches posts only under
  its own limit; Notification indexes (userId, workspaceId, createdAt desc, id desc), (taskId), (brandId, workspaceId);
  Approve hidden from the submitter; Send for review uses the unsaved reviewer;
  task list re-reads loaded pages on poll; caption limits in one shared map; editor blocks >5 hashtags only on
  Instagram (was every channel). Migration 20261124090000_phase1_review_fixes. Not browser-checked.
  Follow-up (62873f5): Approve is hidden from the submitter on list rows too (one audit read per page, in
  toTaskDtos); pin descriptions over 500 are a content-rule blocker (Pinterest itself takes 800; not checked at publish);
  Task ownerId/reviewerId/blockedOnId/createdById indexed. Migration applied to the Neon dev DB 2026-11-23. The phone
  app has no task approve screen, so shareWithClient needs nothing there.
- Storage bucket CORS must allow browser PUT for screenshot uploads.
- Set `PLANNER_HAND_CHANNELS=on` only after the phone build with the LinkedIn and X labels is released.

### Deferred minors
Task rules
- checkedLive is refused on IN_REVIEW though it changes no status.
- The submitForReview refusal says "in progress" though TODO is allowed too.
- No tests for block/unblock, or for allowedActions as owner and as manager.
- A missing reason returns 409, not 400. A missing `view` is a 400 (the web always sends one).

Server
- Legacy-enum workspace roles are not counted by the task people and visibility checks (as in setOwner).
- `isSoleStaff` reads outside the transaction; soleStaff and brandOwners each read memberships (a double read).
- Moving a task to another project fails if the stored blocked-on person left (unblock first).
- Any P2002 on project create reads as campaignTaken.
- Attachment purge removes the row before the file, so a crash can orphan a file. The same upload can be attached
  twice. An orphan PENDING upload waits for the daily purge.
- Checklist positions can tie (the order then falls back to id).
- addComment reads brandOwners on every POST. Create, patch and action responses do 3 extra reads; getTask does 2
  round trips.
- getTask signs attachment keys without a read-time brand filter (safe through the write-time check).
- The audit clear writes `auditEvent.createMany`, not taskAudit. A task in review or with a reviewer gets the same
  SYSTEM comment again from each later audit.
- Turning a project's client sharing off while a client reads it can race (one read may still show it).
- Overdue and re-check notices are still written for archived brands and departed owners (the bell hides archived
  brands).
- startScheduledAgents throwing skips the daily task steps.
- The per-user hourly note-to-tasks count is spent when the workspace cap refuses.
- Next migration: a Notification createdAt index, Notification.taskId and Task.auditReportId indexes. Today counts
  run one query per index.
- Maintainability: typed shared enums for DTO fields; one parse helper; rename isPostOverdue.
- DB tests: the finding tests depend on order and a fixed slug; the pagination DB test is shallow.

Web
- Finding buttons reset to "Make a task" after a reload (needs task ids in the report payload); the FindingTask key
  sits on the returned element, where it does nothing; Make a task also shows on GEO findings.
- Milestone reorder sends parallel PATCHes without rollback.
- The NOT_YOURS reason is a guess for any action missing from `task.actions`. The board dialog's sending flag is not
  reset when a write throws.
- No upload control for OTHER-role attachments.
- A usePeople hook; a dynamic import for the quick-create dialogs.

Phone and channels
- LinkedIn and X labels are not translated on the phone (CHANNEL_NAME); a plain-object lookup and a default tile.
- No hashtag-count check for X and LinkedIn.
- The refusal wording is the existing "can't be published automatically", not "no connection".

### Commits (base..head)
- Task 1: mobile f94e058..a4b7ded. Task 2: server 73cb793..6df7625, web 07cfa07..5416705, mobile ..80860cb.
- Tasks 3 to 14: server 6df7625..d14357e (task 3 ends 59af7d7, 4 cb2b00b, 5 cc2f53f, 6+7 18105f7, 8+9 d81d0aa,
  10+11 68549c5, 12 2271fb5, 13+14 d14357e).
- Task 22 (channels): server d14357e..a4de10d, web e54ea6e, mobile cce70ac. Client flags: server a4de10d..8c1b9cb,
  web a872053, mobile d39674e.
- Web: Task 15 fe16afd..7923ca2; 16+17 7923ca2..da7df89; 18+21 da7df89..b216a3e; 19 b216a3e..bd3f7f7; 20
  bd3f7f7..0104d4e.
- Final fixes: server d5c0af2..98b0c59, web 0104d4e..03013ea (shared sync c5465f5), mobile 0fb8198 (shared
  sync); anything later: see git log.

## Overview side peek (2026-11-20)

Branch `overview-peek` in web (server and mobile carry only the shared `ContextDocKind` list). Plan:
`docs/superpowers/plans/2026-11-20-overview-side-peek.md`. Task reports: `.superpowers/sdd/2026-11-20-overview-side-peek/`.
**Not checked in a browser.** There are no DOM tests; every behaviour below was read against the code and covered at the
pure-function level only (focus restore, the slide, the flash, the Recent menu and R need a hands-on pass first).

### What changed for people
- A post, document, agent or competitor now opens in a side peek over the right of the Overview. The board behind stays
  as it was (the Today panel no longer gets replaced). X or Esc closes it; a "Closed ..." toast offers Reopen (6 s).
- Buttons that point at a panel bring it into view: a collapsed panel is expanded and one not on the board is added
  (both saved), then the page scrolls to it and flashes it. No toast is involved.
- A **Recent** menu beside Layout lists the last 8 items opened here; R reopens the last closed one.
- Unsaved work is guarded per editor, so a post's caption and its release form each count and the person is asked once.
- Drag a panel's header onto the "Open in preview" box (top-right corner, shown only while dragging) or pick
  "Open in preview" in its ... menu: the panel opens in the side peek (`?peek=<panelId>`), the board unchanged. A
  previewed panel is left out of the board until the preview closes (layout not saved); not in Recent.
- Content calendar: List | Month switch (`cal.view.v1` per browser). Month reads its grid range with `GET content?from&to`
  (ISO instants, span <= 62 days, 500 rows, `truncated` when capped); past months poll slower. Closing a panel offers Undo.
  Ideas cards carry their next step (Plan into posts / Open post); the Ideas top bar is pinned.
- Every Overview panel has an X in its header (same as Hide panel; it comes back from Layout).
- The sidebar's "Your agents" can be reordered by dragging or Alt+Up/Down; the order is kept per browser
  (`nav.agentOrder.v1`, ids only, `lib/agent-order.ts`). Drag doesn't work on touch.

### URL rules (`lib/workspace-view.ts`)
- `?post=` and `?competitor=` match `^[A-Za-z0-9_-]{1,64}$`; `?agent=` matches `^[a-z][a-z0-9-]{0,39}$`; `?doc=` must be in
  `DOC_KINDS` (server `shared/context-docs.ts`); `runId` must match `RUN_ID_PATTERN` and only applies to an agent.
- Anything else is a bad link: it opens home and the URL is replaced at once (no history entry). When several item
  parameters are present, the first of post, doc, agent, competitor wins.
- A URL never sets `run`: a link, reload or Recent cannot start a paid run. Unknown agents are dropped once the list loads.
- A brand or workspace switch strips the item parameters after the person agrees to discard unsaved work.
- Sidebar `?panel=` is still an insert into the saved board, by choice (owner's request). Only that path can add a panel;
  every in-page button reveals.

### Recent storage (`lib/recent.ts`)
- localStorage key `recent:<workspaceId>:<brandId>:<userId>`; nothing is kept without a user id. Entries are
  `{kind, id, at}`, newest first, 8 at most, dropped after 30 days or when `at` is more than 1 min in the future.
- Reads are strict: entries are rebuilt, never spread, and each must parse through `parseViewParts`. Reads happen on menu
  open and on push, not in render. Re-opening the item already on top writes nothing.
- Titles come from data the Overview holds (shared content cache, docs, agents); competitor names are fetched only when
  the menu opens. "No longer available" covers documents, agents and competitors only, and only when the relevant list loaded
  and lacks it; a failed fetch purges nothing. Posts are never marked gone (the list is only the calendar window); the peek
  says so on a real 404. An item is recorded only once it has resolved (doc/agent in the loaded list, post/competitor loaded by its view).
- Sign-out removes every `recent:` key in the browser, and so does a session expiry (`redirectToLogin` and the login page
  on `?expired=1`; the middleware redirect for a missing cookie does not carry `expired`, sign-out already cleared it). A brand switch clears the last-closed item (so R and Reopen cannot
  carry it across). Reopen and R open by kind and id alone.

### Deferred
- **A3, two peeks side by side**: not built. Each peek is a narrow column over a board that is already two or three
  columns wide; two would hide the board, and the unsaved-guard and focus rules are per single peek. Revisit if people ask.
- Not built either: full pages for posts and documents; hover prefetch. (Competitors got its own page on 2026-11-26.)
- Minors: the peek shows a skeleton forever if the agents or docs fetch fails (no retry there); an item opened and edited
  during a brand-switch request is dropped without a new ask; during the 200 ms slide-out an agreed-to-discard editor's
  guard is off, but opening another item inside that window can ask again; picking the already-active brand leaves
  nothing to strip; a post outside the calendar window is titled "Post" in the peek header (its own h1 has the real title);
  the peek's views keep their own h1 under the header; import order in `workspace.tsx`; the reveal closure is untested
  (DOM); reveal before the saved layout loads.

## Phase 0: B&C quick wins (2026-11-20)

Merged to `main` in server, web and mobile on 2026-11-20 (not pushed). Plan: `docs/superpowers/plans/2026-11-20-phase-0-quick-wins.md`
(untracked, like the earlier ones). Commit ranges: server `78eaf75..248344a`, web `8ed684b..4eb38b9`, mobile `5c9ad7b..2700b63`.
Each task got a review and fix round, then a four-lens branch review and its fix wave
(`.superpowers/sdd/2026-11-20-phase-0-quick-wins/final-fix-report.md`). Phase 0 extends existing panels, so it needs
no feature flag. The work after the merge (a second review and the owner's answers) is in "Phase 0 follow-up" below.
**Next: the post-merge steps in "Deploy order" and "Phase 0 follow-up".**

### What shipped
1. **Calendar window.** `GET .../content` returns open posts plus anything updated in the last 30 days (two queries, open
   first, 200 rows in all). `?id=` opens one post of any age (404 if cancelled). Filters run in the browser.
2. **Post owner.** `ContentItem.ownerId` (migration `content_owner`, backfilled). Owner = who created the post or started
   the run, else unassigned. `POST content/:id` `{ action: "setOwner", userId | null }`; `GET content/owners` lists names
   (no emails) of people on the brand; the shell now carries the user's id.
3. **Calendar filters and "needs action"** (web): channel, status, campaign, owner (Anyone / Mine / Unassigned),
   needs action, with a "No posts match these filters" state and an owner label on each card. Blocked means work still
   needing action (finished posts are not blocked).
4. **Posted by hand.** `{ action: "postedByHand", url? }` records that someone posted an approved post themselves; the
   link is checked per channel and kept. Studio reels need the link; other posts do not. Story hand-posting also passes
   the product gate.
5. **Pinterest.** `pinLink` in the post body (up to 2000 chars); carried over when a Creator revises a pin.
6. **Writer examples.** The Creator's prompt gets up to three of the brand's best earlier captions, same channel only,
   loaded once per run, after the cached prompt divider, as labelled data.
7. **Client reviewer** role (migration `client_reviewer`): `brand.read`, `analytics.read`, `content.approve`,
   `content.download`. A send-back path for their review; the members list is trimmed to names and role names unless
   the caller has `project.members.manage`.
8. **New product post.** A "New post" dialog from a product; `POST content` takes an optional `requestId` (uuid) and a
   retry is answered before any rate limit is used.
9. **CSV.** `GET content/export?from&to` (calendar, `content.download`) and `GET audit-reports/export?kind=SEO|GEO`
   (`analytics.read`). Both rate limited (20 per hour per user); the calendar export is audited.
10. **Phone parity** (mobile): owner, filters, `?id=`, posted by hand, pinLink, goals from `CONTENT_GOALS`.

### The six decisions (owner can override)
1. A client reviewer's approval is enough, but **a client reviewer's approval never auto-publishes; staff approvals behave
   as before**. (`decide` itself never publishes for anyone; the content route skips `autoPublish` when the decision
   has `byClient`, and staff approvals still call it unless `noAutoPublish` or an override.) It is a normal `ApprovalDecision` with `byClient` set (stored at decision time); staff schedule or post
   it. Staff self-approval is unchanged (`hasOtherApprover` ignores
   people whose `content.approve` comes only from the system `client-reviewer` grant). Staff can always skip client review.
2. Client reviewer permissions as in item 7. They see posts, reports, products, campaigns, competitors and member names.
   Closed to them: customer inbox and Google reviews, connections, assistant chat and Translate, publishing, editing,
   commercial settings, member emails, workspace credit history.
3. Inbox access narrows: `inbox.read` goes to Owner, Admin, Project admin, Manager, Approver and custom roles holding
   `publish.execute` (closes A11 from the 2026-11-17 security review).
4. Calendar window, not server filters (ceiling 200 rows; the upgrade, from/to plus filter params, is named in the code comment).
5. No brand default owner.
6. Writer examples go after the cached prompt divider, same channel only (posts carry no language field).

### Deploy order
Server first, with migrations `20261120054624_content_owner`, `20261120060816_approval_brand_index`,
`20261120061605_client_reviewer`, `20261120070845_approval_by_client`; then web; then mobile. Clients tolerate the old
server (a missing `owner` reads as Unassigned, a missing `byClient` as staff). `npm run sync:shared` is already done in
all three repos.
- **Re-run the guarded `client_reviewer` steps by hand against production, only for workspaces missing the role.** A
  workspace created between `migrate deploy` and the switch to the new server gets the old catalog from the old server.
  Limit step 5 (the role insert) with `WHERE NOT EXISTS` on that workspace's `client-reviewer` role, so a role someone
  has since edited is not reset (the migration's own `ON CONFLICT DO UPDATE` would overwrite it). Steps 2 and 3 are
  guarded appends, but step 3 re-adds `content.download` to any role holding `publish.execute` or `content.approve`,
  including one where someone removed it on purpose; check before running it.
- **Assign the Client reviewer role only after the new server is live.** An old server reads a missing `byClient` as a
  staff approval, which can auto-publish.
- **Confirm the owner backfill on a production snapshot first:** compare the `content.create` audit rows with the posts
  whose `ownerId` was filled (`content_owner`); the counts were never compared (the dev DB is nearly empty).
- The `client_reviewer` migration was corrected in place after the branch review (step 4: `agents.read` only for custom
  roles holding `content.create` or `agents.run`, never the renamed role; step 1: the renamed slug carries the role id).
  It had only run on the dev database, whose recorded checksum was updated by hand; production runs the corrected file once.

### Access changes people will notice
- **Viewer, Creator and Commercial owner lose customer inbox and Google reviews** (`inbox.read`). The connections list now
  needs any of `inbox.read`, `publish.execute`, `integrations.manage` (`CONNECTIONS_READ`), so publishing roles still work.
- **Members without `members.read` lose the credit history** (`GET credits?history=1`). Old phone builds ask for it and
  get a 403 for those people until they update.
- **Custom roles holding `content.create` or `agents.run` gained `agents.read` through the migration**, so they keep the
  assistant chat and Translate (both spend credits; `agents.read` also opens the Agent log, runs and AI spend). Read-only
  custom roles did not. Tell the owner; revoke per role if unwanted.
- Roles with `publish.execute` or `content.approve` gained `content.download`.
- A custom role using the slug `client-reviewer` is renamed `client-reviewer-custom-<role id>` by the migration.

### Out of plan
Web `0d9d6a3`: the New campaign dialog scrolled sideways; fixed with `grid-cols-[minmax(0,1fr)]` on the dialog grid
(the new post dialog uses it too). It sits inside the Task 3 range; include it in the branch review.

### Not checked live
No browser (web screens only unit-tested), no emulator (mobile only typechecked), no live publish or hand-post against a
real channel, no real OpenAI run with writer examples. The caption query (`DISTINCT ON`) was only checked to parse and bind
on the empty dev DB (no versions, so no row data seen). The owner backfill row counts were never compared. Walk these
first: filters and the no-matches state, set owner, posted by hand, pin link, New post from a product, both CSV downloads
in Excel, a client reviewer login (what they see and cannot open), the phone calendar.

### Deferred minors
- Window: mobile Stories Posted tab loses stories finished more than 30 days ago; `ContentView` lookup not keyed by id
  (one stale frame); campaigns fetch has no cancel flag; a post late on day +7 drops off the phone Today agenda
  (`inNextWeek` is under 7x24h).
- Owner: the setOwner race is commented only.
- Hand-posting: a publishing or published post gets "Approve the post first"; Facebook `permalink.php`/`watch?v` and
  `pinterest.co.uk` links are refused (not stored).
- Pinterest: `pinLink` kept on non-pin channels; encoded href can exceed 2000.
- Examples: only 2 when the revised item is one of the 3; no test for missing version or empty caption.
- CSV: date-only `to=` excludes the last day; no truncated flag at 5,000 rows (ponytail comment at `MAX_ROWS`); undated
  posts not exported.
- Content list sort: two undated posts compare as `-Infinity - -Infinity = NaN`, which `||` treats as a tie and falls
  through to creation time. Keep the `||` (commented in `content/route.ts`).
- Phone: `me()` fetched per calendar mount with swallowed errors; the server's success text is not shown.

### Open question (answered)
- May a client reviewer send back an approved-but-unscheduled post? Answered 2026-11-20: only one they approved
  themselves. See "Phase 0 follow-up".

### Pre-existing cost to know about
The calendar poll (every 6 s) loads, for up to 200 items, every child row behind the nested `take: 1` includes (versions,
checks, decisions, publications). Not new, and the window keeps it at 200 items, but it is the first thing to fix if the
poll gets slow. Upgrade: Prisma `relationJoins`.

## Phase 0 follow-up (2026-11-20)

Branch `phase-0-followup` in server, web and mobile, from the merged Phase 0. Plan:
`docs/superpowers/plans/2026-11-20-phase-0-followup.md` (untracked). Ranges (after the second review's fixes): server `248344a..707a099` (this docs
commit on top), web `4eb38b9..141aa11`, mobile `2700b63..c2a77ed`. Ledger and reports:
`.superpowers/sdd/2026-11-20-phase-0-followup/` (`progress.md`, `task-*-report.md`, `track-*-report.md`). Not merged or
pushed when this was written.

### The owner's two answers
1. **Client send-back only on their own approval.** A client reviewer can send a post back to the writer only when the
   current approval is theirs (`approval.byClient` and the same user). A post the team or another client approved gets a
   409 "This post was approved by the team. Ask them to reopen it." Staff can still send back anything. Clients are also
   capped at 20 send-backs a day per brand (429); the per-person 30 an hour applies as before.
2. **Agent-finished toast.** The web shell toasts "<agent> finished" (green) or "<agent> needs a look" (amber, with the
   error) when a run ends, linking to `/?agent=<key>&runId=<id>`, where the agent log shows that run's events.

### What shipped
- **Route check hands back more.** `authorizeBrandRoute` returns `perms` and `clientReviewer` (read once); post detail,
  actions and `setOwner` reuse them instead of reading again. `isClientReviewer` was removed; `decide` takes a required
  `byClient`. The catalog-sync job payload is only `{ workspaceId, brandId }` (the route scope used to be passed whole).
- **One name rule** (`server/content/person-name.ts`): the trimmed name; else the email's local part, only for callers
  with `project.members.manage`; else "A team member". Never the whole email: managers reading an old stored name that
  is an email get its local part, never the address. It covers the post owner, the CSV Owner
  column, `content/owners`, decision `by` names, members for non-managers and story rights. Client reviewers are not
  offered as owners.
- **Story rights are hidden, not rewritten.** A story's asset-rights note and `frames[].rights` no longer reach people
  who can't see names (list, `?id=`, check results) or the Quality agent's prompt. **Stored story bodies keep their old
  names and emails in the database; they are hidden on every read.** New bodies store "A team member", not the email.
- **Hand-posted posts are dated when they went out:** `scheduledFor` is set to now (a planned date is lost).
- **Calendar and post views are cheaper:** the owner joins the item read (no separate owners query); the recent half of the list is ordered by
  `updatedAt desc` and can use the new index `ContentItem(brandId, updatedAt)` (migration
  `20261120082134_content_updated_index`). With 20,000 scratch rows the planner used it; the dev table has 5 rows.
- **Agents list** is a per-key `LATERAL ... LIMIT 1` query on `[brandId, agentKey, createdAt]` (same JSON shape). **`agent-events?runId=`** returns one run's
  events oldest first (up to 200; `after` and `limit` ignored; `runId` is `[A-Za-z0-9_-]{1,40}` or 400).
- **Web:** the shell agent watcher and toast; the agents request goes through the shared per-URL fetch, so the Overview,
  board, post panels and watcher make one request; view and URL parsing moved to `lib/workspace-view.ts`. Business
  context and story downloads are kept to the roles that can use them.
- **Phone:** the week ahead leaves published posts out; "channel not connected" shows only to people who can publish.

### Rulings
- Stored story bodies are never rewritten (no approval or hash risk; cost: old names stay in the database).
- Client send-back is limited to the client's own approval ("post he has approved"). If the owner meant any approved
  post, clients are refused on staff-approved ones.
- Hand-post always sets `scheduledFor` to now.
- Runs with nothing to do ("No ideas...", "Nothing to...") do not toast.
- Toasts are deduped across tabs by localStorage (last 50 run ids per workspace and brand), no leader election: two tabs
  in the same second can both toast. `GET /agents` sends only each agent's newest run, so a run followed within one poll
  by another can be missed.
- Two implementers ran in parallel by repo (server track, web/mobile track); the web coded against the `runId`
  contract before the server landed.
- The new index stays (EXPLAIN uses it at 20k rows).

### Post-merge steps
1. Run migrations in every environment (`npx prisma migrate deploy`), including `20261120082134_content_updated_index`.
   Then stop the server dev, run `npx prisma generate` (it hit EPERM because the running dev server holds the engine, so
   the client was not regenerated; only an index changed) and restart it.
2. Per environment: `npm run redact:story-checks` (dry run, prints counts), then `npm run redact:story-checks -- --apply`
   (optional `--workspace <id>`). It rewrites only passing "Asset rights" notes in story quality checks that contain
   `@`; it never writes story bodies. It logs one line per page, counts the checks it skipped (an email in the note but
   no story body to rebuild it from: look at those by hand) and, with `--apply`, writes one `story-checks.redacted`
   audit event per workspace (a failed audit write is logged, not thrown). When every database is done, delete the script, its npm script and
   `tests/redact-story-checks.test.ts`.
3. One-off DB grep for `@` in older story `QualityCheck` notes outside "Asset rights" (the script only handles that row).
4. The guarded `client_reviewer` re-run (only workspaces missing the role) and assigning the Client reviewer role only
   after the new server is live: see "Deploy order" above.

### Not checked live
No browser and no emulator were driven for this work (web and mobile were only unit-tested and typechecked). The toast
has not been seen on screen: placement, timing, the link into the agent's run and the two-tab case are unchecked.
Nothing was run against a real channel or OpenAI. Walk first: a client reviewer approving and then sending back (own and
staff-approved posts), names on the calendar and the CSV, a hand-posted post's date, the toast after a real agent run.

### Deferred minors
- Server: a refused client send-back can still spend a cap slot (the cap is spent before the per-person limit); the 409
  says "the team" even when another client approved; members GET for managers also returns a `client` flag.
- Names: owners numbering ("A team member (2)") shifts with membership and can differ from the list's plain
  "A team member"; a real display name containing `@` is treated as an email and hidden.
- Web and phone: Send back to clients can show on team-approved posts (the server answers 409 readably); the mobile
  `StoryFrame` type (`api/endpoints.ts`) still says confirmed rights are `{ kind, by, name }`.
- Left after the final review (2026-11-20): a refused send-back (per-person limit, AI allowance or in-transaction
  refusal) can still spend one client-cap slot; new story bodies store "A team member" even for viewers who are
  managers; a no-change story re-save may create a new version once stored names differ from re-resolved
  names (confirm when touched); `decide` with override still re-reads permissions via requirePermission (rare path).
- RunEvents shows at most 200 events and does not refresh mid-run (upgrade: page by `after`); the toast timer restarts
  after hover; the watcher takes its baseline only from an answer fetched after it mounted, so a run that ends in the
  first poll gap (up to 20 s) is not toasted.
- Redaction script: one-by-one updates (about 150 ms each); add a prefilter or batching if a table is very large.
- The Phase 0 minors above still stand.

## End of day 2026-11-19 — start here tomorrow

Everything below is committed on `main` in each repo (local only, no remotes, nothing pushed). Server, web and mobile
are each their own repo, side by side in `apps/`. Last commits: server `add2255`, web `8ed684b`, mobile `5c9ad7b`.
Checks at the end of the day: server 1,021 tests, web 375 tests, typecheck and lint clean, mobile typecheck clean.
Dev servers: server `npm run dev` on 3101, web `npm run dev` on 3100 (never run `next build` in web while dev runs:
both write `.next`; if a page shows "Internal Server Error", stop dev, delete `web/.next`, start again).

### What was done today (afternoon/evening)
- **Products pagination** (web + server): server pages `?page&limit&q&stock`, URL-synced table, native history, pages
  cached and neighbours prefetched, loading bar/spinner; one shared `components/ui/pagination.tsx` now also on the
  admin People, Workspaces and Activity lists. Stock filter follows `stockLabel` (0 + inStock true = in stock); `%`, `_`
  are literal in searches.
- **Speed**: `brandAccess` reads member, brand and grant in parallel (every brand route). Dev slowness is mostly
  ~150 ms per Neon round trip from India to eu-central-1; production runs in the database's region.
- **Espanda chat**: redesigned panel (greeting, page-aware starters, composer card, labelled replies), set in a card;
  the top bar now spans the page and the chat column. Chat reads the product catalogue (`catalogueSummary`,
  `findProducts`), knows the open page (saved per message), has an expand mode, keeps long threads on the prompt cache,
  and turns web search off once product data is in the conversation unless the person asks.
- **Overview**: SEO and GEO tiles show their scores; opening a draft document marks it reviewed (Overview click, or
  picking one on Business context; the default document shown there isn't).
- **Languages** (section below): team working language + post language, asked once before the first run, Settings →
  Languages, Translate on ideas and documents.
- **Housekeeping**: root-repo archive branches deleted (only `main` and `desktop-shell` left there); this account's
  workspace added to `UNLIMITED_CREDIT_WORKSPACES` in `server/.env` (local only; the old id in that list is probably a
  wiped workspace).

### Not verified yet (do these first)
1. Nothing from today was seen in a browser (Claude in Chrome was off) except through the owner's screenshots. Walk:
   Products paging (jump far, rows per page, back/forward), admin People/Workspaces/Activity pager, the chat panel
   (card, top bar, expand/collapse, Escape, starters per page), SEO/GEO tiles, opening a draft document.
2. No real OpenAI turn was run for the chat's product tools, the page note or Translate. Try on Products: "Explore my
   catalogue", "Analyse my pricing", "What's out of stock?"; then Translate on Opportunities and on a document.
3. Languages: on a business with no team language, press any Run → the dialog; Cancel starts nothing; Save and run
   starts it; Settings → Languages shows and changes both. Then run Opportunities and check ideas come out in the team
   language while post copy stays in the post language.

### Known gaps / left as notes
- Server-started runs (Research on brand creation, automations) and the welcome page don't ask the language question;
  they keep the old behaviour until a team language is set in Settings.
- Only English and French are offered (`shared/languages.ts`); adding one also needs the content features that read
  the post language (stories, Google replies) to handle it.
- Translations are cached in process memory only (lost on restart); no credits are charged, limits are per AI call.
- Plans for today's two features (untracked like the earlier ones): `docs/superpowers/plans/2026-11-19-chat-products-expand.md`,
  `docs/superpowers/plans/2026-11-19-languages.md`.
- Next feature after these checks, per the earlier plan: feature 4 (stories on the web).

## Languages: team working language, post language, Translate (2026-11-19)

On `main` in server, web and mobile (mobile only got the synced `shared/`). Plan with both four-lens rounds folded in:
`docs/superpowers/plans/2026-11-19-languages.md`.

- Two languages per business (`shared/languages.ts`, en / fr): the team working language (`preferences.workLanguage`)
  for what agents write for the team, and the post language (`locales[0]`, as before) for what customers read.
  `GET/PATCH …/brands/[brandId]/languages` (GET brand.read, PATCH context.edit, audited with the old values).
- Every agent call ends its system prompt with one language line (`languageLine`, engine.ts) once a team language is
  set; search questions count as customer-facing, so GEO still measures the market's searches. Changing a language
  resets that brand's OpenAI prompt cache once. Unset: prompts as before.
- Web: Settings → Languages; before the first run from the app (any Run, Research, Planner, chat Start) a dialog asks
  once; Cancel starts nothing; a failed save still runs and isn't asked again in that tab. Runs the server starts on its
  own (research on brand creation, automations) and the welcome page keep today's behaviour until a language is set.
- Translate (ideas, documents): `POST …/translate` by reference only (idea ids or a document version), light tier,
  12k characters per AI call, rate-limited per AI call (40 per person, 150 per workspace, per 10 min), in-process cache;
  shown as "Machine translation", never saved. The grader's injection-echo check skips `TRANSLATE_WORKFLOW` only.
- Not checked live: no browser and no real OpenAI run. Try: Settings → Languages; a first Run on a business without a
  team language; Translate on the Opportunities list and on a document.

## Chat: product access, page context, expand mode (2026-11-19)

On `main` in server, web and mobile (mobile only got the synced `shared/`). Plan with the four-lens amendments:
`docs/superpowers/plans/2026-11-19-chat-products-expand.md`. Plan lenses and final lenses both ran; fixes applied.

- Two read-only chat tools (`server/chat/tools.ts`), `brand.read`, scoped from the session: `catalogueSummary`
  (variants, stock in / out / unknown, price min / median / max per currency in SQL, top categories, last sync time
  only, never its error text) and `findProducts` (Products table's own search and stock filter, 10 rows by default,
  25 at most, columns + rows, links only when asked). Rows are variants. `CHAT_PROMPT_VERSION` is "3".
- The stock filter now follows `stockLabel` (moved to `shared/products.ts`): a count of 0 with inStock true is
  "in stock", in the chat and in the Products table filter alike.
- Page context: the web sends the open page's nav id; the server keeps it only if it is in `shared/chat-pages.ts`,
  saves it on the user message's metadata and turns it into a note on that message (`withPageNotes`). Not in the
  system prompt, so OpenAI's cached prefix survives page switches.
- Web: page-aware starters (Products: catalogue, pricing, out of stock), a "Context: <page>" chip, the panel as a card,
  and an expand button (wide view over a scrim; Escape or the scrim collapses; collapses on navigation).
- Not checked live: no browser (Claude in Chrome was off) and no chat turn run against OpenAI. Try on Products:
  "Explore my catalogue", "Analyse my pricing", "What's out of stock?", then expand and collapse.
- Follow-ups fixed the same day: the model reads 20–40 recent messages with a start that moves 20 at a time
  (`server/chat/turn.ts` historyWindow), so long threads keep hitting the prompt cache; `%`, `_` and `\` in a product
  search (chat and Products page) are literal characters; web search is switched off for a turn once product data is in
  what the model sees, unless the person's own message asks to search (prepareStep). Prompt version "4".

## Feature 3c: reels render, review and publish on the web (2026-11-19)

Branch `feature-3c-reels` in the server, web and mobile repos (not merged). Spec
`docs/superpowers/specs/2026-11-18-feature-3-reels-design.md`, sections 5 to 7. This finishes the reel page: a reel can
now be made, reviewed and published without the phone. Behind `WEB_FEATURES=reels`.

- **What was built.** **Make video** on the Storyboard (the page's one primary button, with the price from the server).
  A finished reel's Storyboard shows **Watch the video** instead. The **Video** step shows the render's progress, a
  sentence when it fails (X01) with **Try again**, **Edit storyboard** and, when the voice was deleted, **Change voice**,
  and **Review your reel** when it is done. The **Review** step has the video with captions on by default, the
  transcript, the quality checks, an editable caption and hashtags (with **Discard** while there are unsaved changes),
  **Download video** (which approves this version) and **Continue to Publish**. An unsaved caption holds Download and
  Continue to Publish ("Save or discard the caption first."). The **Publish** step reuses the Overview's release
  panel: Publish now, Schedule (with the time zone shown) and Cancel schedule. On an unapproved reel, Publish now
  approves and posts as one action (still with its confirm press). While the checks run, the Publish step links to
  Review ("See the checks"), where the wait runs. The reels home gets **Posted it? Add link** on an approved reel
  with no post link, for people who can publish. In the Overview, a studio reel's release panel asks for no video
  link, and its content view shows **Open in Reels** (only with the reels flag on) instead of the draft editor.
- **Web kit.** `ChecksList` (the Overview's quality check list, now shared) and the `PreviewFrame` captions props (see
  `docs/DESIGN_SYSTEM.md` section 7).
- **Paid buttons.** Make video and Try again use the shared paid press rules: the price shows from the server, a
  double click makes one render and one charge, and a 402 opens the paywall.
- **Server changes.**
  - `startRender` refuses with 409 `render.alreadyDone` when the version already has a video (unless `again`), and
    never reuses a refunded attempt's charge id.
  - The release state says when a reel was made in the studio (`requirements.studio`).
  - Caption edits on a studio reel keep the plan's hook and script from the scenes, and refuse more than 5 hashtags,
    a hashtag over 100 characters, or a caption over 2200. A lost version race has the code `draft.changed`.
  - The reel read carries `captions` (cues timed from the voice and clip lengths, in `server/reels/captions.ts`), and
    the download link carries the file name `reel-<8>.mp4`.
  - `captions` and `draft.changed` are in `shared/`, synced to web and mobile. `CAPTION_LIMITS` gains
    `hashtagLengthMax` (100); the reel plan, the studio-reel caption guard and the web Review all read their limits
    from it.
  - `autoPublish` skips studio reels, so approving one never books a post, whichever client approves it (the web
    and the phone also send `noAutoPublish`). Every phone build approves a reel only on its way to its own publish
    call, so none relied on the auto-booking.
  - These are additive for old phone builds. The one earlier change that was not is corrected in 3b below.

**Calls made**
- The failed reel card says "Didn't work" without "N credits back". The owner chose this on 2026-11-19; the spec
  (section 5.2) asked for it. The list has no credits for a reel; adding `render.credits` to it would bring it back.
- Captions use one cue per scene, not per sentence.
- The Review's checks wait stops after 10 minutes (the spec names no end). It then says "The checks are taking long."
  with **Check again** (people who can create) or **Read again**. Creators also get one quiet recheck at 90 s.
- The Review polls its own checks wait; the page's read does not wait for checks.
- The release state's `studio` flag is set in `releaseState`, not passed to `publishRequirements`.
- `ChecksList` comes from the Overview's Quality check section; the release panel has no checks list.
- "Change voice" on a deleted voice opens the Script & voice step, not the Voices sheet.
- The Overview hides the next-step prompt for studio reels too, not only the draft editor.
- The time zone line on the schedule input shows for posts as well as reels.
- The Review's primary button is **Continue to Publish**; Download and Save caption are outline.
- The Instagram line on the Publish step reads the connections list, since the release state lists only active
  accounts. It shows only when an account needs reconnecting. With no account at all, the release panel's own
  "Connect an account…" line says it.
- The Publish step doesn't poll the checks. While they run it links to Review, whose wait is bounded and has Check
  again; a second wait on Publish would be a second clock for one state.
- A Download with no answer or a server error reads the reel again before the button comes back (the approval may
  have gone through), as a refused one already did.
- Overview bundle: `reelHref` lives in `components/reels/href.ts` (no imports), so `/` and `/context` don't load
  `reel.ts`. First load `/` 214 to 210 kB, `/context` 172 to 168 kB.
- `/reels` home first load grew about 0.8 kB gzip (159 to 160 kB): the shared `reel.ts` chunk now carries the Review
  helpers. Splitting `reel.ts` would fix it with no behaviour change; not worth it for under 1 kB.
- Caption edits send only caption and hashtags. The phone's edit is unchanged.

**Copy written without a source, for the owner to approve** (desktop-only lines, not from the phone's `reels.json`)
- Review: "Transcript", "Make the video first. Download and Publish open once it's made.", "This reel can't be sent
  in its current state.", "Changes were asked for (see the history under Publish). Change the caption or the plan and
  it's checked again.", "This reel was rejected. Change the caption or the plan to send it through review again.",
  "Checking… usually under a minute", "The checks are taking long.", "Read again", "No checks for this version yet.",
  "Saving the caption runs the checks again.", "Hashtags (separated by spaces)", "Save caption", "Discard", "Save or
  discard the caption first.", "A reel takes at most 5 hashtags.", "The post is over 2200 characters. Shorten the
  caption or the hashtags.", "Wait for the download to start.", "Downloading approves this version.", "Couldn't start
  the download. Try again.", "Your role can't approve reels, so Download (which approves) isn't here.", "Continue to
  Publish". ("Already checking. The result will appear here." is the phone's `alreadyChecking`.)
- Video step: "No video yet.", "Go to the storyboard", "It's safe to leave this page.", "Review your reel", "Making it
  again costs … now; the last try cost …". ("Failed at" and "N reserved credits released" are the phone's
  `recovery.json`.)
- Storyboard: "Wait for the plan to finish saving."
- Publish: "Make the video first.", "See the checks", "Publishing approves draft vN first.", "Connect an account for
  Instagram to publish it.", "Instagram needs reconnecting.", "Your role can't publish reels. Someone who can publish
  will post it.", "Your role can't approve reels, so it can't publish this one.", "Time zone: …"
- Overview: "Made in Reels. Change its plan, video and caption there."
- Reels home: the Add link dialog's "Post link" field label. (The dialog's title and text and "Posted it? Add link"
  are the phone's `reels.json`.)

**Manual checks for the owner**
- [ ] Double-click Make video: one render, one charge.
- [ ] A finished reel's storyboard shows "Watch the video". A forced render call (`{ action: "render", version }` on
  that version) gets 409.
- [ ] A 402 on Make video and on Try again opens the paywall.
- [ ] The player and every Review control by keyboard. Captions are on by default and in step with the voice.
- [ ] A sixth hashtag is refused before sending.
- [ ] Download saves `reel-<8>.mp4` and the reel shows as approved.
- [ ] Publish now on an unapproved reel approves and posts as one action (its confirm press included). After a failed
  publish, the next press doesn't approve again.
- [ ] Type a caption on Review without saving: Download and Continue to Publish are held with "Save or discard the
  caption first."; Discard brings back the saved caption and hashtags.
- [ ] Open Publish while the checks run: "See the checks" opens Review, and Publish opens once the checks land.
- [ ] Approving a studio reel in the Overview doesn't book it by itself (the server skips auto-publish for studio
  reels too).
- [ ] Schedule shows the time zone. Cancel schedule works.
- [ ] 375 px: no horizontal scroll on Video, Review and Publish.
- [ ] A studio reel in the Overview: the release panel asks for no video link; the content view shows "Open in
  Reels" and no draft editor.
- [ ] "Posted it? Add link" on an approved reel with no post link (people who can publish).
- [ ] The Overview's Quality check section looks as before (it now uses `ChecksList`).

**Not checked live:** renders were never run (no provider credits). The Video step, X01 and the captions' timing
against a real video are unseen. No browser check was done on the new steps; the list above is the owner's.

**Known limits**
- Captions are on our preview only, not burned into the video (spec Q2b).
- Nobody is told a render ended once they leave the page (Q3).
- The failed reel card says "Didn't work" without its credits (the owner's choice).
- The Review's checks wait stops after 10 minutes.
- Viewers can still save the video from the player. The approval gate covers the approval act, not the file.
- A failed publish attempt in History shows the platform's own message, as for posts.
- A scheduled reel that comes due while the page is open isn't noticed until the page is read again.
- "Open in Reels" shows only with the reels flag on.
- `/reels/{id}` still has no `scripts/audit-ui.ts` entry (no fixture reel).

## Feature 3b: reels steps and voice on the web (2026-11-19)

Branch `feature-3b-reels` in the server and web repos (not merged). Spec
`docs/superpowers/specs/2026-11-18-feature-3-reels-design.md`, section 7. Make video, Video, Review and Publish are 3c.

- **What was built.** Three more steps on `/reels/{id}`. **Presenter**: pick a brand presenter or none, preview a
  template, and "Create a presenter". **Photos**: pick the photo for each scene, or move a photo to another scene;
  nothing changes until you save. **Script & voice**: edit each scene's text, pick the reel's voice, and give a scene
  its own take by recording in the browser or uploading a file. The **Voices sheet** lists the workspace's voices and
  the ElevenLabs library (search, filters, "More voices"), with samples. **Clone a voice** records a reading and
  makes a voice from it. Behind `WEB_FEATURES=reels`.
- **Web kit.** `AudioRecorder` and `VoiceRow` (see `docs/DESIGN_SYSTEM.md` section 7). The microphone is on only
  while recording; closing the dialog stops it and sends nothing.
- **Paid buttons.** Make a presenter, the template preview and Create the voice use the shared paid press rules: the
  price shows from the server, a repeat never charges twice, and a 402 opens the paywall.
- **Server changes** (additive, with one change for old phone builds: a fast clone retry now gets 409 `clone.stillMaking`). Error code `reel.changed`; `clone.stillMaking`; an
  optional `consentVersion` on clone; the recording bucket is keyed by scope; library previews are https only. A take
  on a web-made reel now works (Task 1, S9).

**Calls made**
- The spec's "Play take" on a saved scene is not built. The server keeps no playable link for a take, so the record
  dialog plays only the take it just sent.
- A FAILED presenter shows the spec's "Didn't work · N credits back", not the phone's "You weren't charged".
- A voice pick saves on **Use this voice**, not on the radio change. Web radios fire on every arrow key, so saving
  on change would save while someone is only looking.

**Copy written without a source, for the owner to approve** (desktop-only lines, not from the phone's `reels.json`)
- Presenter step: "Pick one of your brand's presenters to speak on camera, or keep the reel on your product.",
  "Presenter removed: pick another.", "Presenters not ready", "Plan a reel first: a presenter is added to a reel's script."
- Presenter dialog: "Give them a name and pick a few traits. The rest is chosen for you.", "Presenters are AI-made
  people. Reels with a presenter are labelled as made with AI.", "One presenter is made at a time."
- Photos step: "Pick the photo for each scene, or move a photo to another scene. Nothing changes until you save.",
  "The photo for each scene.", "Stand-in: this photo doesn't show what the scene talks about.", "The plan changed:
  pick the photos again.", "Plan a reel first: photos belong to its scenes."
- Script step: "Plan a reel first: the script belongs to its scenes.", "The plan changed: edit the script again.",
  "This reel's voice isn't available any more. Pick another.", "From the ElevenLabs library", "Uses the voice above",
  "Editing this text drops its recording.", "Save your script changes before recording."
- Voices sheet: "Listen to a sample, then pick the voice that reads your reel.", "Search voices (name, style…)",
  "No voices match these filters.", "You can listen to every library voice now. Reels can use them once our
  ElevenLabs plan is upgraded.", the delete dialog text "The voice is deleted for the whole workspace, at ElevenLabs
  too. Reels using it need another voice. This can't be undone.", "Withdraw consent and delete".
- Record dialog: "Your browser will ask to use the microphone. The recording is sent to us only to check it and make
  your voiceover.", "Or upload an audio file, up to 15 seconds", "Checking what we heard…", "We heard" / "We heard
  something different", "Nothing. Check your microphone and record again, a little closer.", "Keep it, and the
  scene's text becomes what you said, so approvers read what is spoken. Or record again.", "This scene isn't in the
  plan any more."
- Clone dialog: "Your browser will ask to use the microphone. The reading is sent to us only to make this voice, and
  isn't kept.", "Reading language", "Record again?" and "Your reading so far is replaced.", "That recording is too
  large.", "Still being made…".

**Manual checks for the owner**
- [ ] Record a take in Chrome, Firefox and Safari: accepted.
- [ ] Upload an M4A and a WebM: accepted. An Ogg or an MP3: the server's 400. A 20 s file: "Keep it under 15 seconds."
- [ ] Clone: the consent text matches the server's, and there is no upload.
- [ ] A 402 opens the paywall from Make a presenter, the template preview and Create the voice.
- [ ] Keyboard through every radio group, the recorder and the photo moves.
- [ ] Arrow through voices: nothing saves until **Use this voice**.
- [ ] 375 px: no horizontal scroll on each new step.
- [ ] Mic denied: the sentence says "Your browser blocked the microphone…", and "Or upload an audio file, up to 15 seconds" still works. No microphone: "…or upload a file instead."
- [ ] Close the record dialog during the permission prompt and mid-recording: the mic indicator goes off and no take is sent.
- [ ] A take on a web-made reel works.

**Not checked live:** Presenter, preview and clone were never run for real (no provider credits). Browser checks on
the new steps are the owner's list above.

**Known limits**
- ElevenLabs sample and library preview links (`storage.googleapis.com`, ElevenLabs) are outside the report-only CSP
  `media-src`. Enforcing the CSP needs those origins added.
- There is no `Permissions-Policy` header today. If one is added it must allow `microphone=(self)`.
- A take's audio can't be played back after the dialog closes (the server keeps no playable link).
- Clone challenges are capped at 20 an hour per person.
- "More voices" can render up to 50 pages with no virtual list.
- The photoshoot studio still has its own press code; it could adopt `usePaidPress`.

## Feature 3a: reels plan and storyboard on the web (2026-11-18)

Branch `feature-3a-reels` in the server, web and mobile repos (not merged). Plan:
`docs/superpowers/plans/2026-11-18-feature-3a-reels-plan-storyboard.md`; spec `docs/superpowers/specs/2026-11-18-feature-3-reels-design.md`.

- **What was built.** `/reels` (the home: plan a new reel from a prompt, an idea or a template; the brand's presenters
  and templates; "Your reels") and `/reels/{id}` (one reel: a steps rail, the plan chat, the storyboard with a preview
  and scene by scene view). Behind `WEB_FEATURES=reels`. The assistant on `/reels` is a drawer; on other pages it stays docked.
- **Shared contract.** `shared/reels.ts` in the server holds the reel idea shape, the chat message limit, the reel stage
  rule and the video model names. The web uses it; the phone mirrors it by hand (comments in `index.tsx`, `review.tsx`
  and `storyboard.tsx` under `src/app/reels/`).
- **Server changes** (additive). Planning and chat are safe to repeat: a message carries a request id, and a repeat
  gets the first answer back. A second message on a reel still being planned gets 409 `reel.stillPlanning`. The reel
  list and the single read carry what the web needs to build the rail.
- **Web kit.** `StepsRail` and `PreviewFrame` (see `docs/DESIGN_SYSTEM.md` section 7). The signed link cache and the
  "don't charge or send twice" press logic were lifted out of the photoshoot into shared files (`lib/presser.ts`);
  photoshoot behaves as before.
- **Planning on the web.** Plan creates one reel, and closing the tab mid-plan and reopening finds that one reel, not
  two. A message sent while the network dies keeps its request id, so sending again is one turn.

**Calls made**
- The in-flight marker lasts 150 s, not the spec's 6 minutes (owner approved 2026-11-18, for a quick recovery after a
  killed run). Route `maxDuration` is not enforced on the self-hosted api (`node server.js`), and a live turn
  (scriptwriter, a retry, director) can outlive the marker, so a second send can then run alongside it. That overlap is
  safe: each run drops only its own marker, and a repeat that loses the version race gets the turn already saved under
  its request id. It costs at most one extra scriptwriter run, counted against the 20 an hour, never a duplicate turn.
  The owner may want to revisit the ttl.
- Revise pressers live at module level per business, brand and reel, as in photoshoot, so a kept id survives leaving the page.
- Ideas are read once when the reels home mounts (and again after an idea is planned), not each time the dialog opens.

**Copy written without a source, for the owner to approve**
- The ideas dialog description: "Pick one and the plan starts from it."
- The two reels gate lines, shown on both reels pages (`components/reels/access.tsx`): "Reels belong to a business. Create or pick one from the
  sidebar, then its reels show here." and "Your role cannot see this business's reels. Ask a workspace admin for access."
- The template title fallback in `components/reels/home.tsx`: a template with no label shows its id as the title.

**Manual checks for the owner**
- [ ] Flag off: `/reels` and `/reels/{id}` are 404 and there is no nav entry.
- [ ] Plan from a prompt, from an idea and from a template.
- [ ] Open a phone-made reel on the web.
- [ ] Close the tab mid-plan and reopen: there is one reel.
- [ ] A phone and a tab send a message on one reel at once: one is told to wait, both see the reply, and the waiting tab keeps its text.
- [ ] Send, kill the network mid-stream, send again: one turn.
- [ ] Press Plan while offline: the offline line shows, no wait.
- [ ] A Viewer sees the list and the reel with no composer.
- [ ] No plan: a banner shows, and Plan opens the paywall.
- [ ] Keyboard through the rail, the chips and the templates.
- [ ] 375 px: no horizontal scroll.
- [ ] Switch business on `/reels/{id}`: "Couldn't load this reel", no loop.
- [ ] At 1440 px on `/reels` the assistant is a drawer: Tab never reaches it while closed; once open, its Close button, the scrim and Escape close it and focus returns to the toggle; it is docked on other pages.

**Not checked live:** nothing in 3a was seen in a browser or on the emulator (build, typecheck, lint and unit tests
only). No live plan was run (no provider credits). The drawer, the 375 px layout, the offline and two-tab cases, the
paywall banner and the slide animation between docked and undocked pages at wide widths are all unseen.

**Known limits**
- `/reels/{id}` has no `scripts/audit-ui.ts` entry because no fixture reel exists. Run the audit by hand against a real reel id.
- The rendered reel video carries no on-screen text, only the "Made with AI" mark. The web preview hides its text
  overlay while the video plays, so what the owner sees on the photo is not in the finished video.
- `listReels` has no studio index, so it gets slower as a brand's reel count grows. Add an index for it before a brand has thousands of reels.
- The signed link cache never evicts. One entry per reel seen in a tab; a tab left open for days grows slowly. Evict by age if it ever matters.
- The library page's inline gate is not moved onto `featureAccess`; only the reels pages use it. Move it when the library is next touched.

## Feature 2: photoshoot on the web (2026-11-18)

Branch `feature-2-photoshoot` in the server, web and mobile repos (not merged). Plan:
`docs/superpowers/plans/2026-11-18-feature-2-photoshoot.md`; spec `docs/superpowers/specs/2026-11-18-feature-2-photoshoot-design.md`.

- **What was built.** `/photoshoot` (the studio: product or fashion setup, one Generate button with its price, the
  shoot in progress, and "Past photoshoots" with an All / Product / Fashion filter) and `/photoshoot/[id]` (one shoot:
  large photo, four thumbnails, Compare original, Download, the staging summary, and Variation on finished shoots only).
  Behind `WEB_FEATURES=photoshoot`. The photo is chosen in the feature 1 `LibraryPicker`. The shoot's id is in the
  address (`/photoshoot?shoot=<id>&b=<business>`), so a reload keeps the card.
- **Shared contract.** `shared/photoshoot.ts` in the server holds the request shape, tiers, credit prices, ratios and the
  brief limit (600). The server's zod schema and the web read it; the phone's `SHOOT_TIERS` is built from it.
- **Server changes** (additive, except the first). Media upload now needs `content.create` instead of `publish.execute`.
  Each shot of a single shoot read carries a `downloadUrl` that saves as `photoshoot-<first 8 characters of the id>-<n>.jpg`; the list and the
  create answer do not sign download links. The list signs only the source and the first shot of each shoot (what a
  card shows); the other shots come with their key and no `url` (`Shoot.shots[].url` is optional in the shared type).
  The single read and the create answer sign every shot. Uploads are limited to 60 an hour per user.
- **Kit.** `SegmentedRadios` (the pill radio group; the library's `SourceSwitch` now wraps it) and `ChoiceCards` (see
  `docs/DESIGN_SYSTEM.md` section 7). `JobProgress` and `LibraryPicker` now have their consumer. `useJob` gained `stopOn`
  and `status`; `SIGNED_LINK_STALE_MS` (`lib/signed-links.ts`) is the one rule for when signed links are re-read.
- **Double-press guard.** Generate and Try again ignore the second click of a double-click and stay off for 1.5 s
  (`PRESS_COOLDOWN_MS` in `components/photoshoot/press.ts`) after a shoot starts, so a held Enter can't start a second,
  charged shoot. Variation stays off after it succeeds until the studio replaces the page.

**Calls made in the spec** (cost if wrong is one string or one condition each)
- Creators may spend credits on a shoot, same as the phone (owner answer to the feature 1 question).
- Failed shoots read "Your N credits are back. Try again, or pick another quality." (the phone's wording).
- Unlimited (test) workspaces show no price on Generate or Variation, as elsewhere.
- Generate, Try again and Variation stay disabled until the plan's prices have been read, so the price is on the button
  that spends it. If that read fails, the reason shows and "Read prices again" appears.
- A press whose outcome is unknown re-sends with the same request id, so a double click or a retry is one shoot and one
  charge. No answer or any 5xx keeps the id; a 4xx or a success starts a new one, and so does a changed request.
- Variation runs the same setup again and charges again; it is not offered on running or failed shoots.
- While "This shoot" runs, only it polls (5 s for 2 minutes, 10 s to 10 minutes, then 30 s); the list polls (10 s)
  only for other running shoots, and reads once more when "This shoot" ends so its card updates (once again 5 s later
  if that read fails). The shoot page polls
  on the same steps.
- A shoot the server never finishes is failed by the server after an hour; until then its poll keeps going.
- Switching business on `/photoshoot?shoot=...` shows an empty "This shoot", never a loop (404 and 403 stop polling).

**Manual checks for the owner**
- Flag off: `/photoshoot` is 404 and there is no nav entry.
- Double-click Generate: one shoot, one charge. The credits chip drops after Generate and rises after a refund.
- A 402 opens the paywall dialog.
- Custom scene with a blank brief: Generate is blocked, with text saying why.
- A Creator can upload in the picker. A Viewer sees a read-only studio.
- Keyboard through every radio group (arrows move, space selects). Enter on a radio card does not start a shoot.
- 375 px: no horizontal scroll, on the studio and on a shoot page.
- Switch business mid-shoot: no 404 loop. On `/photoshoot?shoot=...`, switching shows an empty "This shoot".
- Download saves a file (not opens a tab). Reload with `?shoot=` keeps the card.
- A new shoot appears in "Past photoshoots" at once.
- A page left open over an hour still shows its photos and downloads (links are re-read after 50 minutes).

**Not checked live:** no browser or emulator run of either page (build, typecheck, lint and unit tests only); a real
generation (no provider credits); the 402 dialog; the 60-an-hour upload 429 (and whether the phone handles an upload
429 well); the 60-photo 409; signed links after an hour; the feature 1 picker against real photos.

**Known limits**
- `/photoshoot/[id]` has no `scripts/audit-ui.ts` entry because no fixture shoot exists; the studio does (320 px and
  1280 px). Run the audit by hand against a real shoot id.
- Custom roles need `content.create` to upload photos. A custom role with `publish.execute` but not `content.create`
  now gets 403 on upload. The dev DB has no custom roles (wiped to admins on 2026-11-17); an admin adds the permission.
- Creators can fill the brand library (60 photos), and only `context.edit` can empty it.
- The upload limit (60 an hour per user) counts refused files too.
- An upload with no Content-Length (a chunked body) gets 411; over 4 MB gets 413. fetch with a FormData body sends the
  length, so the web and the phone are unaffected. The photoshoot start checks permission before it reads the body.
- The "don't charge twice" press rule lives in two places: web `components/photoshoot/press.ts` and the phone's
  `src/ui/photoshoot/start.ts`. Each has a comment pointing at the other; keep them in step. Both use the shared
  `shouldKeepRequestId` and `shootRequestKey` (`shared/photoshoot.ts`): no answer or any 5xx (JSON or a gateway page)
  keeps the id, a 4xx clears it. A 409 `request.idTaken` (the kept id's try was already refunded) is retried once,
  silently, with a new id, so the press after a refunded 500 works. After a press that kept its id the web reads the
  list and the balance again, and once more 15 s later (one timer per tab: a later unknown press replaces it); the
  phone does not (its results list reads again each time it is opened).
- The phone's option lists (`src/ui/photoshoot/options.ts`) are only type-checked against the shared contract, not
  built from it: a new shared value will not show on the phone by itself.
- Signed links last an hour; the web re-reads at 50 minutes. The source thumbnail in the setup is not re-read (preview only).
- Bundle: first-load JS is about 153 kB for `/photoshoot` and 148 kB for `/photoshoot/[id]` (shared 102 kB). Nothing
  checks bundle size; `check:bundle` only looks for secrets and Prisma in the output.
- Small things left: "Open full size" (a shot with no download link) may be blocked as a popup; Download gives no
  feedback while a stale shoot is re-read; a 403 on a shoot shows "Couldn't load" with Try again; a missing shoot returns
  HTTP 200 with the not-found page; the empty filter reads "No photoshoots yet."; focus is not moved to "This shoot" after
  Generate; the brief field lacks `aria-required`; each shoot read signs its links twice (2N presigns).
- Opening `/photoshoot?shoot=<finished id>` reads the list twice on load.
- A missing or flag-off page shows the 404 page with HTTP 200 (a soft 404). This was already the case before.
- The website copies the phone's English wording by hand (`components/photoshoot/labels.ts`, `shoot.ts`, from the
  phone's `photoshoot.json`); nothing checks the two match, so keep them in step.

## Feature 1: brand look and photo library on the web (2026-11-17)

Branch `feature-1-brand-library` in the server, web and mobile repos (not merged). Plan:
`docs/superpowers/plans/2026-11-17-feature-1-brand-library.md`.

- **What was built.** One `/library` page, labelled "Brand & photos": photo grid with add and remove, brand colours
  (colour dialog), tones, and a read-only logo. Behind `WEB_FEATURES=library`. `LibraryPicker` (`onUse(photo)`, `children`
  for feature text) is used by the photoshoot (feature 2); `putShared`/`sharedAt` in `use-job.ts` and live regions in `JobProgress`.
- **Shared contract.** `shared/brand-look.ts` in the server; the web uses it, mobile took only the copy (wording), not
  the module.

**Defaults taken for the owner questions** (owner said "yes start"; cost if wrong is renaming or moving one page)
- One page, "Brand & photos". Files over 4 MB are refused in the browser, before any request.
- Server permissions: add photo = `publish.execute` (feature 2 changed it to `content.create`, so Creators can upload); remove photo, colours and tones = `context.edit`.
- Logo is read-only; fonts, tagline and audience are not shown.
- Answered 2026-11-18: Creators may spend the workspace's credits on a photoshoot, as on the phone.

**Manual checks for the owner**
- Flag off: `/library` is 404 and there is no nav entry.
- Add 3 JPEGs. A HEIC file and a 6 MB file are refused with no network request.
- Remove a photo: focus lands on "Add photos". Refresh makes exactly one GET.
- Keyboard through the switch, grid, tones and colour dialog.
- 375 px: no horizontal scroll. Switch business: the page reloads that business's look and photos.
- A role without `context.edit`: remove, colours and tones are unavailable.

**Not checked live:** the 60-photo 409, signed links after an hour, the picker (until the photoshoot exists).

**Open minors (deferred)**
- Route `.max(5)` literal vs `MAX_COLORS`; `HUES`/`SHADES` not readonly; `brand-summary` import mid-file; no shade
  step < 0 test.
- 50-minute link staleness is only re-checked on render (documented ceiling); extra `pickUploads`/`paletteAfter` edge tests.
- `busyKey=""` magic value; Lock icon on the no-permission state; 16 px gap from empty live regions; focus moves on a
  failed remove.
- Tones Save enabled when re-picked back to the saved set; disabled Save shown to non-edit roles; an unchanged colour
  save sends a no-op (the phone does the same).
- Invented empty titles "No photos" / "No uploads" in the picker.
- Closed: the 0c minor "JobProgress needs a live role" (it has live regions; the photoshoot now renders it).

## Foundations 0c: website UI kit and accessibility (2026-11-17)

Branch `foundations-0c` in the server and web repos (not merged). Plan:
`docs/superpowers/plans/2026-11-17-foundations-0c-web-ui-kit.md`. Server commits `e224188..HEAD` (the subscription route
now also returns each action's price and `freeAgents`; additive), web `7ed2fef..HEAD`.

- **Kit.** `PageHeader`, `PageSection`, `StatusBadge` (one status-to-tone map in `lib/status.ts`), `JobProgress`,
  `CreditsChip` and `PaywallDialog` (now a real dialog), `PageSkeleton`; all in `docs/DESIGN_SYSTEM.md` §7. Settings,
  Products, Connections and the other pages use them.
- **Nav and shell.** Route names and groups from `lib/nav.ts` (`navFor`); page titles derived from it. Below 768 px the
  sidebar lives in a sheet opened from the Menu button. "Create a business" is a real menu item that opens its dialog.
  The Overview panel menu (move, hide, collapse, expand) keeps keyboard focus.
- **Prices.** Paid buttons show their price from the server, including the two run triggers outside the plan's file
  list ("Get ideas", "re-read it now"). The plan/credits store now queues one follow-up read after an in-flight one.
- **Audit script** `scripts/audit-ui.ts` (web) also checks every shell route at 320 px and counts content pushed past
  the right edge.

**Decisions that change what people see**
- Page titles are `text-3xl` (were smaller).
- Badge colours come from one map: admin `RUNNING` is now indigo (info); text on tints uses the new `--success-ink` and
  `--warning-ink` so contrast passes 4.5:1. Admin run/call `ESCALATED` and `FELL_BACK` stay amber (warn).
- Unlimited (test) workspaces show no price: their charges are zero, a price would be false.
- The Overview feed's icon-only run buttons carry the price in `aria-label`/`title`, so it shows on hover and to a
  screen reader, not on screen. Ask if it should be visible text.
- No sidebar below 768 px; use the Menu button.
- `JobProgress` was built here; the photoshoot (feature 2) is its consumer.
- Route names/groups follow plan Decision 12 and sit behind flags that are off by default.

**Audit not run.** It needs the admin login and both servers up. With the server on :3101 and the web built
(`npm run build --prefix .`) and started (`npm run start --prefix .`) on :3100, from the web repo:
`SEED_ADMIN_EMAIL=... SEED_ADMIN_PASSWORD=... npm run audit:ui --prefix .`.
Expect: every `narrow` line shows `overflow: none` and `offscreen: 0`; no `color-contrast` rule on pages with badges;
`page-has-heading-one` absent for /agents. A nonzero `offscreen` must be read through the names it lists: rows that are
meant to scroll sideways count too, and overflow can read none while offscreen is above 0 (that is the clipped case).
Note which routes really rendered (admin may be redirected to /welcome or /admin).

**Not checked live (manual, by hand)**
1. Credits chip, its popover and the 402 dialog (the dialog was never reached in a manual check).
2. Priced buttons against a real balance.
3. Overview panel menu by keyboard: Move and Hide keep focus, Escape and Collapse return focus to "panel options".
4. The menu sheet at 320, 767 and 768 px; also the Settings members table at 768 to 1280 px: a wide table scrolls inside
   its card instead of spilling out.
5. Wide screens (1280 px and up): horizontal scroll, now that the page-level overflow clip is gone.
6. "Create a business" by keyboard: Enter opens it, focus lands in the name field, Escape returns to "Select business",
   and the page is still clickable afterwards. Radix can leave `pointer-events: none` on the page after a menu-to-dialog
   handoff; judged unreachable today (the menu has no exit animation), but an animate plugin would make it real. Fix then:
   open the dialog from the menu's `onCloseAutoFocus`.
7. `JobProgress`: now used by the photoshoot; see feature 2's manual checks.

**Deferred minors (for a final fix round)**
- `ai-models-tab`: missing `pb-0` when ready (about 32px dead space); check the long `usedBy` badge on a narrow screen.
- `JobProgress`: the slow/failed notices need a live role (the failed line has none; they mount with their content, so
  screen readers may skip them). Fixed before feature 2 rendered it. Also aria-valuenow is not clamped and empty steps read
  "Done".
- Credits chip: "Couldn't read the balance" shows when only the /subscription read failed; reword so it says what failed.
- Open owner question: the Overview feed's run-button price is only in hover and screen-reader text (see above).
- Before relying on the layout, run the UI audit at 320 px and 1280 px in a fresh browser (command above). The Overview's
  layout hint now sits above the panel columns (not in the top bar), which fixed the top bar overflowing at 1024 to
  about 1600 px.
- Sheet stays open if the viewport widens to md while open; a modifier or middle click on a sheet link also closes it.

## Foundations 0b: website plumbing (2026-11-17)

Branch `foundations-0b` in the server, web and mobile repos (not merged). Plan:
`docs/superpowers/plans/2026-11-17-foundations-0b-web-plumbing.md`. Web commits `663cc50..HEAD`, mobile `dbb5a17..HEAD`.

- **Transport.** Per-call timeouts, `X-Client: web/<version>` on every request, `requestId()`. One `request()` keeps the
  server's error body, merges headers (a `FormData` upload still sends no `content-type` of ours) and reads NDJSON
  streams; a stream that breaks mid-answer is `ApiError` status 0.
- **Paywall.** A recognisable 402 (credits or plan refusal; a gateway page or unknown body does not) opens the paywall
  event; a per-workspace plan/credits store (an answer lands under the workspace it was asked for) and a stub dialog.
- **Shared contract check.** `scripts/check-shared.mjs` in web and mobile runs as part of `typecheck`. The hash
  normalises CRLF to LF; the server's `sync-shared.mjs` does the same. Failures read
  `check-shared: <dir> was edited by hand.` (the copy differs from its own `.hash`) or
  `check-shared: <dir> is older than the server's shared/.` Fix for both: `npm run sync:shared --prefix .` in the server
  repo, then commit in web and mobile. Never edit the copies.
- **`useJob`** on the shared per-URL cache: one request in flight per URL (panels and StrictMode share it), reload
  fetches afresh, backoff, 429 waits 60 s, pause in a hidden tab, per-episode cap and "slow". `StoryFrames` and
  `ReleasePanel` poll through it.
- **Feature flags** `WEB_FEATURES` and `WEB_FEATURE_WORKSPACES` (`feature:workspaceId`).
- **Headers.** `X-Frame-Options: DENY`, `frame-ancestors 'none'`, and a report-only CSP with a per-request nonce and
  `STORAGE_ORIGIN` (cleaned to an http(s) origin, else left out).
- **Hardening.** `safeHttpUrl` for doc-pane and products-board links, `react/no-danger`, `twilio`, `fflate` and
  `@elevenlabs/*` banned from the website, and the bundle check fails on secret-looking `NEXT_PUBLIC_*` names.

New web settings: `WEB_FEATURES`, `WEB_FEATURE_WORKSPACES`, `STORAGE_ORIGIN` (see `docs/DEPLOY_EC2.md`).

**Also watch.** Static pages (e.g. `/login`) prerender without the nonce, so the report-only CSP lists their scripts.
While a story is publishing, the shared `content/:id` poll re-signs frame links every 5 s and the frame pictures reload.
`ReleasePanel`'s "due within a minute" is time-based and only re-evaluates on a render.

**Report-only to enforcing CSP.** Read the violation reports for a while, then: make the static pages dynamic (so
their scripts get the nonce; today they do not), confirm scripts carry the nonce on a dynamic page with the Server
running, and only then switch the header from `Content-Security-Policy-Report-Only` to `Content-Security-Policy`.

**e2e was not run.** The dev database was wiped down to the admin users at the owner's request, so the owner will test
by hand once the web is built.

**Not checked live yet**
1. One forced `/credits` + `/subscription` read after a paid start or a 402.
2. One request per URL across the Overview's panels (DevTools network tab).
3. Story and release polling in the browser.
4. Script nonces on a dynamic page with the Server running (required before enforcing the CSP; static pages like
   `/login` must become dynamic first).
5. A `javascript:` product URL rendering as plain text.

## Foundations 0a: server safety (2026-11-17)

Branch `foundations-0a` in the server, web and mobile repos (not merged). Plan:
`docs/superpowers/plans/2026-11-17-foundations-0a-server-safety.md`; spec `docs/superpowers/specs/2026-11-17-foundations-design.md` §5.

- **Voice-clone challenge.** `GET …/voices/clones/challenge?lang=xx` returns the clone passage shuffled into rounds
  (≥140 words); `POST …/voices/clones` needs its `challengeId` and checks the transcript against it
  (`clone.notTheChallenge` 422, `clone.challengeExpired` 410). The phone reads the challenge.
- **One charge per submit.** Optional `requestId` (UUID) on `POST /photoshoots`, `/voices/clones` and `/reels`: a
  repeat returns the first record (200); another workspace's id is 409 `request.idTaken`; a reel still being planned
  is 409 `reel.stillPlanning`.
- **Reel planning** needs a plan and is capped at 20 scriptwriter runs per brand per hour; edits only check the plan.
- **Re-render** of a version that already has a video is 409 `render.alreadyDone` unless the body says `again: true`.
- **Cross-origin check** for cookie writes in `middleware.ts` (`CSRF_MODE`, `WEB_ORIGINS`); `serverFetch` sends the
  website's origin (`WEB_ORIGIN` in the web repo).
- **WebM recordings** accepted next to M4A; ffmpeg is always told the format.
- **Inbox and Google reads** cached 45 s per brand (`TransientEntry`), cleared on a reply or post.
- **Brand routes** read the member, the brand and the project grant once; balance reads no longer write the starter
  grant (made at workspace creation; a migration backfills it).
- **`X-Client`** tag (`web/…`, `mobile/…`), `PAID_STARTS_OFF_FOR`, and a `paid.start` log line per paid start.

Deliberate breaks: an app build without the challenge gets 409 `clone.updateApp` when cloning; a second render of a
version that has a video needs `again: true`.

New settings: server `WEB_ORIGINS`, `CSRF_MODE`, `PAID_STARTS_OFF_FOR`; web `WEB_ORIGIN`. First deploy with
`CSRF_MODE=log`.

Shared code: edit `shared/` in the server repo, then `npm run sync:shared --prefix .` copies it to `../web/shared` and
`../mobile/src/shared` and writes the same `.hash` into all three; commit in each repo.

Not yet checked live: cloning and a photoshoot double-tap on the emulator (they call paid providers).

## Server / Web Frontend split (end of day 2026-11-16)

**Merged into `desktop-shell` (`2cbfef1`), not pushed.** The `sma-split` worktree is removed; the
`server-web-split` branch is kept. `apps/brandpilot-ai` (the unused Reddit Devvit starter) was removed after the merge
(`ae8e5cf`).

**Check first tomorrow**
1. Rerun the checks on the merged `desktop-shell` (not run since the merge and the brandpilot removal):
   `npm run typecheck`, `npm test`, `npm run lint`, `npm run build:server`, `npm run build:web`,
   `npm run build:worker -w server`, `npm run check:web-bundle`, and e2e.
2. Click through the web frontend in a real browser (Claude in Chrome was turned off today). Only an HTTP walk was
   done after the merge: sign-in, all 15 pages 200, brand switch, expired-session redirect, health direct and via
   :3100. The owner signed in and opened Overview by hand on 2026-11-16 (see item 3).
3. Overview panels wait about 2.5 s for their data (Documents, Agents, chat), since the browser now fetches each panel
   from the Server instead of the page arriving with it. Each API call takes about 2 s in dev: several queries in a row
   to the Neon database in Frankfurt, plus the first compile. Decide whether that is acceptable or worth trimming
   (fewer queries per request, or the Overview's first data rendered on the web server via `serverFetch`).
   The loading placeholder (`ListSkeleton`, `apps/web/components/settings/shared.tsx`) was a white card on a white
   panel and read as an empty box; it is now grey (`bg-muted`). That changes every list that uses it (Overview,
   settings tabs, products, campaigns, audits); look at one or two in the browser.

**Checked after the merge**
- Phone app on the emulator against the split server (:3101): Today, Stories and Settings → Posts planner load real data
  (credits, brand, post awaiting approval with image, agenda, planner); all 19 API calls answered 200/204.

**Local setup after the merge** (values not shown)
- Server env is in `apps/server/.env` (AWS_* storage keys renamed to STORAGE_*). `apps/web/.env` holds only
  `SERVER_URL=http://localhost:3101`. The phone's `EXPO_PUBLIC_API_URL` is `http://192.168.0.12:3101`.
- Start with `npm run dev:server` (:3101) and `npm run dev:web` (:3100). Dev workers skip the paid daily sweep unless
  `WORKER_DAILY_SWEEP=true`.
- Emulator: the SDK is at `C:\Users\INTEL\Android\sdk`. Start Pixel_10 with
  `emulator-37.3.5-backup\emulator.exe -avd Pixel_10 -no-snapshot-load -gpu swiftshader_indirect` (the default GPU
  mode crashes system_server). `adb reverse` to Metro was very slow, so point the app at Metro directly: write
  `debug_http_host=10.0.2.2:8081` into the app's `shared_prefs/com.espanda.app_preferences.xml` via `run-as`, then
  launch. Screenshots: `adb emu screenrecord screenshot <file>` (`screencap` aborts on this emulator).

What follows was written before the merge.

Branch `server-web-split` in the worktree `C:\Users\INTEL\Desktop\sma-split`, committed, **not pushed, not merged**
(branched from `desktop-shell`). Spec `docs/superpowers/specs/2026-11-16-server-web-split-design.md` (with an "As
built" note at the end), plan `docs/superpowers/plans/2026-11-16-server-web-split.md`. Four-lens review reports in
`docs/handover/2026-11-16-server-web-split-review/` (security, correctness, operations, separation): no Critical, 6
Important, **all fixed** (`cdb20a6`..`22de034`), plus the cheap Minors (`7c8b328`, `be8ad38`).

**What was built**
- `apps/server` (package `server`, :3101): every API route, `server/`, Prisma, Auth.js, jobs and a standalone worker
  (`worker/main.ts`, bundled to `dist/worker.js`). `apps/web` (package `web-frontend`, :3100): pages and components
  only, reaching the Server over HTTP (`serverFetch` server-side, relative `/api` in the browser; dev rewrites `/api/*`
  to :3101). `packages/shared` (`@espanda/shared`): types and helpers, no dependencies. `apps/mobile` is `mobile-app`.
- New endpoints: `/api/v1/me/shell`, `/api/v1/me/context`, `/api/v1/admin/*` and the two `…/visit` POSTs. Login and
  welcome run on `next-auth/react`. `GET /api/v1/me`, the phone API, the login wording and the cookie names are unchanged.
- Deploy: Dockerfiles (server targets api / worker / migrate; web), `docker-compose.yml` with nginx, and
  `docs/DEPLOY_EC2.md` (ALB rules, `docker run` lines, worker lifecycle-hook step, env per role, deploy order).
- Review fixes: lint now catches imports by workspace package name, `@/..`/`./..` climbs and `import()`; the worker runs
  `WORKER_CONCURRENCY` (default 4) claim loops and stops claiming on SIGTERM; the admin overviews' latest rows are all
  time again; `KEEP_ALIVE_TIMEOUT=335000` in both images; api and worker refuse a non-https `AUTH_URL` and missing
  storage keys in production.

**Done and checked** (2026-11-16, after the fixes): `npm run typecheck`, `npm test` (server 806, web 51), `npm run
lint` (0 errors, 9 older warnings), `npm run build:server`, `npm run build:web`, `npm run build:worker -w server`,
`npm run check:web-bundle` (2470 files clean), `npm run test:e2e` (12 passed, 5 skipped for missing seed data; the only failure is the known products spec, which needs `E2E_PRODUCTS_BRAND`, and its 3 dependants did not run).

**Docker, checked locally** (2026-11-16): `docker compose build` builds all four images. The web image has no secret
names and no `.env` file. Both server images run as `node`, with fonts, email assets, Linux ffmpeg/ffprobe, sharp and
the Prisma client working. `KEEP_ALIVE_TIMEOUT=335000` is set. `docker compose up` with a self-signed cert and
`AUTH_URL=https://localhost` starts migrate (no pending migrations), worker, server-api (healthy), web (healthy) and
nginx. Over https through nginx, sign-in works and every shell and admin page loads. The brand switch, the 404 for a
foreign workspace and `/login?expired=1&next=` all behave. Port 80 answers 301 to https, both health checks answer,
and the nginx log has no query strings. A probe job of an unknown type was claimed and released with its attempt
uncounted. `docker compose stop worker` waited for the two jobs in flight (21 s) and then exited.
- Fixed on the way: the migrate image ran `npx prisma`, which skips PATH and fetched the latest prisma (8.0 rc).
  That version refused the command, so nothing ran. It now calls the pinned CLI directly.
- Watch out: a fresh worker after 05:00 UTC queued that day's sweep, which runs the paid agents. The local check did
  that once on the dev database: 6 agent runs and 4 catalogue syncs. Since `3129768` the sweep is queued only when
  `WORKER_DAILY_SWEEP` is on (unset: only with `NODE_ENV=production`). The images set production, so a local docker
  worker needs `WORKER_DAILY_SWEEP=false` in its env file (`apps/server/.env.example` has the line commented out, so a
  copied template keeps production on).

**State machine audit and fixes** (2026-11-16): two audits in `docs/handover/2026-11-16-server-web-split-review/`
(`state-machines-a.md`: queue, agent runs, voices, credits; `state-machines-b.md`: content, publishing, renders, auth),
committed in `849cfb1`. Fixed, one commit each:
- B-I1 (new with the split, double post): each publisher calls `beforePublish` just before its irreversible call; a
  CAS that the attempt is still PUBLISHING and this runner still holds the job's lease (`holdsLease`, FOR SHARE, a
  minute to spare). The 10-minute `releaseState` rule stays, documented: it can no longer double-post (`aa3e4ad`).
- A-I2: AgentRun RUNNING/SUCCEEDED/FAILED writes are CAS on the expected status; SUCCEEDED also needs the lease; the
  failure hook refunds in the same transaction as FAILED; `holdLease` logs failed and lost renewals (`079117f`).
- A-I1: a job out of tries is parked (pending in a minute, no tries left) and dead-lettered only after its failure hook
  succeeded; a hook that throws, or a process that dies, is retried through the "cut off" branch, which never reruns the
  job (`ecf64e6`). Chosen over a daily repair sweep: one place for every hook, recovery in a minute.
- A-I3: the daily sweep reclaims abandoned clone reservations in every workspace, reusing createClone's clean-up
  (`787f05a`).
- Minors: B-M1 reel JOIN claim heartbeat (`0477e37`); B-M4 a publish whose job died before claiming is FAILED (or
  PARTIAL) instead of SCHEDULED forever (`ed59600`); B-M7 `failStoryStart` guard and stale 300 s comments (`8b2ddd5`);
  A-M1 catalog-sync comment corrected, overlap judged harmless (`656c2e3`); B-M2 advisory lock on phone code requests
  (`7721d31`); A-M2 renewal failures are logged (in `079117f`).
- Cleanup (`3129768`): `WORKER_DAILY_SWEEP`, `WORKER_CONCURRENCY` clamped to at least 1, `.env.example` unquoted for
  `docker run --env-file`, DB pool size and idle polling in `docs/DEPLOY_EC2.md`.
- Audit Minors still open: A-M3 a failed clone deletes a row archived meanwhile, and `makeSample` can write after the
  delete; A-M4 the daily sweep is all-or-nothing per day; A-M5 email can send twice on a kill, FAILED rows keep their
  links; A-M6 `/api/v1/jobs/run` ignores `RUN_JOBS_IN_API=false` (no impact while `CRON_SECRET` is unset); A-M7 a
  charge can be taken with no run to refund it; A-M8 mixed-version safety is one-way; A-M9 concurrent `enqueueJob`
  upserts (uncertain); B-M3 a disconnect racing the publish claim; B-M5 a lost lease can fail and refund a shoot, asset
  or render that then finishes (now logged, not prevented); B-M6 two token refreshes at once (uncertain); B-M7's
  asset stale sweep at one hour, `REVIEWED`/`CANCELLED` with no writer, and `maxDuration` exports kept on routes.
  Nothing caps a job's run time.
- Checked after these fixes: `npm run typecheck`, `npm test` (server 832, web 51), `npm run lint` (0 errors, the 9
  older warnings), `npm run build:server`, `npm run build:web`, `npm run build:worker -w server`, `npm run
  check:web-bundle`, `npm run test:e2e` with `RUN_JOBS_IN_API=false` (12 passed, 5 skipped; the products spec fails
  without `E2E_PRODUCTS_BRAND` and its 3 dependants did not run, as before; no job was left queued).
- Review of that round (`.superpowers/.../sm-fix-review.md`, 2 Important) fixed: the lease margin is required only
  before the platform call, so a late renewal no longer strands an agent run RUNNING or a publish PUBLISHING, and a
  stopped publish (or a DB error in its re-check) ends FAILED "Nothing was posted" (`8c8b861`); `WORKER_DAILY_SWEEP`
  ships commented out, reads true/1/false/0 in any case, and warns daily when off in production (`e2541d2`);
  `WORKER_CONCURRENCY=0` is one loop (`aeda290`); the clone reclaim can't fail the sweep (`beb5c0b`); a retried hook
  keeps the job's real error (`3d646f0`). Still open from that review: a parked job reads as "in progress" while its
  hook retries, a hook that always throws retries every minute with no cap, a hung reel join keeps its claim fresh
  (its downloads have no timeout), `WORKER_INTERVAL_MS` is unclamped, and a test for a parked job claimed by another
  runner before its dead-letter write.

**Still open**
- From the operations first-build checklist, still unchecked: the http `AUTH_URL` refusal, streaming and >60 s
  requests through nginx, and an EC2 run.
- A browser walk of the website on :3100 (the controller couldn't use Chrome), and the phone on the emulator against :3101.
- Minors left open (details in the reports): visit POST inside `Promise.all` (an audit-write failure fails the page);
  `/me/context` exact-origin check fails on `127.0.0.1` in dev; Google button
  flash on login; silent workspace-switch failure; unknown-type jobs churn and inflate counts (and never dead-letter);
  `?before=garbage` cursor and the `queryOf` comment; a signed-in `/login` shows the form briefly; the Server's
  `authorized` callback is dead; three server-only helpers in shared; the server's unused React Vite plugin;
  `check:net`'s `react-server` condition; ALB XFF settings, the internal ALB's security group and HSTS are not in the
  guide; migrate gets the whole Server env; visit POSTs have no Origin check; the web image bakes the dev `/api`
  rewrite; invitation-accept cookies lack `secure`; `next build` copies `.env` into standalone (deploy only via images);
  root devDependencies in the server image; no worker liveness signal; job types and payloads are not in the
  one-release compatibility rule; compose re-runs migrate; no TLS issue/renew steps; `apps/server/.env.example` misses
  some variables the code reads; ENV_SETUP's `neon env pull` note; the `PINTEREST_PIN: 500` literal.

**At merge time (env, by hand; none of these files is in git)**
1. `apps/mobile/.env.local`: `EXPO_PUBLIC_API_URL` → `:3101`.
2. Copy the main tree's `apps/web/.env` to `apps/server/.env`, renaming `AWS_*` to `STORAGE_*` (table in
   `docs/ENV_SETUP.md`).
3. A new `apps/web/.env` holding only `SERVER_URL=http://localhost:3101`.

## Instagram stories (end of day 2026-11-13)

Branch `desktop-shell`, committed, **not pushed** (`main` still at `08e5fb1`). Spec
`docs/superpowers/specs/2026-11-13-instagram-stories-design.md`, plan `docs/superpowers/plans/2026-11-13-instagram-stories.md`
(commits `f7e6ef6` to `e033d6b`). Each task had its own review (most had a fix round). The whole-branch four-lens
review ran at the end of the day: no Critical findings and 8 Important, **all fixed by 2026-11-16** (list below; full reports in
`docs/handover/2026-11-13-stories-final-review/`). Web: 756 vitest tests pass, tsc clean; phone: tsc clean, `expo lint`
shows only 4 older errors in the reels screens.

**What it does**
- A story is 3–5 frames, each a photo or a clip (15 s window, sound on or off), with headline/body text, a CTA on the
  last frame and an optional brand mark, rendered on the server (`server/stories/render.ts`, ffmpeg + sharp, text burned in).
- Frame sources: phone upload (one-tap rights confirmation, single-use upload slots, 20 per brand per hour), catalogue
  products, the brand's earlier work (library, posts, photoshoots, finished reels), and Generate (Photoshoot or the Reels
  studio, with **Use in story** bringing the result back to its frame).
- The agents plan and write stories (Planner slots Wed + Sat); an app-requested story costs 5 credits, refunded if writing fails.
- Checks: story rules plus the shared text, product and offer checks.
- Two ways out: Schedule (published frame by frame, never a frame twice, partly-posted state with Post the rest / Mark
  done) or Post by hand (a checked zip package plus a due list and in-app reminder; the pasted story link is kept).
- Web: calendar, lists, content workspace with approval, schedule, download, post by hand. Phone: Stories and Today
  screens, approve / schedule / post by hand, and the editor (frames, text, CTA, picker, crop with Fit/Fill, trim, sound).

**How to try it**
- Seed a draft: `npx tsx --env-file=.env scripts/seed-story.ts` in `apps/web` (pinned to the dev workspace and brand;
  only database hosts listed in `SEED_ALLOW_DB_HOSTS`); `--reel` seeds a finished reel to pick; `--remove` cleans up.
- Phone deep links: `espanda://posts/edit-story?id=<id>`, `espanda://posts/story/<id>`.

**Before it can go live**
- Scheduling needs an Instagram **Business** account connected; it was not run end to end against the Graph API.
- Generate needs Higgsfield credits for new Photoshoot or Reels results (picking existing ones works).
- The in-app due card works today; only a push reminder for by-hand stories waits for Firebase push setup.
- Check that `next build` traces `ffprobe-static` and the fonts (`next.config.ts` outputFileTracingIncludes); not run.
- A new phone dev build is needed (expo-media-library, expo-clipboard and the `app.json` plugins).
- New phone strings are English only in this branch; the other 23 languages need translating.
- A release build is needed to confirm an upload retries after the app returns from the background, and pinch-to-zoom
  needs a real device.

**Known gaps (documented, not built)**
- Generate for a product story opens Photoshoot's product setup at 9:16 but doesn't preselect the product photo
  (catalogue products aren't linked to the photo library); owner to confirm that reading of "product preset".
- Clips picked from the library or posts (not uploaded, not reels) take their size from the player, so a rotated one may
  preview a little off; the render is right.
- The server doesn't strip a crop sent on a reel frame (the phone never sends one).
- Deferred minors from the per-task reviews: library list has no cap, list GET exposes media keys, calendar thumbnails
  re-signed on each poll, no per-version frame history.

**Final review Important items: all fixed 2026-11-16** (`a927ccc`..`9f712cf`; reports in `docs/handover/2026-11-13-stories-final-review/`)
1. Duplicated story rewritten by the agents: the Brief writer now only takes PLANNED items with no version.
2. By-hand steps: one list in `server/stories/by-hand-steps.ts`, shown in the web panel and written to the zip's
   `steps.txt` with the link; the unused `steps` field left the package JSON. The phone keeps its translated steps.
3. Clip-first thumbnails: the clip render stores a poster JPEG beside the MP4 (`posterKeyFor`), and `coverUrl` hands it
   to the content list and the due list. Clips rendered before this get a poster only when their render is reused.
4. Unwritten Planner story: the detail hides Edit until there's a version and says it isn't written; the card says
   "Not written yet". No "Write it now" action (would need a new paid server action).
5. VoiceOver: the card offers Duplicate and Delete as accessibility actions.
6. Refusal strings: en strings for the reachable save, render, upload, posting and by-hand codes; frame refusals send
   `{ n }` as data and a failed render keeps it (`renderErrorData`). Posting outcomes stored on attempts
   (`dailyLimit`, `businessOnly`, `refused`…) still show the server's text.
7. Editor failed read: error and Try again in the status line, read-only until the read succeeds.

**Minor fixed 2026-11-16** (`8e68f95`..`747d6e6`)
- Clip metadata: `-map_metadata -1 -map_chapters -1`, `RENDERER_VERSION` 3. Checked with real ffmpeg: its MP4 output
  already dropped location tags, but a source clip's title and comment went through; now nothing does.
- Money: a run that SUCCEEDED is left alone on failure; a paid run that saved a version or queued its story render keeps
  its charge; calendar Creator runs skip paid New stories not yet written (one whose own run failed stays unwritten
  until deleted, where before a calendar run wrote it free).
- By-hand stories refuse edits (`story.byHandOn`) until posting by hand is stopped; the phone hides the edit.
- A retried final render step starts Quality when the version has no check.
- Only a person's failed render shows as the story's render error.
- Emulator-checked 2026-11-16: items 3, 4, 6, 7 of the Important list (5 needs VoiceOver/TalkBack; 1, 2 are tests only).

**Also fixed 2026-11-16** (`b44c0f6`..`baf6420`)
- Web: the content list shows the by-hand day and time (`dayTime` in `lib/time.ts`); the by-hand field has `min` now.
- A story whose first save is still rendering shows "Preparing frames…" (content list `rendering`), emulator-checked.
- Story limits defined once in `stories/body.ts` (`FRAME_MAX_BYTES`, `MIN_CLIP_SECONDS`, `LOGO_MAX_BYTES`); 12
  file-only exports made local. Nothing from the final review is left open; the go-live list above still is.

## Reels templates, presenters and voices (end of day 2026-11-12)

Branch `desktop-shell`, everything committed, **not pushed** (`main` still at `08e5fb1`). Built from
`docs/superpowers/specs/2026-11-12-reels-templates-actors-voices-design.md`, one commit per step; each step had a
four-lens review (Fable, medium: correctness/money, security, phone UI + i18n, spec + simplicity) and every finding was
fixed before its commit. Web: tsc clean, 492 vitest tests pass. Phone: tsc + lint clean on the touched screens.

| Commit | What it does |
|---|---|
| `9708b6b` | A chat revision keeps the voice (and template) picked in the app. |
| `34f73c8` | R12 templates: six server templates (`server/reels/templates.ts`), generic preview clips, paid per-brand previews (10 credits) as `ReelAsset` rows. |
| `8a4f81a` | R10 presenters: AI Influencer character sheets (2 credits); presenter scenes on Seedance reference-to-video (4 credits/s, at least 4 s, one retry, cuts only); shared paid-asset job `server/reels/assets.ts`; ownership checks at save and before charging (`server/reels/ownership.ts`). The app reads reel and scene lengths from the server. |
| `e68dba3` | Voices: OpenAI five + six ElevenLabs stock voices, Voices screen with samples; unknown voices refused; ElevenLabs spoken one scene at a time with 429 backoff (2 min cap). |
| `b739bc9` | R11 recorded voiceovers: per-scene takes (expo-audio, up to 15 s), ffmpeg to 24 kHz WAV, speech-to-text check with Keep it / Record again, recordings follow their text, 30-day sweep (`server/reels/recordings.ts`). |
| `1c68ab4` | Voice cloning (`server/reels/clones.ts`): `voices.manage` (Owner/Admin, workspace-only; a data migration adds it to existing Admin roles), 2 per workspace, 10 credits (placeholder), charge first, refund + ElevenLabs delete on failure, consent record; delete / withdraw / member removal queue the ElevenLabs delete in the same transaction; audit events. "Made with AI" for presenter or cloned-voice reels: caption line in the reel's language (shown to approvers, added at publishing, can't be edited out) and a corner mark burned into the video. |
| `b13aa36` | ElevenLabs voice library (`server/reels/library.ts`): Voices > Library tab, one row of filter buttons (language = the reel's by default, gender, age, use) opening a sheet, search, previews; picking saves `library:<id>`. |

**What needs money before it can be tried live**
- Higgsfield credits (the account answers `403 not_enough_credits`): generic template previews
  (`npx tsx --env-file=.env scripts/render-template-previews.ts <workspaceId> <demoBrandId>`; use our own demo brand
  only, every customer sees them), a real presenter, a presenter reel, and the A/B audio comparison
  (`scripts/compare-presenter-audio.ts`; delete it after the owner chooses A or B). Guesses to confirm on that first
  run (AI Influencer result field, Seedance reference body) are listed in the spec.
- ElevenLabs paid plan (Starter or above): cloning (the free plan can't), and speaking with library voices (the free
  plan answers 402 `paid_plan_required`; until then a render with one is refused before charging). At the upgrade,
  check whether a library voice must first be added to our account (`POST /v1/voices/add/{public_owner_id}/{voice_id}`,
  uses a voice slot); if so, that step needs adding. Then check the 10-credit clone price and the margin estimates
  (`PREVIEW_COST_USD` in templates.ts, `PRESENTER_COST_USD_PER_SECOND` in presenters.ts) against real invoices.

**Before release**
- About 250 new phone strings in 23 languages are machine translations (`gpt-6.1-terra`): a native speaker should review.
- Confirm ElevenLabs' and Higgsfield's data-processing agreements and "no training" terms (cloned voices).

**Known gaps (documented, not built)**
- No account deletion exists; when built it must archive the person's clones and queue `voices.delete` as
  `removeMember` does. Deleting a workspace (no path yet) would drop clone rows without deleting them at ElevenLabs.
- A recording's audio stays in storage when its reel is deleted (only the row cascades; no reel-delete path yet).
- Withdrawing consent uses brand routes: an owner with no brand access must ask an admin.
- The data migration re-adds `voices.manage` to a system Admin role an owner had trimmed.
- The disclosure line adds about 15 characters at publishing; a caption right at the channel limit fails then, not at review.
- Three reel screens (`generating`, `review`, `scheduled`) have lint errors that predate this work.

**Test data:** the test presenter was deleted. The test reel "Tête de lit Sculpture II"
(`cmwd6rj9e0005v620hne74fvm`, Bois & Chiffons) still names it: pick "No presenter" on its Presenter screen (or delete
the reel). Its test recordings are removed by the daily sweep after 30 days.

**Running it on this Windows machine**
- Web: `npm run dev` in `apps/web` (port 3100). Stop it before `npx prisma generate` (Windows locks the engine DLL);
  ours is the node process whose command line contains `Social Media Agent`. The `Cad` node and python processes
  belong to another project: leave them.
- Phone build: the SDK's default CMake 3.22.1 (ninja 1.10) can't build `react-native-worklets` past the 260-character
  path limit, even with Windows long paths on. `apps/mobile/android/local.properties` (git-ignored) sets `cmake.dir`
  to CMake 3.31.6 (ninja 1.12). Build with `gradlew.bat app:assembleDebug -PreactNativeArchitectures=x86_64` in
  `apps/mobile/android` (ANDROID_HOME = `C:\Users\INTEL\Android\sdk`), then `adb install -r` the APK. After changing
  `app.json` plugins, run `npx expo prebuild --platform android --no-install` first (android/ is generated; re-add the
  `cmake.dir` line if prebuild rewrites local.properties).
- Metro: another project's agent holds port 8081, so run `npx expo start --dev-client --port 8082`; the installed
  app's dev host is set to `10.0.2.2:8082` (its shared prefs `debug_http_host`). A fresh install loses that setting.
- Memory is tight (31 GB, often about 3 GB free): the emulator, Metro, the web server and a Gradle build together got
  processes killed once; start them one at a time.

**Next, in order (to agree with the owner):** top up Higgsfield and render one presenter reel end to end; decide A or
B for presenter audio; upgrade ElevenLabs and try cloning and a library voice; then the older open items below
(Shopify live test, CSV import).

## Session of 2026-11-12 in short

Branch `desktop-shell` (still not pushed). Owner picked the phone offer check and the campaigns-screen follow-ups.
- Campaigns screen (`1f6f308`): the section sits above the product table; 24-hour HH:MM time fields; timezone is a
  list of readable names ("Paris (Central European Time)"); a warning when the offer wording and discount % disagree;
  product picker search with a ticked count. Offer issues now say "(Paris)", not "Europe/Paris" (web and phone).
- Phone (`7ad85a0`): "Approve anyway" on the post screen for people with `content.approve` + `rules.approve` when
  every refusing issue is overridable (same rule as the web); approved issues read "(approved anyway)"; a waiting post
  reads "Waiting for approval", not "Draft ready". 7 new strings machine-translated (`gpt-6.1-terra`): review first.
- Checked: web tsc + full vitest; `e2e/campaigns.spec.ts` in Chrome, 3 of 4 pass. The fourth ("post with an ended
  offer") fails only because the catalogue was last synced 7 days ago: Julia's stock is unconfirmed, so the post also
  shows "Suggest another product". Sync the catalogue before running it. Phone: tsc + lint, and on the emulator a
  seeded ended-offer post → empty-note error → Approve anyway → Approved, Schedule unlocked.
- Host IP is now 192.168.0.14 (`apps/mobile/.env.local` updated).
**Open, in order:** Shopify live test (needs the owner's store); CSV import.

## Session of 2026-11-05 in short

Branch `desktop-shell` (not pushed; `main` still at `08e5fb1`). Owner's priority: the B&C brief's base work first.
Done today, each planned → reviewed → built → code-reviewed → run on real Bois & Chiffons data → committed:
- Product catalogue (`d51b285`), products in briefs, drafts, checks, approval and publishing (`9355d8a`),
  offers, campaigns and standing priorities (`bb64cd0`, `84ce85c`). Details under "Product catalogue" below.
- Phone post status label and connect wording (`10e98ed`); all phone strings translated into 23 languages
  (`08189c8`, machine translation: review before release).
**Next session (owner, 2026-11-05): before starting anything, ask the owner which of the open items below to do
first.** Open, in order: phone check of a post with an offer; the five campaigns-screen follow-ups listed below; Shopify
live test (needs the owner's store); CSV import. Dev environment: web on :3100 (`npm run dev` in `apps/web`; stop it
before `prisma generate`), Metro on :8081, emulator Pixel_10 (screenshots with `adb emu screenrecord screenshot`).

## Start here next time (checked against the code on 2026-11-05)

Branch `desktop-shell` now holds everything: it contains `ai-reels` (with Marketing, `ab830c2`) and `audit-fixes`
(Phases 1-4, see `docs/handover/2026-11-03-*.md`). Each module below goes through the same steps: wire it, review
it, test it on the emulator, fix it, commit it.

1. **Website Studio is hidden until the brief's base work is done** (owner's call, 2026-11-05; the B&C functional
   brief doesn't cover it). The Marketing card, the drawer link, the Plans tool row and the Professional plan's
   "Website Studio & custom domain draft" line are gone, and the three Figma screens (`marketing/website`,
   `website-edit`, `website-publish`), `ui/marketing/sample.ts` and their strings are deleted. Restore them from
   `17b7438` if needed. The owner's direction when it comes back: show the issues on the brand's own site against
   standards. Research's SEO agent (PageSpeed performance, SEO, accessibility and best-practice scores, on-page
   checks), the GEO agent and the competitor site audit already produce this; the phone just doesn't show it.
2. **Stories** (`posts/stories`, `posts/edit-story`) is a "coming soon" page. It needs server work first: a story
   channel in the publish chain.
3. **AI actor** (`reels/actor`): the sample voice is shown as "coming soon". The reel voice is OpenAI
   gpt-4o-mini-tts, so samples could come from there.
4. **Reels templates** (`reels/templates`) is still a fixed list of four with Bois & Chiffons photos
   (`ui/reels/sample.ts`). Picking one does send a real request to the chat. `ui/reels/sample.ts` also holds the
   Espanda logo and mark the chrome uses; that part is app branding, not sample data.
5. **Plans has no payment.** That's deliberate for now: an admin turns plans on.
6. **New strings are English only.** Other locales still hold older text; re-run `scripts/i18n-translate.mjs`
   once the owner approves the wording.
7. **Photoshoot fashion tiers are untested live.** The Higgsfield account has no credits. Before selling fashion
   shoots:
   - Top up Higgsfield.
   - Run one fashion shoot per tier.
   - Confirm two guesses (in `server/reels/higgsfield.ts` and `server/photoshoot/tiers.ts`): the image status
     answers with `images[].url`, and Marketing Studio Flare takes `input_images`.
8. **Check the tier costs against real invoices.** `costUsd` in `tiers.ts` are estimates. The server refuses to
   start if any tier drops under the 70% margin floor.
9. **Push and merge** `desktop-shell` when the owner says so (`main` is still at `08e5fb1`, 2026-10-30).

**Product catalogue (brief A7) is in** (2026-11-05, spec `docs/superpowers/specs/2026-11-05-product-catalogue-design.md`).
Next steps on it, in order:
1. **Done (2026-11-05): products in briefs, drafts, checks, approval and publishing** — gap audit B1, B2, B6.
   Plan: `docs/superpowers/specs/2026-11-05-products-in-content-design.md` (ninth draft, after an adversarial
   review and seven review → fix rounds). Posts link products at the brief stage (`ContentItem.productIds`, then
   the version body's `productIds`); app posts link the product of their photo. Products are judged per product
   group (same `/products/<handle>`). Quality adds stock and price rows; the price snapshot is the `kind:"price"`
   rows in `QualityCheck.results` (`productRows` writes, `snapshotOf` reads). One gate (`productGate` in
   `publishing.ts`) refuses approval, scheduling and publishing when a linked product is gone / out / unconfirmed
   (synced stock older than 50 h) or a recorded price changed. "Approve anyway" (needs `content.approve` +
   `rules.approve`, note ≤ 500) covers stock only, never prices. "Ask for changes" + "Suggest another product"
   (web and phone) makes the Creator swap to an in-stock product. Typed stock, prices and facts need
   `rules.approve` (Managers lose fact editing).
   Code: `server/catalog/linked.ts`, `server/content/product-checks.ts`, the Brief/Creator/Quality agents
   (prompt version 8), `server/content/knowledge.ts`, `publishing.ts`, the content and products routes,
   `release-panel.tsx`, `products-board.tsx`, mobile `posts/[id].tsx` and `business/product/[id].tsx`.
   Checked: 4-lens code review (2 medium, 8 low, all fixed); real runs on Bois & Chiffons with the real AI (post
   linked to Chaise "Julia" → draft with its price → Quality pass → sold out → approve refused → approve anyway
   with a note); web `e2e/product-gate.spec.ts` in Chrome; on the emulator the phone showed the issue, the
   prefilled note and "Suggest another product", and "Ask for changes" made the Creator swap to an in-stock sibling
   chair with its own price and photo, after which Schedule was enabled.
   Also checked live: stock confirmed 60 h ago shows "hasn't been confirmed for over two days" and refuses
   scheduling of an approved post. Publish-time refusal is covered by tests only (no connected account).
   `e2e/product-gate.spec.ts` needs a seeded post: the seed/unseed helpers live in the git-ignored
   `apps/web/scripts/_tmp/` (copy `run-products.ts`'s setup if they're gone). New strings are English only.
2. **Done (2026-11-05): offers, campaigns and priorities** — brief A7 (rest), B2/B6 "expired offer", B7 commercial
   owner. Plan: `docs/superpowers/specs/2026-11-05-offers-campaigns-design.md` (fifth draft: adversarial review +
   two 4-lens reviews). One `Campaign` table: offer (has terms, needs an end), dated campaign, standing priority (no
   end). Times have hours and follow `BrandProfile.timeZone` (`zonedInstant`/`wallTime` in
   `server/content/offer-checks.ts`: a spring-forward gap time is refused, a fall-back overlap takes the first one).
   New `commercial.manage` permission + "Commercial owner" role. Planner gives each campaign/priority up to 2 posts
   per 30 days (inside a dated campaign's window); Brief/Creator/Quality/Scout get the campaign facts; Quality checks
   every discount % in the text against the linked offer or a compare-at price. The gate holds a post when its offer
   ended (overridable with "Approve anyway"), was withdrawn, changed terms or products, or would go out before it
   starts (all three: ask for changes). Web: "Campaigns and offers" on /products (timezone control, affected-posts
   warning on edit/withdraw); posts show a campaign line and the offer issues (web and phone).
   Checked: tsc + full vitest; 4-lens code review (2 medium, 7 low, all fixed); real run on Bois & Chiffons with the
   real AI (-20 % flash sale + code → draft → Quality pass → offer really ended → approve refused → approve anyway;
   terms changed to -15 % → refused, not overridable).
   Browser: `e2e/campaigns.spec.ts` passes in Chrome (create/edit/withdraw an offer, viewer read-only, a post whose
   offer ended → Approve anyway; seed with `scripts/_tmp/seed-offer.ts`, clean up with `unseed-offer.ts`).
   Phone post screen with an offer: checked on the emulator 2026-11-12, with "Approve anyway" now on the phone
   (`7ad85a0`). The five UI follow-ups from the browser check are done (`1f6f308`, see the 2026-11-12 summary at the
   top). Known limits: "réduction de
   30 %" is always read as a discount; a standing priority starting later today can get a 09:00 UTC post a few hours
   early. Seed helpers for e2e live in the git-ignored `apps/web/scripts/_tmp/`.
3. Test Shopify Admin live: a custom app with `read_products` + `read_inventory` on a real store, connect on the web
   Connections page, Sync now. The query cost and throttle handling follow Shopify's documented rules but have
   never met a real store.
4. CSV import of products.

**Brief gap audit:** `docs/handover/2026-11-05-brief-gap-audit.md` lists every acceptance criterion of the B&C
functional brief against the code (built, partial or missing). Use it to pick the base work.

### Done on 2026-11-05

- **Planner "Generate calendar" shows the outcome.** New `GET …/agents/:agentKey/runs?id=` (`agents.read`) returns
  the run's status, its output, and a reason only when the run had nothing to do (other failure text stays in the
  log). P09 polls it every 5 s and then says how many posts were planned, or that planning didn't finish and the
  5 credits are back, with Try again.
- **Photoshoot brief note:** "French prompt" (a Figma leftover; the brief is sent as typed) is now "Required" for a
  custom scene and "Optional" otherwise. The orphan key is removed from all locales.
- **`ui/posts/sample.ts` → `ui/posts/format.ts`.** The unused `POSTS`, `POST_COPY` and `getPost` and the
  `bunting-tv-unit.jpg` they used are deleted.
- **Checked on the emulator (Pixel_10, test account, Bois & Chiffons):** Marketing home, drawer and Plans tools
  without Website Studio; photoshoot brief note "Optional"/"Required"; planner "nothing to plan" outcome with
  refund and Try again. Two fixes came out of it (`f6ea36d`): a duplicate `briefRequired` key, and the run status
  route now starts a stalled job queue (a run sat QUEUED for minutes). The planner's success message was not seen
  on screen: the account has no ideas left to plan.
- **Product catalogue:** `Product` table, website feed sync (public Shopify `/products.json`, 1,394 Bois & Chiffons
  variants in ~7–11 s; only changed rows are written), Shopify Admin sync code (untested live), manual products,
  daily sync + "Sync now", web Products page (search, 50 rows at a time, facts edit, add/delete manual), Shopify
  connect card (checks the token's scopes), phone Business → Products list + product detail (facts edit, Sync now).
  Materials, dimensions and certifications are person-owned: no sync touches them. 4-lens review done and fixed.
  Checked: `e2e/products.spec.ts` passes in Chrome (run with `PLAYWRIGHT_CHANNEL=chrome
  E2E_PRODUCTS_BRAND=<workspaceId>/<brandId>`), and on the emulator (first sync from the phone, facts saved).
- Already fixed before today, so dropped from the list: the Reels home's Bois & Chiffons logo and photo, and the
  `photos.table` fallback in `reels/publish`, `scheduled` and `script`.

## What changed today (oldest first)

| Commit | Module | What |
|---|---|---|
| `98b6956`, `9da7b8b` | Posts | List, detail, edit, schedule, calendar, brief, planner on real posts; the agent chain (Planner → Brief → Creator → Quality); self-approval when nobody else can approve |
| `6998521` | Recovery | Video failed, low credits, reconnect, import failed show the real reason, balance, account or address |
| `aecb8d7` | Business | Switching business, details, brand, photos (library upload), connections, billing, account, automations (monthly plan on the 1st, auto-publish after approval) |
| `ebeb02d` | Plans | Making a reel and generating the calendar need an active plan. There is no payment yet: an admin turns plans on |
| this commit | Photoshoot | Quality tiers the person picks, real shoots, results, detail |

## Photoshoot (Figma "04 Photoshoot")

- **Tiers.** All prices are for a shoot of four photos. Base is preselected.

  | Tier | Price | Product shoot | Fashion shoot |
  |---|---|---|---|
  | Base | 4 credits | OpenAI GPT Image 2, low | Higgsfield Soul 2, 720p |
  | Moderate | 6 credits | Higgsfield Qwen Image 3 edit, 2k | Soul 2, 1080p |
  | Higher | 12 credits | GPT Image 2, medium | Marketing Studio Flare, 2k |
  | Ultra | 24 credits | GPT Image 2, high | Flare, 4k |

  - Nano Banana Pro was the plan for Higher and Ultra fashion. It isn't in Higgsfield's API, so Flare fills in.
  - The phone keeps its own copy of the prices (`SHOOT_TIERS` in `apps/mobile/src/api/endpoints.ts`). The server
    is what charges. Keep the two in step.
- **Server** (`apps/web/server/photoshoot/shoot.ts`, job `photoshoot.run`):
  - A shoot needs a plan, like reels.
  - It is paid up front, and a failure refunds it in the same transaction that marks it failed.
  - OpenAI tiers:
    - make all four photos in one call;
    - get one job attempt only, because a retry would pay OpenAI again.
  - Higgsfield tiers:
    - submit four jobs, then poll every 15 s;
    - send the same signed link and the same Idempotency-Key on every resend;
    - fail at once (and refund) if Higgsfield refuses the request, e.g. `not_enough_credits`.
  - A status read that fails counts as a hiccup, not a failure. A shoot gives up after one hour.
  - Shots are cropped to the ratio asked for and saved as JPGs in the brand's media, so posts can use them.
  - The app is never shown the provider's error text, only that the shoot failed and was refunded.
- **App:**
  - Setup screens pick from the brand's photo library and can upload a photo.
  - The generating screen polls the shoot. Results polls while a shoot is running.
  - The detail screen shows the four photos and can compare with the original. Download and Share open the share
    sheet. Variation runs the same setup again and is charged again.
- **Tested on the emulator (test account, Bois & Chiffons):**
  - A Base product shoot made four real photos of the Dimona buffet, product intact.
  - A fashion shoot failed on Higgsfield credits and showed "4 credits refunded". The test workspace is
    unlimited, so nothing was charged in the first place.
- **Left out:**
  - **Quality check of each shot against the original.** It was in the plan; skipped for now. Add it when bad
    shots show up.
  - **"More options" and "Expand".** Both were inert in the design and have been removed.
  - **Business switch during a shoot.** If the business is switched while a shoot is open on the generating
    screen, its poll asks the new business for the shoot and keeps getting 404.
  - **Duplicate POST.** A POST retried after a timeout makes a second shoot. The app doesn't retry, so there is
    no idempotency key yet.

## How to run and test

- **Web:**
  - Server: `npm run build -w server && npm run start -w server` (port 3101); website: `npm run build -w web-frontend && npm run start -w web-frontend` (port 3100).
  - Stop the server before `prisma generate`: it locks the engine DLL (EPERM).
- **Phone:**
  - Run Metro in `apps/mobile` with `EXPO_PUBLIC_API_URL=http://localhost:3100 npx expo start --dev-client --port 8081`.
  - Emulator: `Pixel_10`, emulator build `37.3.5-backup`, `-gpu swiftshader_indirect`.
  - `adb shell screencap` crashes on this GPU. Take screenshots with
    `adb emu screenrecord screenshot <absolute path>` instead.
  - Open screens with deep links, e.g. `adb shell am start -a android.intent.action.VIEW -d espanda://photoshoot/results`.
- **Test account:** `emu-test@cmo.local`, owner of dev workspace `cmvhqkx8h0001v630qd3rb7gb`.
- **To test without a plan:** start the server with `UNLIMITED_CREDIT_WORKSPACES=none`.
- **Plans:** `npm run set-plan -w server -- <workspaceId> <starter|professional|none>`.
- **Copy:** after adding English strings, run `node scripts/i18n-translate.mjs --model gpt-6.1-terra` from
  `apps/mobile`. It only translates missing keys, so changed wording needs a new key.
- **Never use the live database as Prisma's shadow database** (`migrate diff --shadow-database-url`): it wipes it.
  Write migrations by hand and apply them with `npx prisma migrate deploy`.

## Phase 2 in progress (2026-11-23, 17:20)
- Merged to main today (not pushed): reports-bulk-tasks, task-assignment (admins see/assign every task, role-owned tasks, invite/role/project checks), chat-posts (assistant lists posts and knows where things are; prompt v5).
- Phase 2 plan: `docs/superpowers/plans/2026-11-23-phase-2-data.md` (four-lens reviewed; decisions in `2026-11-23-phase-2-review-notes.md`). Both untracked here; commit them with the branch.
- Branch `phase-2-data` (worktree `C:/Users/INTEL/Desktop/sma-server-p2`, outside apps/ because a worktree inside apps/ breaks the npm workspaces) has: crm.read/ads.read permissions + role migration `20261125090000_crm_ads_read`, Shopify orders client, Facebook post_id fix, Search Console client, post-metrics client. Typecheck clean, 1537 unit tests green.
- Not done: Task 1b foundation (DataSource table, `data.sync` job, sweep, routes) on `p2-foundation` (worktree `sma-p2-foundation`); wiring clients into the job; screens; Meta Ads; print/export; held items (FX, VAT, budgets) waiting on owner answers. Run `npm run sync:shared` at merge (shared/permissions.ts changed).
- Open owner decision: block giving crm.read/ads.read to the Client reviewer role (as tasks.all is)?
- Crash recovery: zeroed `.git/refs/heads/<branch>` → restore from `.git/logs/refs/heads/<branch>`; zeroed worktree index → move it aside and `git reset`; zero-filled working files → trust the committed branch.

## Phase 2 merged (2026-11-23, 18:15)
- On main in all three repos (not pushed): server `d98365e`, web `22c4d5d`, mobile `08d6182`. Plan, review notes and pre-merge fix list are in `docs/superpowers/plans/2026-11-23-phase-2-*.md`.
- Built: DataSource sync state + one `data.sync` job (daily sweep, backfill chains that restart, Sync now with limits, data jobs capped at 2 so publishing isn't starved); Search Console (SITE + top 500 pages/day), Shopify orders (no customer data), post metrics (Instagram/Facebook/Threads, decaying refresh), Meta Ads (own `ads_read` login, one account per brand, 180-day backfill); read routes for search/sales/insights/ads + ads Excel/CSV export; permissions `crm.read`, `ads.read`. Web: Performance page tabs Search, Posts, Sales, Ads behind `WEB_FEATURES` flags `data`, `sales`, `ads`.
- Checks at merge: server 1603 unit + 133 DB tests, web 622, mobile typecheck. Four-lens review + Meta Ads review, all important findings fixed. Browser check (local DB `sma_p2_browser`, owner@p2.test / viewer@p2.test, password `P2-browser-check-1`): all tabs pass as owner; viewer sees no Sales/Ads and gets 403. It found the Search site picker 500 (import cycle around `ReconnectNeeded`), fixed in `d98365e` but not re-checked in the browser.
- Dev DB (Neon) has all Phase 2 migrations (four were applied early by mistake during the build, the last three on purpose at merge).
- Not done / open: FX rate, VAT, budgets and pacing (waiting on owner answers, plan "Held" section); live data needs Meta app review (`ads_read`, insights), Google verification and Shopify `read_orders` (add `META_ADS_REDIRECT_URI` to the Meta app); confirm on one live free-shipping order whether Shopify's total discount includes shipping (gross sales caveat); unchecked in browser: date presets, the Sync now limit message, print layout, ad account picker. Skipped review items: S15 one problem mapper, S17 zone parameter in sales/insights SQL, S3 dropping `PostMetric_brandId_idx`, S11 POST code exchange.

## Phase 2 owner answers (2026-11-24)
- All 8 open questions in `docs/superpowers/plans/2026-11-23-phase-2-data.md` answered; see "Owner answers (2026-11-24)" there. H1 is unblocked with changes: daily ECB rate instead of one hand rate, net sales ex-VAT (20 % VAT incl. assumed, to confirm), budgets for Meta and Google. New work: System User token paste for Meta Ads, story metrics within 24 h, new Shopify app with `read_orders` + `read_all_orders`.

## Product import merged (2026-11-24)
- Part A of `docs/superpowers/plans/2026-11-24-product-import.md` merged to main in all three repos (not pushed): server `e805615`, web `f4a6cca`, mobile `7bf9692`. Products page has "Import file" (CSV comma/semicolon/tab, UTF-8/UTF-16/Windows-1252, .xlsx first sheet; 5 MB, 5,000 rows, 50 columns). Columns auto-matched (en + fr headers) with a preview; re-import matches by SKU → link → name, keeps ids, links and typed facts, archives IMPORT rows missing from the file. Price/stock/facts columns need `rules.approve`. New `ProductSource` values `IMPORT` and `SITE` (SITE is for Part B). Also: a 401/403 product feed now says "Your website blocks our product reader" (reason `blocked`).
- Checks at merge: server 1655 unit + 151 DB tests, web 638, mobile typecheck; four-lens plan and branch reviews done, all Critical/Important fixed (quadratic htmlText, xlsx scanner, Unicode name keys, Excel float prices, ambiguous "1.299" prices flagged, sync lock timeout). Browser check with Playwright on local DB `sma_p2_browser` (owner@p2.test): French CSV, re-import (update + archive), xlsx with Greek/CJK names.
- **Open:** (dev DB migrated 2026-11-24.) Web copy is English only (the web app has no i18n). Known limits: text price "1299.999" reads as 1,299,999 (pre-existing amountOf behaviour); per-process parse cap 2; server lint has 3 pre-existing errors in tests/db (crm-ads-read, task-assignment).
- Next: Part B (website product-page reader, Tasks 5–9) on a new branch.

## Website product reader merged (2026-11-24)
- Part B of `docs/superpowers/plans/2026-11-24-product-import.md` merged to main in all three repos (not pushed): server `50586da`, web `0afe6bf`, mobile `6344c43`.
- What it does: a brand whose website isn't a Shopify store (feed says "not a feed") gets its products from the product pages in its sitemap (schema.org Product JSON-LD). Job `catalog.pages` (own cap: 1 runner) reads ≤ 1,000 pages per brand per UTC day and ≤ 1,500 per host, one request at a time per host (≥ 1 s, Crawl-delay ≤ 10 s), robots.txt respected (5xx = stop for the reader; crawlSite stays lenient), 5,000-page cap per brand, re-read when lastmod changes or after 7 days with ETag/If-Modified-Since. Products archived only after a complete discovery, a second 404 on a later day, or 3 failed days; a burst of emptied pages pauses the run. Every outside fetch now uses a pinned DNS lookup (undici Agent) against rebinding. Products page shows "Reading your website's product pages: N of M"; Sync now limited to 6/h.
- Checks at merge: server 1713 unit + 188 DB tests, web 645, mobile typecheck; four-lens plan + per-task + branch reviews, all Critical/Important fixed. Live check on camif.fr (local DB `sma_p2_browser`, brand "Camif live check"): sitemap → 5,000 pages (capped), one 3.5-min run read 123 pages → 123 products with SKU, EUR price, link; Camif publishes no availability, so stock is unknown (correct).
- **Open:** (dev DB migrated 2026-11-24.) A worker (or RUN_JOBS_IN_API) must be running for the daily chain to progress. Known limits: one runner serves ~55 brands/day at full budget; pages without JSON-LD produce nothing (no microdata fallback).

## Phase 3 CRM, Task 1 (branch `phase-3-crm`, 2026-11-24)
- Web flags `crm` (Sales & CRM screens; the Sales & CRM tab on Tasks, shown only to people holding `inbox.read` or `crm.manage`), `blog` (articles to Shopify) and `digest` (weekly digest), all off by default (`WEB_FEATURES` / `WEB_FEATURE_WORKSPACES`).
- Permission `crm.manage` (customer records, notes, quotes) on Owner, Admin, Project admin and Manager; task area `CRM`, whose tasks only `inbox.read`/`crm.manage` holders see or can be given. Migrations `20261125126000_task_area_crm`, `20261125127000_crm_manage`: not yet on the dev DB (apply at merge).

## Phase 3 CRM, weekly digest (Tasks 2–3, branch `phase-3-crm`, 2026-11-24)
- `digest.build` jobs are queued by the Monday sweep for every active member, whatever the web `digest` flag (the server can't read `WEB_FEATURES`); the flag only hides the page, the Overview link and the email toggle. Turning it on shows weeks already built.
- Brands west of UTC get the week before the one that just ended (their Sunday isn't synced at the 05:00 UTC sweep); each brand section shows its own dates.
- Rotating the credentials key (`CREDENTIALS_KEY_VERSION`) voids every unsubscribe link already emailed; people then turn the email off from the account menu.
- Deploy: the sending domain's DKIM signature must cover the `List-Unsubscribe` and `List-Unsubscribe-Post` headers (Gmail and Yahoo require it for one-click unsubscribe). Check the SMTP provider's settings before turning the email on.

## Shopify MCP connection (branch `phase-3-crm`, 2026-11-24)
- Connections → Shopify → "Connect with Shopify MCP": the store's .myshopify.com address or its own domain. Products only, through Shopify's Storefront Catalog MCP (`POST https://{store}/api/ucp/mcp`, `server/shopify/catalog-mcp.ts`); no install, no token, no orders or customers. The Sales tab says "Orders need our app (AskCart)" and the orders turn-on answers 422 for it. Saved as a SHOPIFY connection marked `mcp` in `scopes` (like AskCart's marker); the same address already connected through AskCart or a token is 409.
- Agent profile: `GET /api/v1/ucp/profile` (catalogue search + lookup only). Env `UCP_PROFILE_URL`, default `AUTH_URL` + `/api/v1/ucp/profile`. Shopify fetches it on every request and refuses http ("Https required") and anything it can't reach ("profile_unreachable"), so in dev set `UCP_PROFILE_URL` to a public https copy (a tunnel, or the JSON hosted anywhere public); without an https URL the option shows "Not set up".
- Sync: `search_catalog` with no query, `filters.available` true then false, 50 a page, until `has_next_page` is false; complete → archives what it didn't see. Ceiling: products not on the Online Store or hidden from search are never seen (and archived); no total to check against; 100 pages per walk and 5,000 variants, else partial (nothing archived); no resume across runs. No stock count (availability only), no product type.
- Live check 2026-11-24 on boisetchiffons.fr with Shopify's example profile (ours isn't public yet): the custom domain answers; tools/list and filter-only searches work; recorded in `tests/fixtures/catalog-mcp.ts`. Not yet tried with our own catalogue-only profile: check that its tools/list still offers `search_catalog` on the first live connect.

## End of day 2026-11-24: Phase 3 Tier 1 almost ready to merge

**Branch `phase-3-crm`:**
- **Committed tips:** server `3768bd9` (Shopify MCP fixes), web `eb08e88`. Mobile has only the synced shared copies.
- **Built:** crm.manage, the weekly digest, confirmed Shopify writes (ShopifyWrite, HMAC confirm token, adapter), the AskCart PKCE connect (adapter is a stub until AskCart ships the partner token endpoints), the blog that publishes to Shopify articles, quotes as draft orders (validity counted from send, reminders on day 7 and 21, status sync, cancel) and the read-only Shopify Catalog MCP connection (`/api/v1/ucp/profile`).
- **Review fixes:** the quotes review fixes and the MCP review fixes are committed.

**Stopped mid-work (session usage limit):**
- One combined four-lens branch review was done on Sonnet and found 3 important and 9 minor issues.
- The fix agent was stopped partway. Its edits sit **uncommitted** on `phase-3-crm` in the server repo, about 20 files; it was on the digest change.
- The uncommitted `docs/HANDOVER.md` and `docs/superpowers/plans/2026-11-23-phase-2-data.md` changes are from the main session, not the agent.
- **Fix list:**
  1. `editQuote` refuses while a PENDING or UNKNOWN write exists.
  2. `deleteArticle` gets the same guard.
  3. The digest enqueues with chunked `createMany({ skipDuplicates })` and runs last in `runner.ts`.
  4. Connection DELETE disconnects first, then revokes at AskCart with a 5 s abort.
  5. Existing reminder `requestId`s are read once in status-sync.
  6. ~~MCP connect warns if the store host ≠ the brand's `websiteUrl` host.~~ Done 2026-11-24: server `eb972d7`, web `e66983c`.
  7. A brand's quote currency is persisted when it has no Shopify products; this may add a migration.
  8. Discount values are validated by kind: PERCENT has at most 2 decimals and stays within 0–100.
  9. The PKCE `codeVerifier` is encrypted.
  10. A shared settle helper from `writes.ts` is used in `earlierCreates`, and `target()` is defined once.
  11. ~~`shopifyMcpOnly` is computed once per request, and the two `hitRateLimit` calls run in parallel.~~ Done in the uncommitted fix-agent edits (`writes.ts`, `blog/shopify-articles.ts`); commits with them.
- **Deferred:** unifying error codes and problem helpers across the quotes, blog and shopify-write routes, and caching `listBlogs`.

**Next steps:**
1. Finish fixes 1–11 on top of the uncommitted edits (check `git diff` first), with a test per behaviour change.
2. Run the full checks: server unit and DB tests (on a throwaway DB), web tests and lint, mobile tsc.
3. Merge `phase-3-crm` to main in all three repos.
4. With the owner's OK, `npx prisma migrate deploy` on the dev DB. The new migrations are `20261125135000_oauth_state_pkce`, `20261125142000_quote_valid_from_send` and any from fix 7.

**Rules learnt today:**
- Run one agent at a time; the owner asked to keep usage slow.
- Commit through a temporary index (`GIT_INDEX_FILE=$(mktemp)`).
- Never run npm install or npm ci without `--prefix .` in an app folder.

**Waiting on others:**
- **Tier 2 (stored inbox, customers, follow-ups):** Meta app review and AskCart customer access.
- **Tier 3:** the Google Ads developer token.
- **AskCart:** a public app with per-brand links, with write scopes to be added later.
- **Phase 2 follow-up plan:** about 8.5 days, reviewed, not built.

## Phase 3 Tier 1 merged (2026-11-24, late)
- Fixes 1–11 done: server `eb972d7` (MCP store-address warning, fix 6), `228fb02` (fixes 1–5, 7–11); web `e66983c`. Fix 2 was widened: deleting a blog article is refused while *any* write of it is PENDING or UNKNOWN (code `blog.writeInFlight`, was `blog.createInFlight`).
- Checks before merge: server tsc, 1830 unit tests, 317 DB tests (throwaway `sma-testdb`, port 55432); web tsc, 675 tests, eslint; mobile tsc. All clean.
- `phase-3-crm` merged to main in server, web and mobile. Not pushed.
- **Still open:** `npx prisma migrate deploy` on the dev DB (owner's OK): `20261125135000_oauth_state_pkce`, `20261125142000_quote_valid_from_send`, `20261125143000_brand_quote_currency`. Shopify MCP live check with our own profile (needs a public https `UCP_PROFILE_URL`). The web quote form still asks for a currency each time for brands without a Shopify catalogue; the server uses the saved one and refuses another, but the form doesn't show it yet. Leftover double blank line in `server/blog/shopify-articles.ts`.

## AskCart order lines and the chat's sales tools (branch `askcart-order-lines`, 2026-11-25)
- **What it adds:** order line items, order statuses and discount codes from AskCart, product vendor, tags and collections, and five read-only sales tools for the CMO chat.
- **Migration:** `20261125150000_shop_order_lines`. It is already applied to the dev DB, which production shares. It adds `ShopOrderLine`, four `ShopOrder` columns, three `Product` columns, a `SET lock_timeout='5s'`, a nullable line `title` and `netUnitPrice`. Never edit it again; any later change needs a new migration.
- **Depends on AskCart `3e05bfc` being deployed** (its final partner contract). Until then orders come without line items. Nothing breaks: the per-product tools say line items aren't available yet, and order totals work as before.
- **Backfill once AskCart is redeployed:** `npm run reset:shopify-orders -- <brandId>` (`scripts/reset-shopify-orders.ts`). It clears the orders source's cursor, so the next run re-reads 60 days. It is safe to repeat and doesn't start a run (use the daily sync or Sync now).
- **Sync behaviour:**
  - AskCart pages are 25 orders. A page cut short with `rateLimited` waits its Retry-After (up to 30 s, inside the 3-minute cap) and resumes from the cursor.
  - A run reads up to 200 pages (about 5,000 orders).
  - An order whose lines came incomplete (`lineItemsTruncated`, fewer than 100 lines stored, updated in the last 24 h) holds the cursor so it is read again.
  - A product sent with `variantsTruncated` stops that catalogue walk from archiving.
- **Chat tools:** `salesSummary`, `salesBreakdown`, `topProducts` (`rankBy`, `group`), `productSales`, `stockRisk`.
  - All need `crm.read`, like the Sales tab. Prompt version is 6.
  - Revenue is net: current quantity × AskCart's net unit price.
  - Discount codes used on fewer than 2 orders show as "(other codes)".
  - Once sales data is in a conversation, web search stays off even when asked for. Sales tools switch off after 8 calls in a turn.
  - The Sales tab and the tools share `brandBounds`/`countedOrders` in `server/data/sales-read.ts`.
- **Ceilings:**
  - Results are capped at 60 rows, split across currencies.
  - Every call sums raw rows, so past about 100k orders in a range add per-day rollups.
  - Range bounds are computed in SQL, so the planner can't estimate them; pass literal timestamps if plans go wrong.
  - At most 100 lines per order come from AskCart.
  - Re-reading incomplete orders costs re-reading up to a day of orders per run while one is pending.
- **SQL checks:** the SQL was run against PGlite (Postgres in WASM, every migration applied) from a scratch harness; it is not committed. `npm run test:db` needs a throwaway `TEST_DATABASE_URL` and wasn't run.

## End of day 2026-11-25: Shopify live, review findings and chat tools for tomorrow

**Live today**
- Pushed: server `main` 1e88c88, web `main` 6fac0e3. EC2 env set (server `ASKCART_URL`/`ASKCART_SECRET`; web `WEB_FEATURES=tasks,data,sales,ads`, no `crm` so Quotes stays hidden).
- AskCart EC2: `PARTNER_STORE_DOMAIN=687541-22.myshopify.com` (the store's permanent handle; `boisandchiffons.myshopify.com` is only an alias and gave 503 store_not_connected). `/shop`, `/products`, `/orders` all 200.
- Orders sync turned on from Performance → Sales: first run stored 969 orders / 1205 lines in ~2 min (some older orders came in because they were updated in the last 60 days).
- Meta Ads: `ads_read` added (Marketing API use case); both `…/integrations/meta_ads/callback` URIs in Facebook Login for Business → Settings. Not yet connected.
- Google Business Profile: user to enable My Business Account Management + Business Information APIs, add the `…/integrations/google_business/callback` URIs, `business.manage` scope + test user, and file Google's API access request (quota starts at 0).

**Local, not pushed**
- Web `main` df13201: Custom date range on Performance (any days up to the latest complete day, max 90). Page state keeps the chosen range itself, not just its length.
- This handover section (uncommitted).

**Tomorrow 1: fix the four-lens review findings (verified by the reviewers, none fixed yet)**
Correctness:
1. HIGH `server/data/shopify-orders-sync.ts:270-272`: cursor held at the earliest truncated order even when the run stopped `capped`/`rate_limited`, so a busy store can pin the cursor for up to 24 h. Hold only when the run reached the end; else save `cursorEnd` and re-read truncated rows separately.
2. MED `server/data/shopify-orders.ts:366`: `byId.set` keeps a re-read order in its first Map slot with a newer updatedAt; a deadline abort then sets `cursorEnd` too far and skips orders. `delete` before `set`, or sort by updatedAt before writing.
3. MED web: Pulse/Surge/Hum sidebar links don't switch the tab when already on `/performance` or `/settings` (tab is `useState(initialTab)`; client state is kept on query-only navigation). Key by tab or sync from search params. The e2e test starts from /products so misses it.
4. LOW-MED `server/shopify/askcart.ts:219-220`: `503 store_reconnect_needed` marks our connection for reconnect, but the contract says our token stays valid; treat as temporary. Give `403 insufficient_scope` its own reason (current text says "Open AskCart in Shopify admin").
5. LOW `server/chat/tools.ts` productSales: `revenue.toFixed` throws on SQL NULL (lines with quantity 0 and no net price). COALESCE in SQL.
Performance:
6. Partial/rate-limited orders runs aren't re-queued until the daily sweep; queue one follow-up (keyed by cursor, capped chain) when the cursor moved.
7. AskCart requests aren't paced to 60/min (orders and catalogue share the budget); keep ≥1.1 s between requests per token.
8. Each chat sales tool runs `truncatedOrders` plus up to 2 queries in parallel; compute truncated once per turn, merge productSales' queries.
Security (both low):
9. Sales tool outputs stay readable in a saved chat after the user loses `crm.read`; blank sales tool parts on GET/history, or document as accepted.
10. The "personal code" threshold counts orders, not customers (`sales-analysis.ts:202-206`); fix the comment or count distinct hashed customers.
Maintainability:
11. `salesBreakdown` by collection/vendor duplicates `topProducts` with `group`; keep one path.
12. `BreakdownResult.basis` is unused; the tool recomputes `lineBased`.
13. Two `useWide` hooks (1280 in assistant-state, 1024 in panel-layout); one `useMediaQuery` in lib with named wrappers.
14. `useListSelection` relies on hand-repeated heading ids in quotes-board/blog-board; have the hook return them.
15. `CRM_READ` in web `lib/nav.ts:26` holds `"crm.manage"`; rename `CRM_MANAGE`.
16. `tests/chat-sales-tools.test.ts:4-5` points at handover notes; point it to `tests/db/sales-analysis.db.test.ts`.
Docs now wrong: `schema.prisma:1756` (lineItemsTruncated "or some were unreadable"), `schema.prisma:1768` (lines "replaced as a set"), DATA_MODEL.md:380 (pasted-token defaults only on insert), :391 (net fallbacks: `quantity` when no currentQuantity, `discountedTotal ÷ quantity` when no netUnitPrice), :392-393 (lines deleted only when the order was sent whole), this file's AskCart order lines section title (merged as e832580) and its last line (the db SQL test is committed in 1e88c88).

**Tomorrow 2: chat tools for the rest of the data (~30-45 min, read-only, gated like their Performance tabs)**
The chat has sales and catalogue tools only. Add, reusing the existing read functions:
- Meta Ads (`server/data/ads-read.ts`): spend, impressions, clicks, purchases, ROAS by day/campaign.
- Post performance (`server/data/post-metrics-read.ts`): reach, views, likes, comments, shares, saves; best posts in a period.
- Search Console (`server/data/search-read.ts`): clicks, impressions, position, top queries and pages.
- Google Business Profile (`server/google/business.ts`, live reads, quota-capped): rating and recent reviews; works only once Google approves API access.

**Other open items**
- Optional: merge branch `design-doc-emptystate` (4d69e95 + 4c32c51).
- Remove worktree `Desktop/server-fix2` (`cmd /c rmdir` its node_modules junction first, then `git worktree remove`); delete the empty locked folder `apps/server-lines` after a reboot.
- One server unit test failed once and passed on rerun (not identified); look for a flaky timing test.
- AskCart runs on a bare IP (13.232.66.119); an Elastic IP or a domain would stop a restart from breaking the link.
- Orders older than 60 days need Shopify to approve `read_all_orders` for the Shop Assistant app.
- Business Profile and the customer inbox (Instagram DMs, Messenger) are mobile-app screens only; there is no web page for them yet.
- Naming: the sidebar main-menu item that opens the Performance *tasks* list is now "Performance tasks" (web 0dbb7f3, local); the data page `/performance` is still reached only via Surge/Pulse or "Growth reports" in More. Consider a main-menu link to it.

## Money layer, Meta system token, story numbers, order history (branch `phase-2-followup`, 2026-11-26)

Plan: `docs/superpowers/plans/2026-11-26-phase-2-followup.md` (Tasks 1–6, all built). Four-lens branch review done;
its findings fixed on the branch.

**Deploy steps, in this order (the owner's call; never against the dev DB from a branch):**
1. `prisma migrate deploy`: `20261126100000_fx_rate`, `20261126110000_shop_order_shipping_taxes`,
   `20261126120000_ad_platform_google` (its own migration: a new enum value can't be used in the same transaction),
   `20261126120100_ad_budget`, `20261126130000_post_metric_navigation`. All additive, nullable, no table rewrite.
2. **Required:** right after the deploy, `npm run reset:shopify-orders -- <brandId>` for every brand with a
   SHOPIFY_ORDERS source (today: B&C). It re-reads 60 days so the rows carry `shippingTaxes`. Until then, tax-included
   orders the old code wrote on or after `SHIPPING_TAXES_SINCE` (2026-11-26 00:00 UTC) count as "VAT couldn't be read"
   (`exVatMissing`), and the Sales headline, the digest and revenue ÷ ad spend leave them out. B&C is affected little:
   971 of its 973 stored orders are tax-excluded (their net sales already have no VAT).
3. The next daily sweep queues `fx.sync` (ECB rates) and `story.read` catch-ups; nothing else to start by hand.

**Live-checked 2026-11-26:** ECB INR fetch (23 rows a month, 765 for three years; a weekend window is an empty 200).
B&C orders: `currentTaxLines` include the shipping tax. AskCart sends `shippingLines` on every order.
**Not live-checked:** the token path's query cost (no store uses a pasted token; the first page a process reads logs
`requestedQueryCost`), Meta `debug_token` with a real system user token, a story read (Meta app review for insights
pending), `read_all_orders` (the history stays dormant until AskCart stops answering pending). Browser checks not done.

## Review fixes, sync status and the Growth reports rename merged (server 22d641b, web 2f54cad, 2026-11-26)

- **Sync status:** each data source says when a sync is queued or running and when the last one started
  (`DataSourceDto.sync`, `lastResult.runningSince`); a first run shows no last result. The Growth reports tabs poll once
  per page while any source has a run queued or running, quietly, and not while the tab is hidden.
- **AskCart pacing:** requests are spaced 1.1 s apart per token, keyed by a hash of the bearer (never the token). The
  connect checks skip the waits. An orders sync that stops partway carries on a minute later (a follow-up keyed by the
  job that queues it).
- **Sales chat:** saved sales figures are hidden from, and kept out of the model's input for, someone without
  crm.read; a period's incomplete orders count once per message; salesBreakdown's collection and vendor groups read
  through topProducts.
- **Rename:** "SEO & GEO reports" is now **Growth reports** (shared page names, More menu). The Overview's "See the
  SEO & GEO reports" link stays: it opens that tab.

## Competitors page merged (server 9f72da4, web 729edce, 2026-11-26)

- Competitors moved from an Overview panel to its own page, `/competitors` (brand.read). A competitor's audit
  (`?competitor=`) and the Competitors agent (`?agent=competitors`, from Find) open in a side peek over the list. Old
  `/?panel=competitors` and `/?competitor=` links redirect after the account checks, keeping the competitor.
- The assistant knows when the person is on the Competitors page.

## Blocked-site audits merged (server 03b7b48, web 03be652, 2026-11-26)

- A site that refuses automated readers gets a **partial audit**: PageSpeed scores and a marketing summary from public
  search results, no page checks or findings. The marker is `approach.partial` in SiteAudit's JSON (no new column).
- A fresh full audit stays shown over a newer partial one.
- After a "blocks automated readers" failure the server refuses another audit of that domain for this workspace for
  `AUDIT_BLOCK_DAYS` (7) days, with a 409 `audit.siteBlocked` and no charge; the failed run is refunded as before. Once
  the block lifts the row says softly when it was last tried, and Audit is back.
- Merge commit 4a49f18 kept git's default message; history, left as it is.

## Compact Competitors list, Find more and Audit all merged (server 992dc18, web 9d1c329, 2026-11-26)

- The page is a compact list: name, AI mentions, four score chips, checked date and two icon actions per row. **Find
  more** opens the Competitors agent; under three competitors the list also asks for more.
- **Audit all** (POST `competitors/audit-all`, agents.run, at most 50 ids, rate limit 10 presses an hour per brand)
  audits the stale and never-audited sites in the page's order (most named by AI first) until credits run out. It
  stops at the daily run cap (429) or when site audits are off for the brand (409) instead of charging and refunding per
  site.
- `credits.unlimited` tells the page a workspace in `UNLIMITED_CREDIT_WORKSPACES` is never charged, so Audit all doesn't
  cap at the balance.

## Merged-main review fixes (branch `merged-review-fixes`, 2026-11-26, not merged)

Four-lens review of everything merged today; its fixes, plus two the owner found in the browser:
- **Audit all no longer times out.** Eight sites took about 7 s each inside the request (remote DB round trips). The
  route now answers at once (202 `{ queued, skipped }`, only not-tracked ids skipped there) and queues a
  `competitors.audit-all` job keyed by the press id (`pressId`, required in the body); the job runs
  auditAllCompetitors with every stop rule. The web keeps the press id until the server answers (makePresser), toasts
  "Starting N audits…" and polls the list fast for two minutes. **Server and web must deploy together** (the request
  and answer changed). A job that stops on "disabled" or the daily cap only logs it; the page shows nothing running.
- **Competitors list:** one `DISTINCT ON (domain)` query instead of every fresh audit in memory, no findings or
  approach in the list (the peek reads them from GET `competitors/:id/audit`), polled every 6 s only while an audit
  runs or was just queued, else every minute. `credits` only for agents.run; the header reads "Unlimited credits" in
  an unlimited workspace. The agents peek's poll pauses while the tab is hidden (useAgentsPoll, shared with the agents
  board).
- Meta Ads refuses a login or system token that sees more than 50 ad accounts. A sync waiting behind a history window
  keeps its follow-up count; a pending run more than 10 minutes late no longer shows as queued.
- The competitor types moved to `shared/competitors.ts`; DATA_MODEL §12 describes the money layer.

## End of day 2026-11-26

**Merged to main today (all unpushed):** the review fixes with the sync status and the Growth reports rename
(22d641b), the Competitors page (9f72da4), blocked-site audits (03b7b48), the compact Competitors list with Find more
and Audit all (992dc18), and the money layer with the Meta system token, story numbers and order history (0c7e80d).
The fixes from the review of those merges are on `merged-review-fixes` in server, web and mobile, waiting to merge.

**Migrations:** the five money-layer migrations (`20261126100000_fx_rate`, `20261126110000_shop_order_shipping_taxes`,
`20261126120000_ad_platform_google`, `20261126120100_ad_budget`, `20261126130000_post_metric_navigation`) are applied
to the dev DB. See DATA_MODEL §12.

**Deploy steps, in order:**
1. Merge `merged-review-fixes`, then push server, web and mobile (server and web together: Audit all's request and
   answer changed).
2. Deploy; `prisma migrate deploy` applies the five migrations.
3. Right after, `npm run reset:shopify-orders -- <brandId>` for B&C (every brand with a SHOPIFY_ORDERS source), so its
   orders carry `shippingTaxes` (see the money layer section above).

**Waiting on outside parties:**
- The Meta Ads connection for B&C.
- Shopify approving `read_all_orders` for the Shop Assistant app; order history past 60 days stays dormant until then.
- Meta's app review for Instagram insights; story numbers can't be live-checked until it passes.

**Open small items:**
- `tests/crawl.test.ts` is flaky (failed once, passed on rerun); find the timing it depends on.
- Remove the `sma-money` worktrees; their `node_modules` are junctions, so remove those with `cmd /c rmdir`.

**Next:** chat tools for ads, posts and Search Console, then ads alerts.

## Chat data tools and ads alerts (branch `chat-data-tools`, 2026-11-26, not merged)

Plan: `docs/superpowers/plans/2026-11-26-chat-data-tools.md`. Server, web and mobile worktrees in `../sma-chat`.

**What was built:**
- **Chat data tools.** The assistant reads Meta Ads (`adsSummary`, `adCampaigns`, `adBudgets`, `revenuePerAdSpend`),
  post and story performance (`postPerformance`) and Search Console (`searchPerformance`) from our own rows. One
  permission map (`CHAT_DATA_TOOLS`, server/chat/turn.ts) gates every data tool and hides outputs from a reader who
  lost the key; at most 8 calls per group and 12 data calls per message. Switched-off ad accounts are left out. Web
  search stays off while a sales read (the sales tools and `revenuePerAdSpend`) is in the conversation the model sees;
  after any other data read it stays off unless the person's own message asks for it with a verb ("search the web for…", "do a web
  search", "cherche sur internet"); a bare "web search" or a phrase ending in shop or sales words doesn't count.
  Prompt version 8 (`CHAT_PROMPT_VERSION`) describes the tools; the web chat names each step in plain words.
- **Ads alerts.** After an ad account's complete daily or manual sync, the `ads.alerts` job checks four rules and
  stores what it finds in `AdAlert`, one row per episode: SPEND_UP, ROAS_DOWN, NO_PURCHASES and OVER_PACE (thresholds
  and ceilings at the top of server/ads/alerts.ts). OVER_PACE is only raised while the day is in the current UTC month.
- **Where alerts show:** the bell (an `AD_ALERT` notice per person holding brand.read and ads.read, hidden again once
  they lose a key or the brand is archived), the Monday digest (the week's alerts, web page and email), and the chat
  (`adsSummary` lists the recent ones and the prompt asks to mention the open ones).
- Pre-merge four-lens review fixes: the bell's unread groups now pick one row per group from the fenced unread
  notices before joining the task, actor and alert (EXPLAIN ANALYZE at 40k unread: 37 → 28 ms); narrower search asks;
  month-end pacing; the episode lookup bound. Not taken: maintainability 8 (keyHolders' unused `db`), security 2–3
  (accepted designs), performance 3 (query counts fine).

**Migrations still to apply to the dev DB:** `20261126140000_notification_ad_alert_kind` (the `AD_ALERT` value, in its
own migration as Postgres can't use a new enum value in the same transaction) and `20261126140100_ad_alert` (the
`AdAlert` table and `Notification.adAlertId`). See DATA_MODEL §13.

**The bell sits behind the `tasks` web flag:** the top bar shows it only when `WEB_FEATURES` includes `tasks`, so ads
alerts reach the bell only in a workspace with tasks on. The digest and the chat show them either way.

**Next:**
1. Merge `chat-data-tools` in server, web and mobile; apply the two migrations to the dev DB.
2. Browser-check the bell's alert line and its link to `/performance?tab=ads`, the digest's alerts and the chat's step
   labels.
3. Live-check the rules and tune the thresholds once B&C's Meta Ads is connected.
4. Decide whether ads alerts need the bell outside the `tasks` flag.

## Social & Content landing and Meta/Instagram calendar groups (branch `social-landing`, 2026-11-27, merged: server 03252be, web 2b787dd)

Plan: `docs/superpowers/plans/2026-11-27-social.md` (decisions, plan and branch review changes). Server and web
worktrees in `C:\Users\INTEL\Desktop\sma-social`; no mobile change. Feature audit items 6 and 7.

**What was built:**
- **`/social` (Social & Content).** Wave's sidebar slot opens it (role line now "Social & Content"); More's
  "Content calendar" still opens `/calendar`. One row each for Meta, Instagram, Pinterest, LinkedIn, X and Threads:
  connection badges (from `GET connections`, only for roles holding `CONNECTIONS_READ`; LinkedIn and X read "Posted
  by hand"), the next planned post (title, date, status; opens it in the calendar) and posts awaiting approval (opens
  the calendar on `cf_status=awaiting`). A row opens `/calendar?cf_channel=<channel or group>`. The Blog row shows
  only with the `blog` flag on (off in production) and links to `/blog` (no dates or counts: articles aren't calendar
  posts yet, item 9).
- **`GET content/summary`** (server, `brand.read`): per channel, posts awaiting approval and the next open, unblocked
  post dated from now. Two reads; polled every 30 s by the page.
- **Calendar channel groups.** `cf_channel` takes `meta` (Facebook + the four Instagram formats) and `instagram`;
  the Channel filter lists the groups and always the current value; unknown `cf_channel` values are dropped.
  `calendarHref` (lib/calendar-filter.ts) is the one builder of calendar links; channel icons moved to
  lib/post-labels.ts; `connectionBadge` (lib/status.ts) shared with the Connections tab.

**Migrations:** none.

**Next / open:**
1. Merge `social-landing` in server and web (server first: the page reads the new route).
2. Browser-check `/social` (rows at phone width, the row-wide link with the Next and approvals links inside it) and
   the calendar's Meta and Instagram filters; not browser-checked on the branch (dev servers run on the main checkouts).
3. Owner questions: keep the Threads row? keep Wave's role line as "Social & Content"?

## Overview: next 7 days and key numbers (branch `overview-gaps`, 2026-11-27, merged)

Plan: `docs/superpowers/plans/2026-11-27-overview.md` (feature-audit items 2 and 3). Worktrees in `../sma-overview`
(server, web, mobile; mobile carries only the shared copy). Four-lens review on the plan and on the branch; fixes in.
**Not checked in a browser.**

**What people see (Home panel, "Today & agents"):**
- **Next 7 days**, under Today: posts (the calendar's Next 7 days filter), open website-area tasks due in the brand's
  next 7 days and milestones (not done) of active projects, in date order, 8 rows at most with "N more" links to the
  calendar, `/tasks?area=website` and `/projects`. A post or task opens in the peek; a milestone opens its project.
  Tasks and milestones need the `tasks` flag and tasks.read. It replaces Today's "Posts in the next 7 days" count row.
- **Performance**, under that: Meta ad spend and ROAS (flag `ads` + ads.read) and Shopify net sales excl. VAT and
  orders (flag `sales` + crm.read) for the Performance page's default 28 days; each figure links to its tab on the
  same days. Not connected, not synced yet, synced-but-empty and a failed last sync are said in words; no zeros are
  drawn for missing data. Customer follow-ups are left out: no follow-up data exists yet (features 25/26).

**Server:** `GET brands/:b/upcoming` (tasks.read; `server/tasks/upcoming.ts`): the brand's zone, then four reads in
parallel (website task rows and count on `visibleTaskSql`, milestone rows and count on `projectWhere`). Tasks come
back as id, title and due day. An unknown stored zone falls back to UTC. Shared type in `shared/api/upcoming.ts`.
`projectWhere` is exported; `dueSql` moved to server/tasks/sql.ts (list.ts keeps `DUE` as an alias).

**Web:** `components/workspace/upcoming-week.tsx`, `performance-summary.tsx`, `lib/upcoming.ts`,
`lib/performance-summary.ts` (also now home to `exVatNotes`, `roas` and `ADS_CURRENCY_NOTE`, used by the Sales and
Ads tabs), `lib/data-api.ts` `defaultRange`. The Overview page passes `adsOn`/`salesOn` from `featureOn`.

**Migrations:** none. **Deploy server first or together with web:** without the `upcoming` route the web Overview
shows "Couldn't load website tasks and milestones" on every visit.

**Open items:**
- Browser check: the two sections with and without the tasks/ads/sales flags, a client reviewer, an empty week, a
  brand with no Meta account and with orders off.
- Performance figures are read once per Overview visit (no polling); an Overview left open past midnight keeps the
  old 28 days until reload.
- A currency with refunds but no orders in the range is left out of the sales figure (says "No orders").
- Merge notes: `shared/.hash` and `shared/index.ts` (new export at the end): re-run `npm run sync:shared` after
  merging other streams, never hand-merge `.hash`. Small edits in `server/tasks/list.ts`, `projects.ts`, `sql.ts`
  (tasks-calendar stream territory) and in `components/workspace/workspace.tsx` Home.

## Task calendar and documents on tasks (branch `tasks-calendar`, 2026-11-27, merged)

Feature audit items 5 and 36. Plan with decisions, both four-lens reviews and ceilings:
`docs/superpowers/plans/2026-11-27-tasks.md`. Worktrees: C:\Users\INTEL\Desktop\sma-tasks\{server,web,mobile}.

What changed for people
- /tasks has a third layout, Calendar, next to List and Board: the chosen View's tasks (with the Area and Report
  filters) on their due day in a month grid, the same grid as the content calendar (now
  web components/calendar/month-grid.tsx, which the content calendar uses too). A task opens in the side peek
  (`?task=`). Undated tasks stay in the List; a `?view=` link opens the List. Up to 200 tasks a month.
- A task's panel has a Files list: PDF, Word, Excel, PowerPoint, CSV, text, JPG and PNG, up to 25 MB, 20 a task.
  Anyone who sees the task downloads them (a client reviewer too, on a client-visible task; staff are told so); its
  owner or a manager uploads and removes them (never a client). Before/After screenshots are unchanged.

Server
- GET tasks takes `dueFrom`/`dueTo` (YYYY-MM-DD, ≤ 62 days, 200 a page) on the same `listSql`.
- New table `TaskFile` (not MediaUpload, so documents never reach the story picker). Routes:
  POST `tasks/:id/files` (slot), POST `tasks/:id/files/:fileId` (check and keep), DELETE `tasks/:id/files/:fileId`.
  Bytes are sniffed (server/tasks/file-check.ts); Office files with macros, ActiveX or embedded OLE objects are
  refused; downloads are signed links with `Content-Disposition: attachment`, a plain ASCII name and the verified type.
  The daily sweep removes unfinished slots after a day (`task files` step).
- `getMediaBytes` returns the joined Buffer (one copy less); `signedMediaUrl` takes an optional content type.

Migration (NOT applied to the dev DB): `20261127110000_task_files`. Deploy order: server `prisma migrate deploy`, then
web. Storage bucket CORS must allow browser PUT (already needed for screenshots).

Checks: server tsc clean, 2109 unit tests, 428 DB tests (sma_test_tasks); web tsc clean, 749 tests, eslint clean on
changed files. Not browser-checked, no real upload to storage.

Open items
- Browser pass: the task calendar (wide and narrow), the content calendar after the month-grid move (popover, agenda,
  "+N more", New post on an empty day), a real document upload and download.
- Known minors in the plan's "Branch review" section (manager without tasks.all sees Upload, external template links,
  CSV formula injection, one-hour links).
- Merge: seo-depth also edits web tasks-page.tsx (TasksPage props, TaskPeek line) and task-view.tsx near the
  attachments; `shared/.hash` will conflict in all three repos: re-run `npm run sync:shared` after merging.
## SEO depth (branch `seo-depth`, 2026-11-26, merged 2026-11-27)

Plan: docs/superpowers/plans/2026-11-26-seo-depth.md. Server, web and mobile (shared sync only) on `seo-depth`.

- **Migrations to apply** (none applied to the dev DB yet, in order): `20261126150000_search_query_day`,
  `20261126150100_site_crawl`, `20261126150200_seo_alert`, `20261126150300_notification_seo_alert_kind`,
  `20261126150400_notification_seo_alert`. Check each keeps `SearchDay`'s and `SearchQueryDay`'s INCLUDE indexes.
- **Search Console queries** (Task 1): each day also reads the top 500 queries and top 500 query-page pairs into
  `SearchQueryDay` (400-day retention by housekeeping). Google's limits, read from its docs on 2026-11-26, are in the
  header of server/data/search-console.ts. Existing sources get queries from their next daily run; no query backfill.
- **Top queries** (Task 2): `GET search/queries` (analytics.read), the Search tab's "Top queries" table with its
  coverage line, and the chat's `searchPerformance` (`topQueries`, `queryCoverage`, `queriesSince`; prompt v9).
- **Broken links, full-site weekly crawl** (Task 4, job `seo.links`, server/seo/site-crawl.ts; tables `SiteCrawl`,
  `SiteCrawlUrl`, DATA_MODEL §14). The weekly SEO agent starts a cycle (`startSiteCrawl`) and reports the last finished
  one (`lastCompleteCrawl`: COMPLETE or PARTIAL, same site as today's websiteUrl, finished within 14 days) as
  `links-broken` (high), `links-server-error` (medium) and `links-redirect-chain` (low) findings plus
  `metrics.links`; a fix shows as cleared one to two weeks later. Link findings count in the audit score like any other.
  A `links-*` task clears only when `metrics.links.complete` is true (a COMPLETE cycle that covered the whole site: `coverageCut` false), without the pagesChecked rule.
  Discovery: every sitemap page (newest first, ≤ 2,000; day cache `site-all-pages:<host>:<day>`), else link-following
  from the home page (≤ 500 pages, ≤ 3 clicks); ≤ 2,000 link targets, 1-byte GETs.
  **Budgets:** shares the site reader's host lock, robots.txt day cache and host bucket `site-pages:<host>:<day>`: the
  crawl stops for the day at 1,000 of the reader's 1,500, so the catalogue keeps ≥ 500; 1,000 requests per brand per
  day (`site-crawl-brand:<brandId>:<day>`); ≥ 1 s apart (Crawl-delay up to 10 s); runs of ≤ 240 s, the next queued a
  minute later; `catalog.pages` and `seo.links` share one queue slot (`PAGES_RUNNING_MAX`). A refused budget hit rolls
  back, so it costs the reader nothing. 429, 503 with Retry-After or 5 server errors in a row pause the cycle
  (Retry-After, ≤ a day, else 00:10 UTC tomorrow); a URL's first 429 or 5xx is tried again at the end of the cycle
  (a second 429 is "unknown"). robots.txt unreadable, a bot wall (16 of the last 20 answers 401/403) or not one page
  readable (`unreadable`) stop it with nothing reported; a cycle not done in 6 days ends PARTIAL; a changed website
  abandons it. Not enforced weekly: any SEO agent run with no RUNNING cycle starts one (bounded by the budgets).
  Ceiling: the five-in-a-row pause counts re-checks too, so a site with ~30 persistently failing targets keeps pausing
  a day per five and may end PARTIAL.
  A lost chain (no write for a day, not paused) is re-queued by the next weekly start.
  Live check still to do (plan's Verification): run the SEO agent on B&C, watch the rows fill and the bucket stay
  ≤ 1,000 from the crawl, then spot-check three "broken" targets by hand.
- **Declining pages** (Task 5, job `seo.declines`, server/seo/declines.ts; table `SeoAlert`): queued by the
  SEARCH_CONSOLE runner's afterRun after each complete daily or manual run; compares the 28 Google days ending 3 days
  before syncedThrough with the 28 before. CLICKS_DOWN (≥ 30 before, ≥ 40 % and ≥ 15 lost), POSITION_DOWN (≥ 200
  impressions both windows, top 20 before, ≥ 3 places worse), SITE_DOWN instead of page alerts when the site fell
  ≥ 40 % too; pages missing on days with 500 page rows count at that day's lowest clicks; ≤ 20 a run; needs 56 read
  days. Shown on the Search tab ("Pages losing search traffic", with "Make a task" behind the `tasks` flag), the URL
  page's alerts, the digest's seo section (count and up to 3 paths, no query text) and the chat's
  `searchPerformance.decliningPages`. `GET search/declines` (analytics.read). The ads alerts now share the episode
  step (server/alerts/episode.ts), behaviour unchanged.
- **Declines in the bell** (Task 5b, `NotificationKind.SEO_ALERT`): one grouped notice per run that inserted alerts
  ("3 pages losing search traffic, e.g. /a"), written in the run's transaction, to people with brand.read and
  analytics.read (clients included); none on a site's first evaluation (`settings.declinesSeenFor`) or for a run that
  only extended episodes. The bell links to the page's URL history (or the Search tab for a group or the whole site)
  only when the `data` web flag is on. Visibility shares `alertBrandsSql` with the ads alerts (server/tasks/access.ts).
- **AI briefs** (Task 6, `POST seo/briefs`, server/seo/briefs.ts; analytics.read and tasks.manage; 2 credits,
  `CREDIT_COSTS.seoBrief`): "Write a brief" on a finding with 2+ pages (audit board) or on checked declining pages
  (Search tab). One AI call (`seo.brief`, `seo-brief-v1`) over stored data only (the finding, each page's 28-day
  numbers and top 5 queries), cleaned and inside a `<data>` block under a data-only system line; items for pages not
  given are dropped. From a finding, the brief is prepended to its open task (people's edits kept; the task is checked
  under its lock before credits and again under patchTask's lock after the AI), or makes the finding's task; from
  declines, a new task re-checked in 28 days. Credits are given back on any failure after the spend; 20 briefs per
  person per brand per hour. A content brief offers "Write an article" (the blog page's start from a task).
- Waits on Search Console verification for B&C: everything above but the link check ships tested against fixtures and
  stays empty until then. Web components weren't browser-checked on the branch (no dev server or build was run).

### SEO depth: where it stopped (2026-11-27): ready to merge
- Branch `seo-depth` in the worktrees `C:\Users\INTEL\Desktop\sma-seo\{server,web,mobile}`, not merged, not pushed. Plan:
  `docs/superpowers/plans/2026-11-26-seo-depth.md`. Tasks 0–6 are done and committed (5b's bell included), and the
  four-lens branch review (correctness, security, performance, maintainability) is done with its Critical and Important
  findings fixed (none Critical). Server tsc, unit tests, DB tests (on the throwaway `sma_test_seo`), web tsc, tests
  and eslint pass. Mobile only receives `shared/` copies (no node_modules in its worktree, so its tsc wasn't run).
- **Deploy notes:**
  - Migrations, in order, none applied to the dev DB yet (apply with the owner's go-ahead): `20261126150000_search_query_day`,
    `20261126150100_site_crawl`, `20261126150200_seo_alert`, `20261126150300_notification_seo_alert_kind` (enum value
    alone), `20261126150400_notification_seo_alert`. Check SearchDay's and SearchQueryDay's INCLUDE indexes survive.
  - Merge server, web and mobile together (shared types changed: `.hash` must match). Merge hotspot: the bell
    (`NotificationKind.SEO_ALERT`, server/notifications/list.ts, server/tasks/access.ts `visibleNotificationsSql`, web
    components/shell/notification-bell.tsx and top-bar.tsx), and server/tasks/service.ts `patchTask` (new optional
    `opts.edit`).
  - Flags: everything search-related is behind the `data` web flag; Make a task / Write a brief behind `tasks`; Write
    an article behind `blog`. The bell links to the URL page only with `data` on.
  - New jobs: `seo.links` (started by the weekly SEO agent; shares one queue slot with `catalog.pages`) and
    `seo.declines` (after each complete daily Search Console sync). No new poller.
- **Still to do after merge:** the live crawl check on B&C (plan's Verification: run the SEO agent, watch SiteCrawl
  rows and the `site-pages:<host>:<day>` bucket, spot-check three "broken" targets by hand); the fixture browser check
  of the Search tab's queries and declines panel, the URL page, the digest and the bell (no dev server was run on the
  branch); Search Console verification for B&C before any of the search features show real data.
- Review findings left as ceilings: a sitemap that fails outright reads like "no sitemap" (link-following, still
  counted as full coverage); a day with skipped over-long page URLs stores fewer than 500 rows and gets no cap floor;
  the brief's query read is one LIMIT 5000 across its pages; the URL page reads the chosen source several times per
  view; small duplications (web formatters, Open task buttons, hardcoded "2 credits" in the brief button).
- The worktree's server `node_modules` is a folder of junctions plus private Prisma copies; remove the junctions with
  `cmd /c rmdir` before deleting the worktree. Its test DB is `sma_test_seo` in the `sma-testdb` container.

## CRM Phase A (branch `crm-phase-a`, 2026-11-27, merged to main and its 6 migrations applied to the dev DB the same day)

The plan is `docs/superpowers/plans/2026-11-27-crm.md`. It records the owner's answers O1–O6, the four-lens plan
review, the "As built" notes and the branch-review fixes. The server, web and mobile worktrees are in `../sma-crm`.
Phase A is meant to ship with the `crm` web flag on for B&C (O1).

**What was built:**
- **Quotes:**
  - A **Declined** status, with a reason.
  - **Mark as sent** and **Mark accepted** by hand, for quotes that aren't in Shopify. While AskCart's writes don't
    exist, this is how B&C sends quotes: they expire after 30 days and get day 7 and day 21 reminders, as invoices do.
  - **Earlier versions**, snapshotted on every edit and revise, with no contact fields.
- **Customers and companies:** contact identities (email and phone, normalised, unique per brand), the team's notes
  (append-only; the author can delete their own within 24 h), owner and next action, a search that needs 2 or more
  characters, "Save the quote's contact as a customer", and merging duplicates by hand. Every view, search and list
  page is written to the audit log with ids only.
- **Logged conversations** on any channel, entered by hand. Nothing is ever sent. Each has an owner, a next action,
  "waiting on customer", close and reopen.
- **The follow-up queue** shows needs a reply, overdue (24 h for a reply, or 7 days waiting, O4), waiting and mine,
  with counts.
- **Follow-up tasks:** a CRM task per episode, keyed on `Task.requestId`. It goes to the conversation owner, else to
  the inbox role (the project role with the most people that holds inbox.read and tasks.read, O3), else to nobody. It
  closes when someone replies or closes the conversation.
- **The pipeline:** New → Contacted → Proposal → Negotiation → Won/Lost (O2). Quotes only ever move a deal forward:
  sent → Proposal, revised → Negotiation, accepted → Won. When a deal's quotes all end without a yes, it suggests
  marking the deal lost.
- **Data rights:** erasure (also reaches quotes that carry the same email; they are kept for the books with personal
  fields blanked) and a one-customer JSON export. Both are for workspace Owner/Admin only.
- **Retention:** messages are kept 13 months; customers, notes and deals 24 months after the last activity (O6).
- **AI:** a conversation summary with a suggested next step, and a reply draft to copy.
- **Web:** `/crm` has Follow-ups, Customers, Pipeline and Quotes tabs. It opens with the `crm` flag and either
  `crm.manage` or `inbox.read`; Spark's slot follows. The Overview shows follow-up counts.

**Migrations (NOT applied to the dev DB; apply with the owner's OK, in this order):**
1. `20261127130000_quote_status_declined` (enum value only)
2. `20261127130100_quote_declined_reason`
3. `20261127130200_quote_version`
4. `20261127130300_crm_records`
5. `20261127130400_conversations`
6. `20261127130500_deals`

`130300` adds a hand-written expression index, `Customer_brandId_name_key_idx`. Like the `pg_trgm` ones, it must be
removed from any future `prisma migrate dev` diff.

**Behaviour to know:**
- The CRM API is permission-checked but not behind the `crm` flag (same as quotes).
- Starting a logged conversation needs both inbox.read and crm.manage, because it links a customer. Approvers
  (inbox.read only) can work the queue and log messages, but can't start conversations or use AI drafts (no
  content.create).
- The daily sweep has one new entry, `["crm", crmDailySweep]`, which runs follow-ups and then retention.
- AI usage rows for `crm.*` and `customers.*` workflows now keep only the error's reason, with no grader notes. This
  also changes the existing mobile reply drafts.
- B&C's privacy notice must name this tool, OpenAI (summaries and drafts) and Neon, and check Neon's region.

- Retention never blanks accepted quotes (a record of a sale; a quote accepted by hand has no Shopify order). They
  are unlinked from a deleted customer and kept whole. A person's erasure request still blanks them. Owner may
  override.
- The Overview change is four small edits in `components/workspace/workspace.tsx` (an import, a `crmOn?` prop, its
  default, the `due=` fragment) and one line in `app/(shell)/page.tsx`.

**Open items:**
- The web was never rendered: no browser check and no e2e run. This blocks turning on the `crm` flag. Browser check: customer → log message → queue → overdue task → deal → quote sent by hand → declined → versions →
  erase/export.
- Built on the web later the same day (web merge of `crm-gaps`, browser-checked): a Companies view (a chip on the
  Customers tab), moving a conversation to another customer, and linking a deal to one of its customer's
  conversations. Still open: creating or erasing a company from the Companies view, a `?company=` link, a
  conversation list/search endpoint (the deal's picker reads the customer, latest 50, and audits a `customer.viewed`).
- Fixed the same day: a deal PATCH from a role without inbox.read is refused any `conversationId`, null included
  (400 `crm.needsInbox`), and a deal's conversation must be one of its customer's (400 `crm.conversationCustomer`),
  checked only when the link or the customer changes. The web clears the link when the deal's customer changes.
- Accepted risk (owner's 2026-11-24 decision): a client reviewer given crm.manage or inbox.read in the permission
  matrix sees every customer record and message.
- Phases B (Meta), C (AskCart customers) and D (Gmail; Google restricted-scope verification plus a CASA assessment, or
  an Internal app on B&C's own Workspace) are not built.

**Merging into today's main:** a trial merge (`git merge-tree`) shows these conflicts:
- **server:** `prisma/schema.prisma` (the Brand back-relations next to seo-depth's), `server/jobs/runner.ts` (the
  one-line sweep list; keep both entries) and `shared/.hash`.
- **web:** `components/workspace/workspace.tsx` and `app/(shell)/page.tsx`, because the overview stream added the
  `adsOn`/`salesOn` props. Keep theirs and re-add:
  - the `crmOn` prop;
  - the `FollowUpCounts` import;
  - the `due=` fragment.
- **mobile:** `src/shared/.hash`.

Re-run `npm run sync:shared` after the merge so every `.hash` matches.

## Next steps (written 2026-11-27 13:55 IST; owner reminder set for 15:00 IST)

1. **Push and deploy** (ask before each step). Everything from 2026-11-27 is local on `main` in server and web:
   Social landing, Overview gaps, Tasks calendar, SEO depth, CRM Phase A + its web gaps + the deal fixes, the hidden
   page headers, the channel logos, the Overview's coming-soon agents. The server DB needs that day's migrations (about
   18). Then turn the `crm` flag on for B&C and run `npm run reset:shopify-orders -- <brandId>`.
2. **Owner answers still open:**
   - CRM: keep or change: accepted quotes kept by retention; erase/export only for Owner/Admin; Approvers can't start
     conversations or use AI drafts.
   - Social landing: keep the Threads row? Wave's role line "Social & Content"?
   - `Desktop\web-legal` (branch `legal-pages`, privacy/terms/data-deletion pages, unmerged): merge or delete? Meta's
     review needs those pages.
3. **Questions for B&C / AskCart** (unblock CRM Phases B–D; see the plan's "Platform access" section):
   Meta business verified and who admins the Page and Instagram; can AskCart send customer records; is B&C's email
   on Google Workspace.
4. **Next builds, when the owner picks:** CRM Phase B for B&C (Instagram/Messenger, no Meta review needed once B&C's
   admin has a role on our app); the blog editorial calendar; small CRM extras (create/erase a company from the
   Companies view, a `?company=` link, a conversation search endpoint).
5. **Done 14:30:** the Channels page and channel-aware calendar, passes 1–3 of the owner's brief (web merge of
   `channels-calendar` + `f019df2`, browser-checked at 1440 and 390). /social: connection states from `GET connections`
   (Connected, Partially connected, Needs reconnect, Not connected, Manual publishing), real figures, Awaiting approval
   and Coming up lists; a row opens `/calendar?cf_channel=…` with a channel header and counts; calendar cards show the
   Instagram format, a picture, a carousel's picture count and a pin's link. Meta = the META (Facebook Pages) and
   INSTAGRAM connections together. Would need server data: Pinterest board, Facebook Page, X thread, LinkedIn document
   on the post; a per-channel CSV export. Limits: the Scheduled figure and lists come from the calendar list (open posts
   + 30 days, 200 rows). (Update 15:10: batch 1 and 2 below supersede the "would need server data" and New post parts.)
6. **Channel batches (2026-11-27 afternoon, merged on `main`, unpushed):**
   - Batch 1 (server `57f32cb`): `GET content/export?channel=` (a channel or group), the Facebook Page on cards
     (`publishConnectionId`), a planned Pinterest board (`planBoard`; migration `20261127150000_content_planned_board`,
     applied to dev). Open owner question: a board plan follows the board a pin is actually scheduled on — OK?
   - Batch 2 (server `d32e020`, web `ac81afd`, no migration): New post per channel. Facebook, Pinterest, Threads,
     LinkedIn and X are written by hand (`WrittenPostInput` → `createWrittenPost`, quality check then approval); Instagram
     post/carousel still drafted by AI; Reel points to /reels; story says the mobile app. A channel calendar offers only
     its channel(s). Limits shared in `shared/content-limits.ts`. Web publish form now starts with the draft's pictures.
     Skipped: picking a Pinterest board inside New post (needs a boards list endpoint; the post's Planned board covers
     it). Browser-checked the dialog on Pinterest, X and Meta calendars (no post created).
   - Fix (web `2464282`): the month calendar crashed "Too many re-renders" on any post without a picture
     (`useStableSignedUrl` compared null with undefined).
   - Channels polish (web `a62de20`): account names under each connection, Manage as a hover ghost, round icons.
   - Batch 3 (server `d6c01c5`, web `d58941c`): the assistant follows the channel calendar (starters per channel,
     "Context: <Channel> calendar", optional `channel` on chat; `CHAT_PROMPT_VERSION` 10). Browser-checked.
   - Batch 4 (server `a775f48` + fix `c2cb7e4`, web `f60ae5d`): `GET insights/channel?channel=instagram|facebook|meta`
     (analytics.read), live Graph reads with a 15-min in-memory cache (partial answers 2 min); panel on channel
     calendars. Live: IG followers, reach, views, interactions, daily reach, new followers, countries, last 12 posts;
     FB Page followers, media views, engagements, page views, daily views. FB per-post for posts not published via the
     app needs `pages_read_user_content` (app review). The merged version 500'd on every call (scope spread into Prisma
     `where`); fixed. IG day labels kept as the day itself (today's partial value is stamped today).
   - 4-lens reviews done for batches 2–4; fixes landed (publish form pictures `b4c52cf`, request id per channel
     `082c62c`, creator prompt `0fce6b8`). Open nits: listPosts takes one channel (Meta = several lookups), alt-text
     warning on text-only written posts, `NewPostInput.channel` literal instead of `AI_POST_CHANNELS`.
   - Throwaway-DB recipe: set BOTH `DATABASE_URL` and `DATABASE_URL_UNPOOLED` to the test URL for `prisma migrate
     deploy`; the schema's directUrl is the unpooled one, so setting only the first points the deploy at the dev DB.
7. **Late afternoon 2026-11-27 (all merged on `main`, unpushed):**
   - **Analytics page** `/social/analytics` (web `798e63d` + fixes `661460a`): rail of six channels, one-click switching
     (URL `?account=&days=`, no reload), shared components in `components/social/analytics/`, logic in
     `lib/analytics-channels.ts`. Live: Instagram (thumbnails via server `dca4570`), Facebook Page (per-post needs
     `pages_read_user_content` → notice), Pinterest (server `82aef47`; tiny numbers today), Threads (not connected).
     LinkedIn/X: shared "published by hand" state with upcoming posts. Previous-period change only for additive metrics
     at 7/14 days. Channels page has an Analytics button and a compact summary section.
   - **Agents phase 1** (server `3fa7995` + fixes `ddbc11f`, web `9f649e5`): every Planner start chains (runs route
     `runInput()` defaults `chain:true` unless `chain:false`); optional `channels` scope enforced in code and passed down
     brief → creator; per-brand Planner advisory lock (`pg_advisory_xact_lock`, mock-tested only — needs a real-Postgres
     test); scoped run that plans 0 → NothingToDo (refunded). Web: "Plan with agents" dialog, entry points on /social
     ("Create with agents"), calendar ("Generate with agents"), channel calendar, empty state.
   - **Workflow card** (web `213a073`): next-action banner (blocked → waiting brief/draft "Run the chain" → shortlisted
     → new ideas → approvals → create), five stage cards with run state separate from workload, Analyst separate.
     Counts are brand-wide current queues. In flight at 17:05: stage clicks open a side peek on the same page
     (branch `agent-peek`).
   - **Product-aware workflow plan** `docs/superpowers/plans/2026-11-27-product-aware-content-workflow.md` with the
     owner's answers at the end. Phase 1 done. **Phase 2** (ContentWorkflow table + workflowId/connectionId/productIds
     columns, `server/content/workflow.ts`, routes, locked product ids in the Brief writer) in flight at 17:05 on branch
     `workflow-p2` (`Desktop\sma-p2\server`); its migration needs the owner's OK before `migrate deploy` on dev.
   - Owner still to confirm: whether Brief → Creator → Quality should pause for a person between stages (answer 2).
8. **~17:40 2026-11-27, still open:**
   - Web on `main` (unpushed): agent peek on calendar and /social (`c434e59`), run's posts listed and opened in place
     (`d62b7c8`), Ideas panel copy (`a1fd6a5`), "Show on calendar" in the post view → `/calendar?post=&at=YYYY-MM` opens
     Month on that month (`4e933a5`, browser-checked).
   - **Phase 2** on branch `workflow-p2` (`Desktop\sma-p2\server`), NOT merged: ContentWorkflow service + routes
     (`content-workflows`, PATCH cancel/approve/retry), gates REVIEW_PLAN and REVIEW_BRIEFS (owner: one approval after
     each agent), product ids locked through the chain, flat Planner charge. Review found: plain (non-workflow) sweeps
     brief/draft a workflow's posts at a gate (fix: `workflowId: null` on non-workflow sweeps), concurrent Planner
     retries can go unpaid (fix: per-workflow lock), 0-post workflow shows DONE, archived chosen products kept. Fixes
     were in progress at 17:40.
   - **Migrations:** `20261127180000_content_workflow` APPLIED to dev (owner OK, 17:15). `20261127190000_content_workflow_review_briefs`
     (one `ALTER TYPE … ADD VALUE 'REVIEW_BRIEFS'`) NOT applied — needs the owner's OK.
   - **To merge Phase 2:** merge `workflow-p2` into server main; stop the server dev shell; `prisma migrate deploy` (only
     with the owner's OK for 190000); `prisma generate`; restart; `npm run sync:shared` with MOBILE_DIR set to a scratch
     folder; check the web copy of `shared/` matches; the worktree's node_modules is a real folder (private
     `@prisma/client`) — delete the folder, don't treat it as a junction.
   - Next phases (plan doc): 3 selectors/wizard (product picker, destinations, idea review UI for the gates), 4 channel
     variants + `connectionId` used by auto-publish, 5 product-aware Quality rows, 6 entry points/filters, 7 timeline,
     8 Analyst loop. Owner answer 6 (disconnected channel → future-dated drafts get a notification + attention badge on
     /social; past dates nothing) not built yet.

## Monday start here (written 2026-11-27 ~17:50 IST)

**Pushed to GitHub on Friday evening** (server and web `main`, if the push succeeded — check `git log origin/main`):
everything from 2026-11-27: Social landing, Overview gaps, Tasks calendar, SEO depth, CRM Phase A, Channels page and
channel calendars, channel batches 1–4, analytics page (all six channels), agents phase 1 (full chain from the web),
workflow card + agent peeks, "Show on calendar", product-aware workflow Phase 2 (server only, no web UI uses it yet).
Production builds (`next build` in clean worktrees `Desktop\sma-build\{server,web}`) and full unit suites passed first.

**Deploy (the owner does it on EC2; see `docs/DEPLOY_EC2.md`):**
1. `prisma migrate deploy` — about 21 migrations from 2026-11-27, including `20261127180000_content_workflow` and
   `20261127190000_content_workflow_review_briefs` (one `ALTER TYPE … ADD VALUE`; NOT yet applied on the DEV DB —
   apply it on dev too before testing workflows: stop server, `npx prisma migrate deploy`, restart).
2. Turn the `crm` flag on for B&C; `npm run reset:shopify-orders -- <brandId>` for B&C.
3. Env: `PLANNER_HAND_CHANNELS` stays off (owner: leave LinkedIn and X out of agent planning for now).

**Agent drawer: merged and pushed at ~18:00 (web `4cc90f9`; drawer-a + drawer-b; tsc, 932 tests, production build and a six-drawer browser check passed). Below is kept for the record:**
- Agent drawer redesign (owner brief: `C:\Users\INTEL\AppData\Local\Temp\claude\510d4fc7e483f2e2\cf5a7854-35c2-4d5b-a146-db5d9df2bbfb\scratchpad\briefs\agent-drawer-brief.md`
  — copy it into `docs/` on Monday; the scratchpad may be cleared). Two parallel branches in web:
  `drawer-a` (`Desktop\sma-drawer-a\web`: shared drawer with Overview/Outputs/Activity tabs, Planner, Brief writer,
  Creator, Analyst, collapsible logs; it creates PLACEHOLDER `components/agents/drawer/scout-outputs.tsx` and
  `quality-outputs.tsx`) and `drawer-b` (`Desktop\sma-drawer-b\web`: the real versions of those two files). Merge A
  first, then B (B's files replace A's placeholders), run checks, review (4 lenses), browser-check all six drawers on
  /calendar and /social.
- Worktrees to remove after: `sma-p2\server` (its node_modules is a REAL folder with a private @prisma/client —
  delete the folder, don't unlink), `sma-build\{server,web}` (junctions), `sma-peek\web`, `sma-drawer-a\web`,
  `sma-drawer-b\web` (junctions). Branches `workflow-p2`, `agent-peek` can be deleted once merged.

**Next work, in order (plan: `docs/superpowers/plans/2026-11-27-product-aware-content-workflow.md`, owner answers at
its end):**
1. Finish and merge the drawer redesign.
2. Phase 3: the "Create with agents" wizard on the new `content-workflows` API — destinations, products (manual /
   catalogue / none), ideas, and the approval screens for each pause (REVIEW_PLAN, REVIEW_BRIEFS; REVIEW_IDEAS and
   Scout start are not built server-side yet). Then the workflow card's scope line.
3. Phase 4: per-channel variants, use `ContentItem.connectionId` in auto-publish and the schedule dialog.
4. Owner answer 6: disconnected channel + future-dated drafts → notification + attention badge on its /social row.
5. Phases 5–8 (product-aware Quality rows, calendar filters, post timeline + retries, Analyst loop).
6. Small: the "attribute mismatch" hydration warning on every page (pre-existing).

## End of day 2026-11-30 (written ~16:40 IST)

**State:** server `main` 88ed1c8 (55 ahead of origin), web `main` 76276f0 (63 ahead). NOT pushed. Dev DB has every
migration, including today's `20261130300000_youtube` and `20261130500000_content_product_ids_gin` (applied with the
owner's OK). Mobile untouched (web-only rule); its `shared/` copy is behind the hash on purpose.

**Merged today (all reviewed with the four lenses, unit + DB suites green except the date-bound
`tests/content-owner.test.ts`, which fails on any main today because its campaign ends 2026-11-30 19:00 UTC; and the
timing-flaky `tests/crawl.test.ts`):**
- Workflow Phase 3: "Create with agents" wizard (destinations, products brand/manual/Scout, ideas, schedule), Scout
  inside a workflow, review gates REVIEW_IDEAS / REVIEW_PLAN / REVIEW_BRIEFS, scope line on the card.
- Old buttons through workflows: Ideas "Plan posts", Scout drawer "Plan", card "Write the briefs" (start "brief",
  claims waiting posts under a per-brand lock) / "Review the briefs"; a Planner single run is chain:false.
- YouTube: OAuth (youtube.upload + readonly, reuses GOOGLE_CLIENT_ID), YOUTUBE_VIDEO channel, New post from a reel or
  an uploaded clip up to 2 GB / 60 min (browser → storage, MP4 probe by ranged reads), resumable 8 MiB upload with
  lost-job resume, Short detected from the file, "#Shorts" added. Owner's Google Cloud to-do: enable YouTube Data API
  v3, add both scopes, redirect `<API origin>/api/v1/integrations/youtube/callback`, test users, verification.
- Pinterest: `PINTEREST_API_BASE` (production or `https://api-sandbox.pinterest.com/v5` only; sandbox needs its own
  OAuth per Pinterest docs → reconnect after switching), "New board" in the publish panel, visible reasons why
  Publish is disabled, secret-board scopes (owner kept them), 20 s cap on loading boards. Owner is applying for
  Standard access (trial blocks pin creation in production).
- Legal pages `/privacy`, `/terms`, `/data-deletion` (public): every connected service, customer records, retention
  as `server/crm/retention.ts` does it, a YouTube & Google user data section (Limited Use). Set `LEGAL_CONTACT_EMAIL`
  on EC2.
- Calendar Phase 6: filters by product (`cf_product`, ≤5, `shared/products.ts MAX_FILTER_PRODUCTS`, sibling variants
  match; GIN index on productIds) and by agent stage (`cf_stage`); Month cards show the stage, product on hover; list
  rows/popover show both; a day's popover "Create with agents" presets the first day (tomorrow..60 days, UTC); a
  campaign-filtered calendar presets the campaign; "Create posts with AI" on /social rows (Meta, Instagram, Pinterest,
  Threads only). Month view starts the Content workflow panel collapsed (own remembered state).
- Publishing to the planned account: autoPublish uses `ContentItem.connectionId` exactly (no fallback); draft-only
  workflow posts (workflowId set, connectionId null, start ≠ "brief") never auto-publish; schedule dialog preselects
  the planned account (`plannedConnectionId` on the detail).
- Workflow card: "Try again" for a failed step (price shown when paid), "Past workflows" list (latest 20).
- Fixes: plain sentences for every bad field on New post; Approve disabled for a draft's own author with the reason;
  hydration — `useJob` returns null while hydrating, and the shell layout wraps AssistantProvider/TopBar in fragments
  (React 19.2 replay drops sibling position; not reproducible on demand — watch for "attribute mismatch").
- Four-lens review fixes: a superseded YouTube runner can't settle a resumed upload; paid unwritten stories stay out of
  brief starts; a refunded paid Brief writer retry is charged; workflow-held ideas are released on approval/cancel;
  YouTube tokens refresh mid-upload; fewer member reads.

**Open for the owner:**
- Push + deploy (EC2): apply the two new migrations before the server starts; then the older Friday steps (crm flag for
  B&C, `reset:shopify-orders`).
- Decide: start day in the brand's time zone vs UTC; double credits (single Planner run 5 + Write the briefs 5 vs
  Create with agents 5); Pinterest planned board following the scheduled board.
- Campaign preset is only partly honoured (Planner: live campaigns in its 30-day window, ≤2 campaign posts; Scout
  ignores it).

**Next (from the brief-vs-code audit, in order):** edit rows at REVIEW_PLAN; Phase 5 product checks + 2-rewrite cap
(owner answer 4); owner answer 6 (disconnected channel badge/notification); preferred days/times; per-post timeline
(AgentEvent index); Phase 8 Analyst notes into Scout/Planner. Listing status for past workflows is the stored status
("Started" for running ones) — compute it server-side later.

**Test assets:** Playwright specs in web `e2e/` (calendar, workflow, youtube, legal, legal-more, phase6 pending merge)
read `E2E_CALENDAR_BRAND`, `E2E_YT_BRAND`, `E2E_YT_REEL`, `E2E_WORKFLOW_BRAND`, `E2E_EMPTY_BRAND`,
`PLAYWRIGHT_BASE_URL`. A local fake S3 is in `Desktop\sma-e2e\fake-s3.mjs`. The PC blue-screens under load (see
memory "PC crashes"): after a crash check `.git` indexes, NUL-filled files, and `apps/web/.next/cache/images`.

## Late 2026-11-30 (17:30 IST): after the end-of-day note

**State:** server `main` df76334 (73 ahead of origin), web `main` f863777 (87 ahead). NOT pushed. Dev DB has two more
migrations (owner OK): `20261130600000_notification_workflow_kind` (NotificationKind WORKFLOW) and
`20261130600100_notification_workflow` (Notification.workflowId FK cascade + index, Notification.data jsonb). On EC2 apply
all of today's migrations before the server starts. Shared hash 424e6b6a… (mobile's copy is behind on purpose).

**Merged since the end-of-day note (each four-lens reviewed; full unit suites green except the date-bound
`content-owner.test.ts`):**
- Second-review and tester fixes: draft-only explicit on workflow targets (`WorkflowTarget.draftOnly`); ideas held by a
  workflow can't be planned elsewhere (Planner + drawer); a cancelled workflow gives its planned ideas back; Try again
  targets the step the server will run; Past workflows shows live status + post counts (`derive()` shared by
  `workflowStatus`/`listWorkflows`); YouTube upload rides out a token-read blip; lost-job race picked up; refund line only
  when refunded; Month cards show the stage first (short forms on narrow cells), filter row fits at 1440, no "Create with
  agents" on the person's own today, one 24-h time format.
- Background workflow experience (owner brief, cut to core for the 17:50 stop):
  - Workflow dialog redesign: five-stage timeline from real data ("Stage N of M", progress = stages done, 100 % only at
    DONE), breathing sparkles + spinner (off under reduced motion), "Waiting for your approval" at gates, "Continue in
    background" primary, Cancel separate + confirmed; Escape/X/outside-click never cancel (checked live: zero PATCHes).
    `?workflow=<id>` on /calendar and /social reopens it.
  - Header activity indicator beside the bell: "N workflows running · N waiting for your approval", panel of active +
    recent workflows with "View workflow →". Polls the shared `content-workflows` list (5 s while running, 60 s idle).
  - Workflow notifications in the bell (persisted, deduped `WORKFLOW:<user>:<workflow>:<event>:<newest run>`): ideas /
    plan / briefs ready, drafts ready, drafts need attention, step failed, needs attention, cancelled by someone else.
    Emitted by the engine after a run settles (never throws). Marking a WORKFLOW group read requires its workflowId.

**Left from the background-workflow brief:** "workflow started" toast and "completed" summary notices; browser push
(optional, not built); per-row agent + "Stage n of m" in the activity panel (needs the list to send stages); the 390 px
header has one tool too many when the indicator shows; a Playwright pass over the new dialog/indicator/bell together.
Reviewer LATER items: bell unread groups now one per workflow (comment in `notifications/list.ts` outdated);
`notifyWorkflowSettled` costs 4–8 queries per run end; possible wrong "failed" notice with parallel Creator rounds;
`lib/workflow-progress.ts WAITING_FOR` mirrors the server's mapping by hand.

**Test folders kept:** `Desktop\sma-t2` (env with mock AI, seed `seed/seed-t2.sql`, branch `e2e-final` with
`phase6.spec` + stale-spec fixes, NOT merged; a patch for the new Month card markup is in the session scratchpad
`phase6-spec-patch.diff`) and `Desktop\sma-e2e` (fake S3). Docker test DBs from today can be dropped.

## Evening 2026-11-30 (~17:55 IST): workflow dialog animation

Web `main` now has the owner's motion brief, cut to core: an animated AI core (`components/workflow/agent-core.tsx`,
`lib/agent-core.ts`; per-agent motif, still in every non-running state), an animated stage pipeline
(`lib/workflow-motion.ts`; running border, drawn checks, connector fill + travelling light, current-stage shimmer, one-
shots only on real data changes), the dialog entrance (`overlayClassName` on DialogContent, `wf-dialog`/`wf-scrim`), and
a live activity feed (`components/workflow/workflow-activity-feed.tsx`, `lib/workflow-events.ts`: whitelisted AgentEvent
messages in plain words, via the existing `agent-events` endpoint, one extra request per poll while a stage runs). CSS
only, ink/stone (no purple), everything still under reduced motion. Four-lens reviewed; fixes in. NOT browser-checked.

Left: the DONE output count + next action and the headline crossfade; feed row blinks out between runs (hold last lines);
optional upgrade: latest events inside the workflow view (one request, server-side sanitizing); no agent logs granular
steps like "Reading product catalogue" — add real events to the agents if wanted. Lesson: after a CSS merge, parse it
(`node -e "require('postcss').parse(...)"`) — a split block took the web dev server down for a few minutes today.

## Final 2026-11-30 (~17:55 IST)

Merged after the evening note: the DONE summary in the workflow dialog ("N drafts ready for approval · N need attention ·
N approved", "No drafts were made"; primary "Review drafts"), the feed holding its last lines dimmed between runs (fixed
row height, cleared when the workflow stops), and real step events from Scout ("Analysing business context", "Reading
the product catalogue" in manual/scout product modes, "Evaluating content opportunities"), Creator ("Writing/Revising the
<channel>: T") and Quality ("Checking product claims: T" / "Checking the draft: T"), mapped in `lib/workflow-events.ts`.
Production builds of the final mains passed (web 5447581, server 0d0368e) in a clean temporary worktree; web 1080 tests,
server 2419/2420 (date-bound test). Not pushed: server and web are well over 100 commits ahead.

Still open: headline crossfade; Planner and Brief writer step events; server tests for the new step events; the feed's
fixed row height (4.75rem) is unverified in a browser and stays blank when a run logs nothing yet.

## Next session: start here (written 2026-11-30 ~17:55 IST)

**Pushed:** server and web `main` were pushed to GitHub at the end of 2026-11-30 (check `git log origin/main -1`).

**Deploy (EC2, owner):** apply all four new migrations before the server starts — `20261130300000_youtube`,
`20261130500000_content_product_ids_gin` (CREATE INDEX CONCURRENTLY, alone in its file),
`20261130600000_notification_workflow_kind`, `20261130600100_notification_workflow` — then `prisma generate`, start the
server, then web. Set `LEGAL_CONTACT_EMAIL`. Leave `PINTEREST_API_BASE` unset in production (sandbox only on dev).
Older steps still owed: `crm` flag on for B&C, `npm run reset:shopify-orders -- <brandId>`.

**Owner to-dos outside the code:** Google Cloud for YouTube (enable YouTube Data API v3, add `youtube.upload` +
`youtube.readonly`, redirect `<API origin>/api/v1/integrations/youtube/callback`, test users, verification); Pinterest
Standard access (Pin creation + Reporting); Meta app roles/Page for Facebook; PC crashes → BIOS update then CPU warranty.

**First things to check in a browser** (nobody has seen them on screen): the Create with agents dialog while a workflow
runs (AI core, pipeline, feed, DONE summary), the header activity indicator, workflow notices in the bell, Month view
cards at 1440, the Pinterest publish panel's New board.

**Open decisions:** start day in the brand's time zone vs UTC; double credits (single Planner run + Write the briefs vs
Create with agents); Pinterest planned board following the scheduled board.

**Next work (in order):** headline crossfade + Planner/Brief step events + server tests for step events; edit rows at
REVIEW_PLAN; Phase 5 product checks + 2-rewrite cap; owner answer 6 (disconnected channel badge/notification);
preferred days/times; per-post timeline; Phase 8 Analyst notes; the activity panel's per-row stage; 390 px header fit.

**Known test quirk:** `tests/content-owner.test.ts` "planner posts take the user who started the run" is date-bound
(fixture campaign ends 2026-11-30 19:00 UTC) — fix its fixture to a relative date.

## What is still remaining: content calendar and CRM (written 2026-11-30 ~18:00 IST)

### Content calendar and the agent workflow
Plan: `docs/superpowers/plans/2026-11-27-product-aware-content-workflow.md` (owner answers at its end). Phases 1–3 and
Phase 6's calendar items are DONE. Left, in suggested order:
1. **Edit the plan at REVIEW_PLAN (Phase 4, M):** today a person can only approve or cancel the whole batch. Wanted:
   remove a row, change a row's product or account. Needs a PATCH contract action and the review UI.
2. **Phase 4 rest (S–M):** per-channel variants from one idea (one product × several destinations, each with its own
   checks and approval), a per-plan cap and a preview count before Start.
3. **Phase 5, product-aware Quality (M):** checks for the right product, the product named, a working product link and
   "needs confirmation"; `productFacts` gains url and description; the content prompt bumps a version; **owner answer
   4**: at most 2 automatic rewrites after a Quality blocker, then "Needs attention" with the findings, the suggested fix
   and a Rewrite button (today only `CHAIN_ROUNDS` bounds rewrites).
4. **Owner answer 6 (M):** a post planned for a disconnected channel with a future date → a notification plus an
   attention badge on that channel's /social row (nothing for past dates).
5. **Calendar leftovers (S):** campaign preset only partly followed (the Planner uses it only for live campaigns in its
   30-day window and adds at most 2 campaign posts; Scout ignores it); preferred posting days/times in the wizard; a
   campaign picker in the wizard; start day in the brand's time zone instead of UTC (owner decision; it also changes
   when the Planner places posts, today 09:00 UTC); 6-week months at 1440 px stay below the 85 px cell target; with a
   long filter value chosen the filter row still wraps at 1440.
6. **Phase 7, monitoring (L, migration):** a per-post timeline (idea → planned → brief → draft → checked → approved →
   published) needing an `AgentEvent @@index([entityType, entityId])`; the activity panel's per-row agent and "Stage n
   of m" (the list needs to send stages).
7. **Phase 8 (S):** the Analyst's learning notes fed into Scout's and the Planner's prompts.
8. **Workflow dialog polish:** headline crossfade; Planner and Brief writer step events (+ server tests for the step
   events); the feed's fixed row height unverified; "workflow started"/"finished" notices; browser push (optional); the
   390 px header has one tool too many when the activity indicator shows.
9. **Reviewer LATER items:** bell unread groups now one per workflow (update the comment in `notifications/list.ts`, cap if
   it grows); `notifyWorkflowSettled` costs 4–8 queries per run end; a possible wrong "failed" notice with parallel
   Creator rounds; `lib/workflow-progress.ts WAITING_FOR` mirrors the server mapping by hand; the feed reads the whole
   run log per poll (upgrade: latest events inside the workflow view).
10. **Open owner decisions:** double credits (single Planner run 5 + Write the briefs 5 vs Create with agents 5); a
    Pinterest post's planned board following the board it's scheduled on.

### CRM
Plan: `docs/superpowers/plans/2026-11-27-crm.md`. **Phase A is merged** (customers, companies, logged conversations,
follow-up tasks, deals pipeline New→Contacted→Proposal→Negotiation→Won/Lost, quotes, retention 13 / 24 months, erase and
export for Owner/Admin, `/crm` with Follow-ups, Customers, Pipeline, Quotes and a Companies view). Its migrations are on
the dev DB. Left:
1. **Turn it on for B&C:** the `crm` web flag for B&C on the deployed app (owner decision O1: Phase A ships first).
2. **Phase A small extras (S):** create or erase a company from the Companies view; a `?company=` deep link; a
   conversation search endpoint.
3. **Owner answers still open:** keep accepted quotes through retention (today: kept unless a person asks to be
   erased); erase/export only for Owner/Admin (today); Approvers can't start conversations or use AI drafts (today).
   Also: B&C's privacy notice must name this tool, OpenAI and Neon (check Neon's region).
4. **Phase B: Instagram DMs and Messenger (7.5 d, not built):** a webhook writing `Conversation`/`ConversationMessage`
   with channel INSTAGRAM/MESSENGER, Meta's conversation id as one new nullable column, linking to a customer by exact
   identity, the Meta purge limited to that connection, the web inbox as the follow-up queue filtered to Meta channels,
   and the 24-hour reply window (Human Agent tag up to 7 days, only after App Review). For B&C alone it needs no App
   Review once B&C's Instagram/Page admins have a role on our Meta app; for other brands it needs App Review, Business
   Verification and Tech Provider status (plan 2–4 weeks).
5. **Phase C: customers from the store (4 d, not built):** `GET /api/partner/customers` from AskCart upserting customers
   with SHOPIFY/EMAIL/PHONE identities (merge suggestion on a matching email), compliance webhooks, order references on
   the customer page; fallback: a custom Shopify app on B&C's store (protected customer data Level 2). Until then,
   retention skips customers imported from Shopify (the privacy page says they're deleted on request).
6. **Phase D: a Gmail inbox (4 d + Google's verification, not built):** a separate `GOOGLE_GMAIL` connection, history
   polling or Pub/Sub into conversations (channel GMAIL, one enum value), plain text capped at 4,000 characters. Only
   cheap if B&C is on Google Workspace (Internal app); otherwise restricted-scope verification plus a yearly CASA, or the
   simpler forwarding/BCC address.
7. **Questions for B&C / AskCart (they unlock B–D):** is B&C's Meta business verified and who admins their Page and
   Instagram; will AskCart send customer records; is B&C's email on Google Workspace.

## Next session: start here (written 2026-12-03 ~16:15 IST)

**Merged to `main` today (both repos):**
- CRM Phase A extras;
- workflow polish;
- plan-post editing, with Remove confirmed and a manual workflow's post keeping at least one product;
- Phase 5 product checks, the 2-rewrite cap and Needs attention;
- the strict link allowlist: the verified brand site plus real catalogue product URLs, with Pinterest pins allowed to use the brand site;
- PDF review items 1, 2, 4 and 5:
  - item 1: the Ideas platform filter, with server-side paging and counts;
  - item 2: the review-post header chips;
  - item 4: Pinterest Trial access;
  - item 5: Meta reconnect and permission states;
- the tester's fixes: header fit at 360–390 px, 24-hour times, month cards;
- the notification panel, part 1;
- carousel pictures added as a new draft (PDF item 3);
- post dates.

**Approved-media rule (owner, mandatory):** only the approved version's `photoKeys` are published.
- `schedulePublication` refuses `imageLinks` and `imageUrl`, and any `mediaKeys` not on the approved version, including on drafts that name none.
- `executePublication` checks again at posting time, which covers attempts booked before this rule.
- Hand-written drafts send `photoKeys: []` from their first save.
- The publish form has no links box and no free uploads any more.

**Post dates:**
- **What it covers:**
  - set, change or clear a post's date at every editable stage. This needs `content.create`. No new version, Quality run or approval change.
  - Move a scheduled post. This needs `publish.execute`. It runs in one transaction under the post's lock, with the old attempt cancelled by compare-and-set, so the attempt id works as the fencing token.
  - a new attempt and job are created, and Move is refused while an attempt is PUBLISHING, PENDING_VERIFY or PARTIAL.
  - a partial unique index allows one SCHEDULED attempt per post.
  - every change goes to an `AuditEvent` (`content.date.*`).
  - a `POST_DATE` notice goes to the approver.
  - Add date in the panel header for undated posts.
  - New post always offers a date.
- **Past dates:** a draft may have one, with a warning, and it never auto-publishes. A Move refuses past times.
- **Code:** `server/services/post-date.ts`, `shared/post-date.ts`, `web/components/workspace/post-date-field.tsx`.

**Deploy (EC2, owner). Order matters:**
1. Migrations `20261203100000_notification_post_date_kind` and `20261203100100_one_scheduled_attempt`. These are **already applied to the Neon dev DB** (2026-12-03 ~16:00), after a duplicate check that found 0 rows. On any other database, run the check first:
   `SELECT "contentItemId" FROM "PublicationAttempt" WHERE status='SCHEDULED' GROUP BY 1 HAVING count(*)>1` must return nothing.
2. Run `prisma generate`.
3. **Start the server, then the web, back to back.** New web on the old server shows unfiltered ideas with no paging.
4. The old EC2 server tolerates the new enum value and index.

**Environments:** EC2 and local dev share the Neon dev DB, and EC2's worker runs queued jobs with the real OpenAI key. Today that caused 1 Planner call and 2 `quality.review` calls from local testing. Since then, all tests, agent browser checks and reviews use the local Docker Postgres `sma-testdb`:
- port 55432, user and password `postgres:test`;
- `sma_local` is a copy of dev, and `sma_local_tpl` is the pristine template;
- DB tests use fresh `sma_test_*` databases.

**Before customers:** separate the dev, staging and prod databases and workers, and put an environment id on jobs.

**Owner to-dos outside the code:**
- Meta: app roles for the B&C admins, and Live mode.
- Pinterest Standard access.
- Stop or pause the EC2 worker while local testing shares Neon.
- Separate the environments.
- Consider rotating `AUTH_SECRET`: a subagent minted local 1-hour session cookies with it for browser checks against `sma_local`. Nothing left the machine.

**Tomorrow, in order:**
1. **Strict approved video for non-Studio Reels (owner decision):**
   - record the exact video asset in the draft version;
   - validate the asset, version, workspace and brand right before publishing;
   - reject publish-time `videoUrl`;
   - a changed video makes a new version, re-runs Quality and needs a new approval;
   - keep Studio and non-Studio Reels publishing working;
   - test direct API calls, stale versions, cross-brand assets, missing video records and retries.
2. **Notifications part 2.**
3. **Post editor:** review the read-only report (scratchpad `post-editor-review.md`, copied below if kept) with the owner before building.
4. **Calendar drag-and-drop:** it can call the same `set-date` action.
5. **Post-date follow-ups:**
   - New post uses the brand zone instead of the browser's;
   - should New post allow past dates?
   - the approval line should say when auto-publish is off (review L3: `decide` doesn't compare the date the approver saw);
   - automatic PENDING_VERIFY reconciliation with the provider, if the owner wants it.
6. **Review lows:**
   - a PNG-only Instagram carousel has no room to add JPEGs (`release-panel.tsx` counts unusable pictures);
   - Quality runs `productsAtLinks` once per post;
   - the dialog close X is 24 px on touch (`components/ui/dialog.tsx:27`);
   - the closed assistant `<aside>` stays in the DOM with `role=dialog` on phone.
7. **`e2e-1203` branch (web `workflow-states.spec.ts`, server seed and unseed):**
   - update the stage pills, which now read "Writing drafts" and "Checking drafts";
   - add a database-host guard like `seed-story`'s;
   - then merge.
8. **`calendar.spec.ts:249`, Month fills the page:** fails at 1280×720 and on 6-week months at 1440×900. It also fails at 5447581, so it isn't from today. Fix the layout, or revisit the limits.
9. **Earlier follow-ups:**
   - a bare own domain without https is refused;
   - `POST_LINK` is quadratic;
   - Radix Popover for the bell;
   - compact month cards at 1280;
   - the bug 8 layout jump;
   - mobile's copy of `shared/` is stale.

**Gotchas learned today:**
- Worktrees share `node_modules` through junctions, so `prisma generate` in one changes the client for all. It fails with EPERM while a dev server holds the engine DLL: stop 3101, generate, restart.
- `next build` in a junction worktree writes a stray `Social Media Agent/apps/*/node_modules` folder inside the worktree. Never `git add -A` there.

### Added later on 2026-12-03 (after the section above)
- **Media guard:** a `videoUrl` is refused on every post that isn't a Reel, and repeated `mediaKeys` are refused. Both are checked at scheduling and again at posting.
- **Small fixes merged:**
  - a PNG-only Instagram carousel can swap in JPEGs; the PNGs come off the new draft;
  - Quality reads product links once per run;
  - close buttons are 44 px on touch;
  - the assistant panel is `role=dialog` only while open;
  - New post uses the brand zone, read from the campaigns list, the only web read that carries it today;
  - the `e2e-1203` workflow-states walk is merged, its seed refuses non-local databases, and it passes 26/26 on `sma_local`.
- **Web fix:** opening Edit on a draft no longer counts as unsaved changes. The saved body's `photoKeys` made it always "dirty", so every reload asked first.
- **Post editor:**
  - the review is in `docs/reviews/2026-12-03-post-editor-review.md`;
  - the owner approved architecture A + C: the review drawer stays, and a full-page editor is added, driven by one shared `CHANNEL_SPEC`;
  - order of work: integrity (B-S1, B-S3, B-S4, B-S6), then B-S5 and B-S7, then B-S8, then dates (B-F1–F3), then the shell, `PostView` and `CHANNEL_SPEC`, then the UI;
  - an implementation plan and a four-lens review of it are being written.
- **Owner request: a site-styled "unsaved changes" bar instead of the browser's "Reload site?" box.**
  - The browser's own prompt can't be replaced for toolbar reload or tab close.
  - What we can do: a styled bar while there are unsaved changes, a styled dialog in place of `window.confirm` for in-app navigation, and an intercept of F5 and Ctrl/Cmd+R while dirty.
  - It's its own small change, in the plan.
- **Tomorrow's list above:** items 6 and 7 are done.
- **Date editor fix (web):**
  - separate date and 24-hour `HH:mm` time fields;
  - "Enter a valid date" for a bad year or date, and the clock-change message only for real DST gaps;
  - "New date (not saved yet)" while editing, and "Saved · Thu, 3 Dec 2026 · 14:30 IST";
  - the zone is shown with its offset.
  - Checked: 14:30 Kolkata stores 09:00Z, and 14:30 Paris stores 13:30Z.
  - Still open:
    - `release-panel.tsx:610`, `:863` and `crm/follow-ups/log-message.tsx:51` still accept six-digit years;
    - New post from a day in a Paris-zone brand prefills 05:30 (pre-existing).
- **Started on branches, not merged:**
  - `reels-strict-video` (PR-0);
  - `approval-pinned` (PR-3 and PR-4);
  - `unsaved-bar` (PR-U).
  - The four-lens review of the post editor plan is in progress; its output goes to `docs/reviews/2026-12-03-post-editor-plan-review.md`.
- **The master plan catalogue:** `docs/PLANS_CATALOGUE.md`.

## Next session: start here (written 2026-12-03 ~17:15 IST)
**Merged to `main` this evening, after the 16:35 push:**
- `reels-strict-video` (server and web), with the `key={version}` fix on `ApproveForm`;
- `unsaved-bar` (web);
- the date-year cap (`components/ui/input.tsx`);
- the test config with `OPENAI_API_KEY` empty.

**Checked on the merged code:** server 781 DB tests and 2653 unit tests pass; web 1230 tests pass. An end-of-day four-lens review is in `docs/reviews/2026-12-03-end-of-day-review.md`.

**Reels:**
- A rewrite carries the video over and needs "Keep this video" (`keepVideo: true`, otherwise 409 `approval.keepVideo`).
- A new `reel` upload kind (`reels/uploads`) checks Meta's Reels specs at upload: MP4 or MOV, 300 MB, 3 s to 15 min, 1920 px wide at most, aspect ratio 0.01:1 to 10:1.
- Quality blocks a Reel with no video (`person: true`).
- Non-Studio Reels are now auto-booked on approval.
- Deploy server and web **together**.
- Phone gaps: no `keepVideo`, no Reel upload, and `videoUrl` gets a 400.
- Lows still open:
  - the audit records `keepVideo` even when the video wasn't carried;
  - Reel and YouTube uploads share one rate-limit bucket and `youtube.*` error codes.

**Unsaved bar, open:**
- Without the Navigation API (Firefox, Safari), Back after Discard relies on `popstate` timing; unverified.
- The Overview's `popstate` sets `popped` even for hash-only moves.
- Date edits show "this editor" with Save and Discard disabled; pass a label and save or discard options from `post-date-field.tsx`.

**Branches NOT merged:**

| Branch | State | Next step |
|---|---|---|
| `approval-pinned` (server + web) | Reviewed twice; sound on its own | **Conflicts with main** (web `release-panel.tsx`, `content-panels.tsx`; server `route.ts`, `publishing.ts`). When rebasing, **remove main's `key={version}` on `ApproveForm`** (it re-pins to the new version, so the banner never shows) and instead reset `keepVideo` inside "Show vN". The reel page's poll stops after render, so the banner doesn't show for other people's edits there (the server 409 still blocks). `heldFor` rarely triggers. |
| `calendar-brand-tz` (web 30c305d) | Code and unit tests done | Browser check (New York browser, Kolkata brand), `e2e/calendar.spec.ts` regression, the panel header `day()` and `StageQueue` still on the browser zone (owner requirement 10) |
| `security-fixes-1203` (server + web) | H1 (invite pre-hijack) fixed, M1 daily cap of 20, M2 crawler ReDoS fixed | **Review: DO NOT MERGE YET.** Fix first. Not done either: 8-digit email codes (mobile has 6 boxes), admin password + code. Owner: Twilio Verify code length 8 |

**Owner decisions** are in `docs/reviews/2026-12-03-post-editor-plan.md` (the end section). They include:
- a date change during review is REFUSED, with an Override button behind a new permission;
- the bell notification for auto-publish failures;
- Facebook soft limits at 2,200 and 5,000;
- up to 10 products per post;
- the calendar time zone as a separate change.

**Security:** see `docs/reviews/2026-12-03-security-20.md`. EC2 checks for the owner:
- `CSRF_MODE` unset;
- port 3101 not public;
- a single proxy hop;
- the Node and nginx versions;
- `npm audit`.

**Plan status:** see `docs/PLANS_CATALOGUE.md`.

**`security-fixes-1203` review findings (fix before merging):**
- **High, a linked Google account survives the claim** (`accounts.ts:250`):
  - Auth.js links Google to the session cookie read with a bare `jwt.decode`, so even an ended session still counts.
  - Fix: delete the user's other `Account` rows and open reset tokens inside the claim transaction.
  - Also wrap `adapter.linkAccount` (`auth.ts:36`) to refuse a Google account whose email doesn't match.
- **Medium, the claim wipes real users' passwords:**
  - `emailVerified` was never set by invite acceptance, `resetPassword` (`accounts.ts:362`), the platform-admin script or web Google sign-up.
  - Fix: set it in `resetPassword` and in `events.createUser` (`auth.ts:90`), and decide on a backfill **before** deploying H1b.
- **Medium, the daily cap of 20 lets an attacker lock a victim out every day:** cap per email and IP, or void a code after 5 wrong tries.
- **Medium, the JSON-LD `@type` regex is still quadratic** (`crawl.ts:399`, about 20 s on 1 MB): bound it to `[^\]]{1,500}`.
- **Low:** `<[^<>]+>` changes `wordCount` on pages with a stray `<`.

**`security-fixes-1203` after the review fixes** (server d297728, 9d9fe5b, a3e25a1, 1fc6a24): server 2661 unit tests and 764 DB tests pass.
- **What the fixes do:**
  - the claim removes linked Google and phone accounts and voids reset links;
  - a Google link must be verified and match the user's email;
  - `emailVerified` is set by `resetPassword` and by Google sign-up;
  - a code is voided after 5 wrong tries;
  - the daily cap counts per email and IP;
  - the JSON-LD `@type` match is bounded.
- **BLOCKER before deploying it:** on the Neon dev DB, **8 of the 9 users** have a password and no verified email, so they would lose their password on their next Google or code sign-in.
  - The owner must review the list (`SELECT id, email FROM "User" WHERE "passwordHash" IS NOT NULL AND "emailVerified" IS NULL;`) and approve a backfill (`UPDATE "User" SET "emailVerified" = now() WHERE ...`) for the trusted ones.
  - Then merge, then deploy.
- **Still open:**
  - 8-digit codes need the server and the mobile code screen (`LENGTH = 6`) to change together;
  - the admin password plus code is proposed only;
  - Twilio Verify code length 8 is an owner console setting.

**`security-lows` migration:** `20261204100000_user_email_lower_idx` adds a hand-written expression index,
`User_email_lower_idx` on `lower("email")`, for `findUserByEmail`'s fallback. Like `Customer_brandId_name_key_idx` and
the `pg_trgm` ones, it must be removed from any future `prisma migrate dev` diff. Not applied to Neon.

## End of day 2026-12-04 (written ~14:30 IST)

**Nothing is pushed.** Server `main` is 83 commits ahead of `origin/main`, counting the two docs commits for this note; web `main` is 97 ahead (head `e2c6fe3`). Push only with the owner's explicit yes.

**Merged to main today** (merge commits, oldest first):

| Work | Server | Web |
|---|---|---|
| Security fixes (invite pre-hijack, claim, daily cap, crawler) | `ccc49bb` | `bc50c75` |
| Security follow-ups (seed/scripts mark email verified, Google link check ignores case) | `4e5c9c0` | |
| Approval pinning (approval only for the draft the approver saw, Show vN banner) | `67fc3b1` | `5545e10` |
| Typed approval note kept when Show vN pins a newer draft | | `d34c732` |
| Calendar in the brand's time zone | | `5fa0d8f` |
| Security follow-ups and lows (sign-in errors, invite code kind, claim drops push devices, case-insensitive email, `User_email_lower_idx`) | `8892860` | `760939e` |
| Content-list DB checks stub photo URL signing | `0d48522` | |
| Workflow rest (post timeline, Stage n of m, disconnected-channel notice and badge, agent events on posts) | `8e0d08e` | `119c00a` |
| Post editor PR-1, PR-8, PR-10 (exactly the approved pictures, `CHANNEL_SPEC`, LinkedIn and X by hand, auto-publish refusals in the bell) | `bf3b335` | `b0ce544` |
| Brand time zones (modern zone names, brand-local planner days, Settings → Time zone) | `4b28711` | `1bff5c2` |
| Review drawer (brief, checks, approval, publishing, timeline in one drawer) | `4f2a8ba` | `87d8c01` |
| Post editor PR-5, PR-6, PR-7 (one source of products, one planned date with full history, refused approval over a changed date unless confirmed, Schedule prefilled in the brand's zone) | `40c6cd1` | `e2c6fe3` |
| DB test config: dummy storage and secret keys, so only `TEST_DATABASE_URL` is needed | `1047573` | |

**Neon migrations applied today by the owner** (through `20261204160200`):
- `20261204100000_user_email_lower_idx` (hand-written expression index; keep it out of any future `prisma migrate dev` diff)
- `20261204130000_notification_publish_problem_kind`
- `20261204150000_agent_event_entity_index` (built CONCURRENTLY)
- `20261204150100_notification_channel_disconnected_kind`
- `20261204160000_content_item_product_ids_backfill`
- `20261204160100_approval_decision_scheduled_for`
- `20261204160200_content_approve_date_change`

**Final checks on main** (server `40c6cd1` → `1047573`, web `e2c6fe3`; all DB work on local Docker `sma-testdb:55432`, never Neon):

| Check | Result |
|---|---|
| server `tsc --noEmit` | clean |
| server `vitest run` | 2740 / 2740 (222 files) |
| server `eslint` | 4 errors, 24 warnings; the 4 errors are pre-existing in `tests/db/crm-ads-read`, `data-sources`, `task-assignment` (unchanged since review 1 of PR-5) |
| server DB tests (fresh `sma_test_final1204`, run in a worktree with no `.env`) | 901 / 901 (97 files) with a temp env file; after `1047573`, 901 / 901 with only `TEST_DATABASE_URL` set (before it, the one failure was `crm-deals`: no credentials key). DB dropped, env file deleted |
| web `vitest run` | 1370 / 1370 (137 files) |
| web `tsc --noEmit` | clean |
| web `eslint` | 0 errors, 4 warnings (pre-existing) |
| web check-shared (`SERVER_DIR` = main server) | ok, `9e35f501…` |
| web `next build` (throwaway worktree, `npm ci`) | passes; worktree removed |

**Browser check (Playwright, local stack)**: server and web dev from throwaway worktrees of main on 3201/3200, local DB `sma_browser_final1204` (migrated, `prisma/seed.ts`, scratch fixture: an approver, an ACTIVE Meta page, an APPROVED and an AWAITING_APPROVAL Facebook post at 09:00Z with brief, passing checks, agent events, and two notifications). Browser `timezoneId` Asia/Kolkata; the brand's zone was set to Europe/Paris through Settings → Time zone (saved as `Europe/Paris`).
- Overview: before the zone, "Times are in UTC: this business has no time zone yet" and 09:00 (14:30 your time); after, "Thu 10 Dec · 10:00 (14:30 your time)".
- Calendar list: 10:00 with "14:30 your time" on both posts.
- Drawer, approved post: date "Thu 10 Dec, 10:00 (Paris time; 14:30 your time)", brief, 2 of 2 checks, approval by the approver with both times, "Ready to publish", Publish form prefilled 10:00 Europe/Paris "= 14:30 your time", History and Timeline (Planned, Draft written, Quality checked, Approved, Next: Scheduled; agents list) all render.
- Drawer, awaiting post: "You're approving v1 to go out Sat 12 Dec, 10:00 (Paris time; 14:30 your time)…", readiness "Only an approved version can be published", Approve / Request changes / Reject in the footer.
- Bell: 2 unread, the Pinterest disconnected notice and the POST_DATE notice in Paris time with the viewer's.
- The screenshots show the top of each drawer (the scroll to the end didn't move it); Checks, Publish, History and Timeline were confirmed from the rendered text (`backups/final-1204/logs/p2-out.txt`), not pictured. "Brief ready" shows undated with this fixture; the cause wasn't looked into.
- No console errors or page errors. Screenshots: `backups/final-1204/shots/01…11`. Servers stopped, DB dropped, worktrees removed.

**Owner decisions (answered later on 12-04, all merged):**
- Instagram hashtag limit is 5, Instagram's own cap since Dec 2025 (the owner first said 30, then chose 5 after the risk was shown). CHANNEL_SPEC is the one source; merge `d1d2270` / web `e655e16`.
- Removing a carousel picture removes its slide note in the same save (same merge).
- The drawer header is compact on phones, and the section tabs wrap with no sideways scroll; web merge `21b1391`.
- The built-in Approver gets `content.approveDateChange` by default; merge `d8b6a6e`, migration `20261204170000_content_approve_date_change_approver` (the owner applies it on Neon). Owner rule: every permission lives in the role matrix, and no access is hardcoded to a role name except the Owner/Admin super-role. The Client reviewer restriction is the one role-name rule left; moving it into the matrix is a separate decision.
- A new time in Schedule keeps the approval, records the change and notifies the approver (unchanged).

**Before deploying (not done):**
- PR-1 review checks on Neon (`backups/sma-pr1/premerge-review.md`): check (a) with the Reel exclusion (`JOIN "ContentItem" i ON i.id = a."contentItemId" AND i.channel <> 'INSTAGRAM_REEL'`), and check (c). Tell the owners of any posts found. After deploying, check (d), Pins over the limits.
- Confirm Neon's `pg_timezone_names` has `Europe/Kyiv` and `Pacific/Kanton` (the modern names the server now stores).
- After the deploy, re-run the products backfill once, for rows written by the old server in between: `npx prisma db execute --schema prisma/schema.prisma --file prisma/migrations/20261204160000_content_item_product_ids_backfill/migration.sql`.
- The `emailVerified` backfill from the `security-fixes-1203` notes was done on Neon earlier on 12-04.
- The EC2 checks in `docs/reviews/2026-12-03-security-20.md`.

**Branches and worktrees:** all of today's branches are merged and deleted, and their worktrees are removed. Review notes and screenshots stay under `backups/` in the root folder (never the Desktop). The only other branch left is the server's unmerged `design-doc-emptystate` from 11-25.

## Branch review-fixes-1204 (written 2026-12-04, not merged)

The combined review's agreed findings, on `review-fixes-1204` in both repos (worktrees under `backups/sma-fixes/`).
The four-lens review, the browser re-check and an incident note (two login attempts reached the Neon-backed dev
server because the web was built without SERVER_URL) are in `backups/sma-fixes/premerge-review.md`.

**Mobile gets a 409 until it is updated (deliberate).** An approval must now send the planned date the approver saw
(`seenScheduledFor`, `null` for none). An approval without it is refused with 409 `approval.dateUnknown` ("This post's
date may have changed. Reload the post before approving."), so a date changed after the screen loaded can't be
approved unseen. The web sends it. The phone app doesn't yet, so on the phone these fail with that message until it
sends the field:
- Approve on a post (`POST .../content/:id` `{ action: "decide", verdict: "APPROVED" }`), Approve anyway included.
- The Studio reel's Approve and download (`POST .../reels/:id/send`): send `seenScheduledFor` (the reel's
  `item.scheduledFor` as last read) in the body.
Request changes and Reject don't need it. The web change to copy is `components/workspace/release.ts` `publishCalls` and
`components/reels/api.ts` `send`.


## Afternoon of 2026-12-04 (written ~16:40 IST)

**Merged into local main (nothing pushed):** server `1dd4202`; web `1539ba4`, `0337ff5`, `7c1eab9`, `cb40d4b`.
- **Content workflow, last parts:**
  - preferred posting days and time (Settings > Time zone), used by the Planner's slots; a day whose time falls in a DST gap is skipped;
  - a campaign picker in Create with agents;
  - a "Workflow started" notice.
  - Variants and the preview count were already built.
- **Post editor PR-11 to PR-13:**
  - the full-page editor at `/calendar/<post>/edit`, behind the `posteditor` web flag, which is off until the owner has looked at it;
  - pictures in posting order, with notes following their pictures;
  - the catalogue product picker.
  - In the review drawer: Add pictures up to the channel's most, and editable alt text.
- **Follow-ups:**
  - 44px touch targets in the product picker on phones;
  - the release panel, Approve included, is hidden while alt text is being edited;
  - Open full page from the Overview's drawer;
  - Save kept clear of the sticky row on phones.
- **Calendar:**
  - the month fits the window at every size, with no page scroll;
  - filters always fold behind one button in Month;
  - a keyboard-reachable No date button;
  - the legend stays one line under the grid;
  - the workflow strip is hidden in Month under 800 px tall.

  The owner chose these; the margins are thin, and the next step is a legend disclosure.

**Neon:** `20261204180000_brand_posting_slots` was applied by Claude with the owner's OK. There are 121 migrations.

**Neon checks (owner ran them, read-only, `backups/neon-checks/`):**
- (a), (b), (d) and (e): 0 rows.
- (f): all modern zone names are known.
- (c): 7 Boisetchiffons Instagram carousels have 0 or 1 picture (3 approved, 4 awaiting approval). They can't be scheduled until pictures are added in the drawer. That is by design: approval allows too few pictures, scheduling refuses them.

**Owner decisions (afternoon):**
- Approve is hidden during alt text.
- The Overview gets Open full page.
- The picker gets 44px targets.
- Filters fold in Month.
- The legend goes under the grid.
- The workflow strip hides under 800 px.

**Open owner questions (new):**
- Should preferred days replace or narrow each channel's usual days? Built: replace.
- Several accounts on one channel in one workflow?
- Should the started notice go to everyone who can run agents? Built: yes.
- Should the full-page editor return to the Overview when it was opened there? It always goes to the Calendar.
- Should the Quality check warn when a carousel has too few pictures?

### Late afternoon 2026-12-04 (updated ~17:00 IST): in progress

**Combined review of the afternoon's merges:** no blockers, nothing to revert. Three Medium findings, being fixed on branch `pm-review-fixes` (worktrees `backups/sma-pmfix/`):
- **M1:** on the full-page editor, removing a picture and then moving one leaves carousel notes on the wrong pictures.
- **M2:** opening alt text in the drawer unmounts the approval and publish forms, so a typed note is lost. The owner's rule stays (Approve is hidden while alt text is open); the forms will be hidden instead of unmounted.
- **M3:** dated campaign posts ignore the preferred posting days and time (`nextSlot` with `until`).

The same branch also fixes:
- **L1:** blank carousel notes collapse on save.
- **L2:** alt text and the draft editor can be open together.
- **L3:** cancelled posts are offered for the full page.
- **L4:** the bell badge counts a workflow's two notices as 2.

L5 is left: the full page always returns to the Calendar.

**Scout ideas redesign (owner brief 2026-12-04 ~16:50):** an idea pipeline instead of an endless list, with success measured by ideas that become published posts. Four phases, three agents in parallel, each on its own branch:
- `scout-ideas` (`backups/sma-scout/`): the plan `docs/superpowers/plans/2026-12-04-scout-ideas.md`, with its four-lens review, and **Phase 1 web UI**: compact cards, an expandable "why", product identity, sorting by explainable signals with no scores, tabs and counts, filters and search, bulk actions, keyboard shortcuts, cursor pagination.
- `scout-lifecycle` (`backups/sma-scout-life/`), **Phase 2 server**: states NEW, SHORTLISTED, SNOOZED, PLANNED, DISMISSED, EXPIRED and NEEDS_REFRESH; snooze, expiry and dismissal records; a migration for the ~130 existing ideas; the idea API; an expiry sweep. It owns the idea schema and migrations.
- `scout-smart` (`backups/sma-scout-smart/`), **Phase 3 server**: duplicate detection against open, shortlisted, snoozed, dismissed, planned and published content and campaigns; product, theme and channel coverage; a run summary; Scout prompt changes. It writes no migrations and asks the lifecycle agent for any fields it needs.
- Phase 4 (scale) follows. None of this is finished today; it carries on 12-05.

**Browser check of the afternoon's work:** still running, in `backups/browser-pm1204/`.

**Content workflow accordion (owner brief ~17:05):** branch `workflow-accordion` (web, `backups/sma-wfacc/`). Presentation, motion and accessibility only; no backend or calendar changes.
- **Collapsed:** a compact header showing the overall state and one next-action line, with nothing of the expanded body leaking.
- **Expanded, in order:** summary, next-action banner, the five agent cards, then a separate Analyst row.
- **Statuses:** distinct and honest. An old failure no longer shows as the current state.
- **Motion:** expand 220–260 ms, collapse 180–220 ms, content fading with a 5–8 px move, a reduced-motion fallback. Only the panel animates; the calendar reflows.
- **Behaviour:** accessible (aria-expanded and aria-controls; the hidden body is inert); polling doesn't collapse or remount the panel.
- **Kept:** the strip stays hidden in Month under 800 px tall.

**Browser check of the afternoon's merges: all 4 items pass** (local stack, `backups/browser-pm1204/`, 65 screenshots):
- **Drawer:** Add pictures and alt text pass at 1440 and 390. Approve is hidden while alt text is open, and Save is not covered.
- **Full-page editor:** opens from the Calendar and Overview drawers; notes follow their pictures; products are 44px on phones; a conflict keeps the typed text.
- **Preferred posting days:** they save and survive a reload.
- **Campaign picker:** ended campaigns are left out.
- **Started notice:** reaches other `agents.run` holders.

**Minor findings, sent to `pm-review-fixes`:**
- **O1:** after saving alt text yourself, the footer treats the new version as someone else's ("v9 arrived…", Approve v8 disabled).
- A hydration warning on `/calendar/<id>/edit`.

**Plan rule (owner, 2026-12-04):** every plan gets a four-lens review by four separate agents, never the plan's own author. The Scout plan's four reviews (correctness, security, performance, maintainability) are running now.

**Scout plan, four-lens review by separate agents (~17:15).** Security found no Critical issues. Correctness and maintainability found Critical ones, all routed to the three Scout agents:
- **The contract had drifted.** `scout-lifecycle` built its own API, which **wins**:
  - `POST opportunities/bulk {ids, action}`, all-or-none;
  - snooze presets computed on the server;
  - fields `statusAt`, `statusByUserId`, `windowStartsAt`, `windowEndsAt` and `evidenceAt`;
  - facets `tabs`.

  The plan is being rewritten to match it, with an authoritative Contract section.
- **One owner per file:**
  - lifecycle owns `opportunity-list.ts`, `shared/ideas.ts` (`IDEA_STATUSES`, `IDEA_TABS`, `IDEA_PLANNABLE`) and the workflow and Planner idea filters;
  - smart owns all of `scout.ts`, including Phase 2's write path (timing fields, found-again, dismissed reasons in the prompt);
  - ideas owns the web UI.
- **Merge order:** lifecycle, then ideas, then smart.
- **Timing:** `timingKind` (TIMELY, EVERGREEN or UNKNOWN, default UNKNOWN) replaces "validUntil null = evergreen". Without it, every NEW idea older than 90 days would have become NEEDS_REFRESH on deploy.
- **Where ideas are used:** the Planner and the workflow accept only NEW and SHORTLISTED (`planner.ts:111` and `:300` guarded, `workflow.ts:158`, `:429` and `:618`). Ideas held by a workflow can't be changed by people or by sweeps.
- **Reads and counts:**
  - no writes on GET;
  - tab counts use the same `where` as the lists;
  - the sweep is housekeeping on the existing daily sweep.
- **Bulk actions:**
  - each runs as one guarded statement inside a transaction, recording `from` in the audit;
  - an out-of-scope id gets the same 404 as a missing one;
  - rate-limited;
  - Undo uses `expect` and gets a 409 if the idea changed meanwhile.
- **Client reviewers** don't see dismissal reasons, deciders or scores.
- **Migration:** a down-script, `evidenceAt` taken from the AgentRun time, a full transition table.
- **The drawer:**
  - behind `WEB_FEATURES=scout-ideas`;
  - one IdeaCard shared with the Ideas panel;
  - Plan disabled above the 5-idea cap;
  - thumbnails http/https only, with `no-referrer`.
- **Duplicates:** never suppress against dismissed ideas by similarity alone; suppressed candidates are listed in the run summary.

Performance review still to come.

**Owner decision (~17:50):** dated campaign posts follow the preferred posting days and time. They fall back to other free weekdays only when no preferred slot is free in the campaign window. This is a deliberate change: before, dated campaigns could use any weekday.

**`pm-review-fixes`:** the four pre-merge lenses found no Critical issues, and security was clean. One fix pass is running:
- Important: `countUnread` must stop at 100 again.
- Important: the full-page editor must keep interior blank carousel notes.
- Important: the drawer must use the EDITABLE allow list.
- A single slot loop with the fallback ordered after the preferred slots.
- Tidy-ups.

Merge follows.

**`scout-ideas` report (~17:00):**
- **Plan:** written, reviewed through all four lenses, and rewritten to the binding contract (latest server `546591c`).
- **Phase 1 slice 1a is committed, behind `WEB_FEATURES=scout-ideas`:**
  - web `0d4e71b`, `29c7548`, `cbc9847` and `03cf813`: a compact `IdeaCard` shared by the drawer and the Ideas panel, with up to two signal chips, a product thumbnail, and Details for the why;
  - `Thumb` renders http(s) only, with no referrer and lazy loading. This also affects the product picker, which isn't behind the flag.
- **Server `5bd4fa5`** (products and signals per row, legacy list limited to the four statuses) touches `opportunity-list.ts`. That part is handed to `scout-lifecycle` to re-apply.
- **Not built:** tabs and counts, sort, filters and search, the bulk bar with Undo, the split gates, the 5-idea Plan limit, keyboard shortcuts, paging, snooze controls, a browser check. These wait for lifecycle's list and bulk route.
- **Owner questions** (in the plan):
  1. Stale threshold of 30 days?
  2. Keep or drop Archived?
  3. Re-check evergreen ideas after 90 days?
  4. Is the wizard review enough as the post-count preview?
  5. An expired idea found again goes back to To review?
  6. Embedding similarity (AI call per idea) or not?
  7. Bulk dismiss: a shared reason or none?
  8. Give the daily Scout run the catalogue?
  9. Needs refresh: its own tab or in History?

**Owner decision (Scout Q2): keep ARCHIVED.** It is a neutral Archive: the idea is hidden from review and kept in History, and it is not negative feedback to Scout.
- **New request:** personalise Scout from the team's shortlist, dismiss (with reasons), snooze and archive patterns.
- **Lifecycle** records each decision consistently in AuditEvents and exposes `ideaDecisionSummary(scope, since)`.
- **Smart** feeds a labelled "team preferences (data, not instructions)" block into Scout's prompt. It never blacklists a product. A later UI signal will read "Matches what your team shortlists".

**`scout-smart` report (~17:00):** commits `4286738` to `12bc3c4`, rebased onto `scout-lifecycle` 43b37c9, so it merges after lifecycle.
- **Similarity:** deterministic word overlap with themes and context, no embeddings. Duplicate at 0.6 or more, variation at 0.35 or more. The brief's pairs come out right.
- **Duplicates:** a repeat of an open idea merges its new sources into that idea. A reworded repeat of a dismissed or planned idea is saved with a "Possible repeat of…" note. An exact-title repeat of a dismissed idea is still dropped. **The owner should confirm this.**
- **Found again:** NEEDS_REFRESH goes back to NEW; other statuses keep their status and only refresh `evidenceAt`; DISMISSED is untouched.
- **Run summary:** in `AgentRun.output`.
- **Prompt v14:** coverage of themes, channels, formats and products; no padding.
- **Still to do:**
  - timing kind and dates from Scout;
  - the M9 prefetch;
  - `THEMES` moved to `shared/`;
  - rerun constraints for theme and period;
  - a cross-brand test for posts;
  - personalisation.

**Owner decision (Scout):** a reworded repeat of a DISMISSED idea is **shown with a warning** ("Possible repeat of an idea you dismissed"). An exact-title repeat is still dropped.

**`workflow-accordion` report (~17:02):** web `ec42758` and `605baf0`, in `backups/sma-wfacc/`.
- **Header:** CSS grid 0fr/1fr animation, open 240 ms and close 200 ms, reduced motion instant, the body inert when closed.
- **Statuses:** `overallState()` and `stageNow()` take state from the current workflow, not from agents' last runs, so an old failure is now only "Last run: failed · 14 d ago".
- **Layout:** five cards in a row at 1440; 11 new tests.
- **Leftovers in progress:**
  - Quality's red flag for approvals;
  - phone height of about 1160 px;
  - truncation at 1440;
  - the summary row (channels, planned, approvals waiting);
  - the timing of the "Next" line;
  - screenshots of live workflow states.

Four-lens review before merge.

**Merged ~17:20: `pm-review-fixes`** (server `4d04a03`, web `1eec6aa`; branches and worktrees removed).
- **Afternoon review findings fixed:** M1–M3, L1–L4, and O1 (your own drawer save re-pins Approve).
- **Plus the pre-merge four-lens fix pass:**
  - `countUnread` stops at 100 again;
  - the full page keeps interior blank carousel notes;
  - the drawer uses the EDITABLE allow list;
  - one slot loop searches the whole campaign window, falling back to any free weekday (owner's decision).
- **Checks:** web 1456 tests pass; server and web tsc clean; check-shared ok; server DB tests ran on the branch (919 passed).
- **Known and left:**
  - a fallback-dated campaign post can land before an earlier preferred-day post, since the Planner dates posts one at a time;
  - the draft editor still unmounts the approve forms;
  - the hydration warning on `/calendar/<id>/edit` is still unexplained;
  - server lint has 4 old errors in untouched test files.

**`scout-lifecycle` report (~17:15):** commits `43b37c9` to `d93c420`.
- **Migrations:** `20261204190000_opportunity_status_values` and `20261204190100_opportunity_lifecycle`, with a rollback script at `prisma/rollbacks/20261204190100_opportunity_lifecycle.down.sql`.
- **What the migration does to existing ideas:**
  - every status stays as it was;
  - `timingKind` becomes EVERGREEN only where the timing text matches the shared word list, otherwise UNKNOWN;
  - `validUntil` stays null;
  - `evidenceAt` comes from the run's time, or else `createdAt`.
- **API:**
  - action bodies on PATCH;
  - `POST /bulk`, all-or-none, row-locked and rate-limited;
  - `GET /:id` with posts;
  - tabs `review`, `snoozed`, `planned` and `history` with `facets.tabs`;
  - `products`, `signals` and `postIds` on each row;
  - the legacy list returns only the 4 old statuses.
- **Lifecycle:** `settleIdeas` runs in the daily sweep; `ideaDecisionSummary` is there; Planner and workflow take only `IDEA_PLANNABLE` ideas.
- **Checks:** DB tests 932 pass; migration up, down and up checked on 130 seeded ideas.
- **The UI must change:** the drawer and content panels still send the old `{status}` body, and an action on an idea held by a workflow now gets a 404.
- **Still to do:**
  - q, product, format, fresh, timing, the sorts carried in the cursor;
  - a `stale` facet;
  - the previous status in the bulk response;
  - two DB tests.
- **Before Neon:** needs the owner's OK, the four-lens pre-merge review, and the combined browser check. Note: evergreen ideas older than 90 days go to NEEDS_REFRESH at the first sweep.

**Owner decision (Scout Q8):** the daily Scout run also gets the product catalogue, so its ideas link to verified products. Assigned to `scout-smart`, tomorrow.

**`workflow-accordion` finished:**
- four web commits, up to `0b8bf26`;
- phone height down to about 560 px;
- the approval flag is amber;
- the summary row names the workflow;
- state screenshots in `backups/sma-wfacc/shots/state-*`.

Pre-merge lenses are running.

**Owner decisions (Scout):** evergreen ideas move to NEEDS_REFRESH after **90 days** without fresh evidence, and an idea counts as **stale after 30 days**.

**Owner screenshot (Creator drawer):**
- **The failure:** "The AI's answer failed a security check twice… (Link in a post: https://www.boisetchiffons.fr/en)" dates from 1 December, before the own-site link allowance (e38cfad, 2026-12-03, on origin/main). Run again should pass where that code is deployed.
- **Drawer bugs, in the accordion fix pass:** the "Finished" stat truncates the time (`Stat` in `drawer/shared.tsx`), and an old failure shows in red.

**`workflow-accordion` pre-merge lenses (3 agents; security and performance in one):**
- **Security:** clean.
- **Performance:** one Medium, the relayout from the Next line's height animation.
- **Maintainability and correctness**, both Important:
  - a stale failed stage can still turn the card red (the `failedKey` fallback);
  - a failed workflow's banner and Next line don't offer Try again;
  - "All stages completed" can sit on stale counts.
- The fix pass is running, then merge.

**Owner answers to the Scout plan's questions (all 9, 2026-12-04 evening):**
1. **Stale threshold:** 30 days.
2. **ARCHIVED:** kept as a neutral state, and personalisation comes from decision patterns (see above).
3. **Evergreen ideas:** NEEDS_REFRESH after 90 days.
4. **Post-count preview: add one in the drawer.** The Plan button shows "N ideas × M channels = up to X posts", and the wizard keeps its review step.
5. **Expired idea found again with a new window:** back to To review.
6. **Embeddings:** not now. Word overlap first; measure missed duplicates later.
7. **Bulk dismiss:** one optional shared reason.
8. **Catalogue:** the daily Scout run gets it too.
9. **NEEDS_REFRESH:** inside To review, with a "Needs a re-check" label and a "Keep as is" action. No separate tab.

**Also decided:** a reworded repeat of a dismissed idea is shown with a warning.

**Mapping for tomorrow:**
- **`scout-lifecycle`:** add NEEDS_REFRESH to the `review` tab predicate and its count. Its current tabs have no refresh tab, so check.
- **`scout-ideas`:** the "Needs a re-check" label and Keep as is; the shared optional dismiss reason in the bulk bar; the post-count preview on Plan (capped at the 5-idea limit).
- **`scout-smart`:** EXPIRED found again with a future window → NEW; the catalogue in the daily run; personalisation.

**Merged ~18:00: `workflow-accordion`** (web `f5b1860`; 7 commits; branch and worktree removed).
- **What it does:** smooth accordion; the state comes from the current workflow's own timeline (`lib/workflow-card.ts`); a failed workflow offers "Open workflow" to try again; posts and ideas are re-read when the workflow's status changes; one line per stage on phones.
- **Agent drawer:** the "Finished" time wraps (`Stat` `wrap` prop), and an old failure is muted ("Last run 14 d ago: …").
- **Checks on merged main:** web tsc clean, 1469 tests pass, check-shared ok.
- **Design system:** §9 Motion gets the accordion entry.
- **Left:**
  - the drawer header's red "Failed" badge still shows for an old run;
  - the agents list's `lastRun` doesn't include workflow runs (server), so the drawer can say "Completed" while the card says Failed;
  - an 8 px scroll nudge while the card is open.
- **Merge note for Scout:** commit `2962626` touched `components/agents/drawer/agent-drawer.tsx` (OverviewTab) and `drawer/shared.tsx` (`Stat`). The `scout-ideas` web branch must rebase onto main.

---

## Handover for Monday 2026-12-07: start here

Written Friday 2026-12-04 at about 18:10 IST. This section replaces the running notes above as the starting point; they hold the detail.

### 1. Where things stand
- **Pushed to GitHub on Fri 2026-12-04 at about 18:20 IST, with the owner's OK:**
  - server `1db9f2d..298c9e7` (128 commits);
  - web `2f1d735..f5b1860` (161 commits).
  - Both were fast-forwards. **Not deployed yet.** Commits made after `298c9e7` (this note included) are unpushed.
  - **Push only after an explicit yes from the owner for each push.** GitHub remotes: the Developerodin repos.
- **Neon:**
  - 121 migrations applied; the last is `20261204180000`.
  - The Scout migrations (`20261204190000`, `20261204190100`) are on the `scout-lifecycle` branch only and are **not** on Neon. They need the owner's OK.
- **Last checks on merged main:**
  - web: tsc clean, 1469 tests passed, check-shared ok;
  - server: tsc clean; the DB tests passed on the branches before merge.
  - Server lint has 4 old errors in untouched test files (`crm-ads-read`, `data-sources`, `task-assignment`).
- **Dev servers:** web on 3100 and server on 3101, both against Neon. Never point tests or browser checks at them.

### 2. Open branches and worktrees (all under `backups/`)

| Branch | Repo | Head | Worktree | State |
|---|---|---|---|---|
| `scout-lifecycle` | server | `d93c420` | `backups/sma-scout-life/server` | Phase 2 built; merges first |
| `scout-ideas` | server | `546591c` | `backups/sma-scout/server` | The plan (authoritative Contract section) plus `5bd4fa5` (drop it on rebase: lifecycle took it in as `4ae5f30`) |
| `scout-ideas` | web | `03cf813` | `backups/sma-scout/web` | IdeaCard slice 1a, behind `WEB_FEATURES=scout-ideas`; must rebase onto web main (the accordion touched `drawer/agent-drawer.tsx` and `drawer/shared.tsx`) |
| `scout-smart` | server | `12bc3c4` | `backups/sma-scout-smart/server` | Phase 3 built; sits on lifecycle `43b37c9`; rebase onto the latest lifecycle |
| `design-doc-emptystate` | server | `4c32c51` | none | Old (11-25), unmerged; ask the owner or drop |

**The plan:** `git show scout-ideas:docs/superpowers/plans/2026-12-04-scout-ideas.md`. Its Contract section wins over the phase text.

**Merge order:** lifecycle, then ideas (server, then web), then smart. After each server merge, run sync-shared and commit web.

### 3. Monday plan for Scout, in order
1. **`scout-lifecycle` gaps** (list API):
   - `q`, with `%`, `_` and `\` escaped;
   - `product`, `format`, `fresh` (by `evidenceAt`), `timing=evergreen`;
   - `sort=best|recent|overlooked`, carried in the cursor (old cursors default to best);
   - a `stale` facet at 30 days;
   - the previous status per id in the bulk response, for Undo;
   - **NEEDS_REFRESH shown in the To review tab and its count** (owner decision);
   - leave ideas held by a workflow out of the To review count;
   - the two missing DB tests ("snoozed during a workflow isn't planned over", "planned between read and write isn't touched").

   Then the **four-lens pre-merge review** with four separate agents, the fix pass, and merge.
2. **`scout-ideas`:** rebase, then build the rest of Phase 1:
   - the drawer on `useIdeasPages`, with the performance fixes (debounce, a pending-removed set, a one-request tail, a 20–30 s poll, `postIds` replacing the content poll);
   - tabs and counts, the sort menu, filters and search;
   - a bulk bar on `POST opportunities/bulk`, with Undo (`expect`), an optional shared dismiss reason, split gates (`content.create` to decide, `agents.run` to plan), and the 5-idea Plan limit **with a post-count preview** ("N ideas × M channels = up to X posts");
   - keyboard S/Z/D and arrows, scoped to the list;
   - snooze controls; a "Needs a re-check" label with Keep as is; an Archive action;
   - the drawer and content panels move to action bodies (they still send `{status}`).

   Then a browser check at 320/375/430/1280 with about 130 seeded ideas, on a local stack only.
3. **`scout-smart`:** rebase onto lifecycle, then:
   - timing kind and dates from Scout (zod-bounded; `validUntil` = end of the brand-local day via `zonedInstant`; EXPIRED found again with a future window goes back to NEW);
   - **the catalogue in the daily Scout run**;
   - **personalisation** from `ideaDecisionSummary` (pattern lines, at least 3 decisions, ARCHIVED neutral, no product blacklisting, prompt v15, `preferenceMatches` in the run summary);
   - the M9 prefetch; `THEMES` moved to `shared/`; a cross-brand test for posts.
4. **After all three:** a combined four-lens review and browser check, merge, then the owner's OK for the Neon migration. Note that evergreen ideas older than 90 days move to NEEDS_REFRESH at the first sweep. Phase 4 (scale and virtualisation) comes after.

### 4. Owner decisions from 2026-12-04 (don't re-ask)
- **Scout:**
  - stale after 30 days;
  - evergreen NEEDS_REFRESH after 90 days, shown inside To review;
  - keep ARCHIVED as a neutral state;
  - personalise Scout from shortlist, dismiss, snooze and archive patterns;
  - a reworded repeat of a dismissed idea is shown with a warning;
  - an expired idea found again goes back to To review;
  - no embeddings for now;
  - bulk dismiss takes one optional shared reason;
  - the daily run gets the catalogue;
  - a post-count preview in the drawer.
- **Other:**
  - campaign posts follow the preferred days and time, falling back to any free weekday;
  - Instagram allows 5 hashtags;
  - every permission goes through the role matrix (only Owner/Admin may be hard-coded);
  - every plan gets a four-lens review by four separate agents, and again before merge.

### 5. Before deploy
- **Push:** needs the owner's explicit yes.
- **Products backfill:**
  - Already run on Neon on Fri 2026-12-04 at about 18:30 IST, at the owner's request. A read-only count of posts whose list differs from their latest version's was 0 before and 0 after, and the script executed successfully.
  - **Run it once more after the deploy**, for rows the old server writes in between. The command needs `--schema` (without it Prisma stops with "Either --url or --schema must be provided"):
    `npx prisma db execute --schema prisma/schema.prisma --file prisma/migrations/20261204160000_content_item_product_ids_backfill/migration.sql`
  - Read-only before/after count: `node "../../backups/neon-checks/backfill-count.cjs"`, run from apps/server.
- **Pictures:** the owner adds pictures to 7 Boisetchiffons carousels with 0–1 pictures (drawer › Add pictures).
- **Creator:** its 1-Dec failure ("Link in a post: boisetchiffons.fr/en") predates the own-site link allowance (`e38cfad`, on GitHub). Run again once the deployed code includes it.
- **posteditor:** the flag stays off until the owner has looked at the full-page editor.

### 6. Small follow-ups (not started)
- The hydration warning on `/calendar/<id>/edit`. Rerun `backups/browser-pm1204/scripts/hydration.cjs` with the full console text, on a local stack.
- The agent drawer header's red "Failed" badge still shows for old runs.
- The agents list's `lastRun` leaves out workflow runs, so the drawer can say "Completed" while the card says Failed.
- A campaign post dated by the fallback can land before an earlier one; fixing it needs the Planner to pass the last chosen slot.
- The draft editor still unmounts the approve and publish forms; the alt text editor keeps them.
- `EDITABLE` is hand-copied between server and web; move it to `shared/`.
- The badge counts rows for CHANNEL_DISCONNECTED and PUBLISH_PROBLEM while the bell groups them.
- The full page always returns to the Calendar.
- An 8 px scroll nudge while the workflow card is open.
- The 4 old server lint errors.

### 7. Open owner questions
- **New:**
  - Do preferred days replace or narrow the channel days?
  - Several accounts on one channel.
  - Who receives the started notice.
  - Should the editor return to the Overview?
  - A Quality warning for too few carousel pictures.
  - The Client reviewer in the matrix.
  - `design-doc-emptystate`: keep or drop.
- **Older:**
  - double credits;
  - the Pinterest board;
  - the pause model;
  - CRM retention and erase;
  - the privacy notice;
  - the Threads row;
  - SEO Q7;
  - past dates;
  - UI button shape.
- **Remaining plans:** workflow Phase 4 variants, CRM B, C and D, Google Ads.

### 8. Rules that bite (also in memory)
- **Test databases:**
  - Tests, agent browser checks and reviews run only on the local Docker `sma-testdb:55432`, in a fresh database that is dropped afterwards. Never Neon; never credentials from `apps/server/.env`.
  - Local stacks: set `SERVER_URL` before `next build`; leave `OPENAI_API_KEY` unset (the mock answers); egress guard `NODE_USE_ENV_PROXY=1 HTTP(S)_PROXY=http://127.0.0.1:9 NO_PROXY=localhost,127.0.0.1`.
- **Builds:** no `next build` in a directory where `next dev` is running.
- **Commits:**
  - no Co-Authored-By, no session URLs, no mention of tests;
  - add files by path; no `git add -A`, no stash.
- **Scope:** web and server only; keep mobile out.
- **Backups:** worktrees, screenshots and reviews go in `Social Media Agent\backups`.
- **The owner's working style:**
  - implementation runs in background subagents, in parallel;
  - merges are serial;
  - questions are asked one at a time.

## Time & scheduling, branch `time-scheduling` (written 2026-12-07, not merged, not pushed)

Plan: `docs/superpowers/plans/2026-12-07-time-scheduling.md` (revision 2, after the four-lens review; the owner accepted all ten defaults).
Settings → Time zone is now "Time & scheduling" (URL still `?tab=timezone`). Web only; no server code change.

**Web commits** (from main `f5b1860`): `bb9c4f1` `88ef808` `2b33e08` `c1d9a59` `82aafa8` `1d9e1b2` `25480ed` `44aac3f` `b297d26` `c206fc4`.
Fixes after the pre-merge four-lens review: `830324b` `b653f67` `ec441a5` `2a3033a` `68414cd` `39bbc43` `9bae042` `d3022b7` `910ac3f` `d623841` `5bc9635` `1952e6e` `bfc8c8c` `31cf74f` (web head `31cf74f`).
Server (docs only): `f493e01` (plan §5/§9: fill timing, index loads when the tab opens), `b8fe9f2` (DESIGN_SYSTEM day chips), and this handover.
- A searchable time zone combobox (city, country, IANA id, abbreviation) with a preview: local date and 24-hour time, offset, next clock change.
- Saved, unset, unsaved and couldn't-read states. The browser zone is only a suggestion; nothing saves without Save.
- An inline notice before a zone change: posts keep their moment; future planning uses the new zone.
- The posting schedule: day chips, a 24-hour text time (`lib/time-input.ts`, shared with campaigns and the post date field), a plain summary (`scheduleSummary`, worded from `calendar.ts` `nextSlot`), and "Use channel defaults" (saves null; the time goes back to 09:00).
- Each section saves on its own, one request per save (the in-flight promise), and uses the PUT answer.
- Settings tab switches and sidebar links to another `?tab=` now ask before dropping unsaved work (the workspace.tsx pattern in `settings-board.tsx`).
- `countryName` moved to `lib/country-name.ts`, `nextActive` to `lib/listbox.ts`, `offsetMinutes` added to `lib/zoned-time.ts`.
- `ZonePicker` and `findZones` removed.
- Review fixes:
  - `nextOffsetChange` starts on a whole minute and caps the halving at 40 steps. Opening the tab 0–59 s past the minute exactly a day before a clock change used to freeze it.
  - Zone names fill once per index from when the tab opens, using `timeRemaining()` with at least 10 zones a turn. A fill cut short resumes, and no offset fallback fills the formatter cache.
  - `useSingleSave` and `SaveRow` (`components/settings/shared.tsx`) are shared by both sections. `ToggleChip` (`components/ui/toggle-chip.tsx`) is shared by the day chips and the Creative tone chips.
  - The zone shows as "Asia/Kolkata time", with no stray dot. The summary is one sentence, with the rest under "How the Planner picks dates".
  - The e2e spec skips unless it targets port 3900. The campaign time fields have no numeric keypad.
  - The tab guard compares resolved tab keys.
  - A saved zone this browser can't use is named in the schedule ("(this browser can't show the time there)"), never shown as UTC.

**Checks:**
- web vitest 1501 / 1501 (155 files; main had 1469 / 151); tsc clean; eslint clean on touched files; check-shared unchanged. After the review fixes: 1504 / 1504 (156 files).
- Browser (`e2e/time-scheduling.spec.ts`, 5 / 5): Playwright with `playwright.t2.config.ts` against `next dev` on 3900/3901, local DB `sma_time_1207` on `sma-testdb:55432`, mock AI, egress guard, browser in New York.
  - Covered: unset, Kolkata by keyboard, save (one PUT on a double click), refresh, Paris by country plus Cancel, the guard on a tab click and a sidebar link, days plus "1830" giving 18:30, channel defaults, 1280 and 390 (no sideways scroll), DST in Paris (29 Mar, 25 Oct), Kiritimati at the year's end, and the viewer as read-only.
  - Screenshots: `backups/sma-time/screens/`.
  - After the review fixes: 5 / 5 again on a fresh DB (`sma_timefix_1207`, dropped afterwards). With `PLAYWRIGHT_BASE_URL` unset, all 5 skip.
  - Shots `06-*-v2` and `10-*-v2` were retaken.
  - Unusable saved zone: checked once by making the browser's Intl refuse Asia/Kolkata and Asia/Calcutta. The schedule named Asia/Kolkata and showed no errors.
  - The server itself can't produce this case: it reads a stored zone it refuses as unset UTC. The case comes from a browser ICU older than Node's.
- Planner (scripted, mock AI, through the API):

  | Case | Setting | Result |
  |---|---|---|
  | P1 | Channel defaults, Paris | carousels on Wed and pins on Wed/Fri, at 08:00Z |
  | P2 | Mon/Wed/Fri at 18:30, Paris | all at 17:30Z on Wed/Fri |
  | P3 | Zone switched to Kolkata | posts already dated kept their instants; the next run dated at 13:00Z on Mon/Wed |
  | P4 | Audit | one `brand.timezone_set` / `brand.posting_slots_set` row per real change |

  At most one post per channel a day held. The DB was dropped and the env and scripts deleted afterwards.

**Open points:**
- Merge needs the owner's OK.
- The campaigns page still writes "timezone" as one word (out of this tab's scope).
- `PageHeader` doesn't render its context line, so the owner's subtitle sits at the top of the tab panel instead of in the board description.
- With both sections dirty, the unsaved bar shows Discard only.
- Not done from the review: an allow-list for the "every zone has a country" test. No zone in this runtime lacks one, so the list would be empty; the test's comment says how to refresh the table.
- The fill timing (140–410 ms in total) comes from the reviewer's measurement and wasn't re-measured.


## Time & scheduling layout, branch `time-layout` (written 2026-12-07, not merged, not pushed)

Plan: `docs/superpowers/plans/2026-12-07-time-layout.md`, revision 2 (§0: owner decisions and the four-lens self-review).
Web only, layout only; no server code change.

**Web commits** (from `31cf74f`): `2f7cf51` (settings board `max-w-7xl`), `efb854c` (two-column grid, zone card header),
`2cf150e` (preview box), `4b09105` (schedule row, summary box, schedule header), `b61f924` (`max-w-prose` on the text, not
the boxes), `484b575` (`e2e/time-layout.spec.ts`). Server (docs): plan revision 2, DESIGN_SYSTEM §4, this section.
- The cards sit side by side only at `xl:@4xl/time:grid-cols-2`: the tab ≥ 896 px AND an `xl` viewport (where the
  assistant docks, `XL` in `lib/media-query.ts`). So 1640 and 1920 are two columns; 1440, 1280, 1024, 768 and 390 stack.
- Card descriptions moved into the body so the title and status badge share a line (the schedule's badge still wraps at 390).
- Every settings tab now fills to 1280 px; at 1920 the board is 1256 px with a 24 px gap to the assistant (was 1024 / 140).

**Checks:** tsc clean, eslint clean on touched files, vitest 1504 / 1504 (156 files). Browser: `time-layout.spec.ts`
8 / 8 and `time-scheduling.spec.ts` 5 / 5 on a fresh DB (`sma_timelayout2_1207` on `sma-testdb:55432`, dropped), mock AI,
egress guard, `devIndicators:false` for the run only. The run used ports **3910/3911**: 3900/3901 were held by the scout
worktrees' servers for 10+ minutes. The specs' `"3900"` guard was switched for the run only and reverted.
A viewer account was added to that DB by SQL for the viewer test. Screenshots: `backups/sma-time2/screens/after-*.png`
(plus `-states`, `-bottom`, `-drawer`, and `after-tabs-{1920,1440}-<tab>.png` for the other settings tabs).

**Open points:** merge needs the owner's OK; the Edge (classic scrollbar) check at 1640 from plan §9 wasn't run.

## Waiting for deploy (2026-12-07): read this before the next push

Owner's call on 2026-12-07: work locally only, no push or deploy yet. Tell the owner these steps when they say "push".

**State**
- Local `main` in both repos is ahead of origin (about 65 server and 64 web commits). It holds:
  - Time & scheduling and its layout;
  - the top-bar hydration fix;
  - the Scout lifecycle, smarter ideas and the ideas screens.
- **Neon already has Scout's two migrations** (`20261204190000_opportunity_status_values`, `20261204190100_opportunity_lifecycle`). So the deploy needs no database step.
- **Until EC2 runs the new code, don't Snooze or Archive ideas locally.** EC2's old Prisma client can't read SNOOZED, EXPIRED, NEEDS_REFRESH or ARCHIVED. No local worker runs, so the nightly sweep doesn't write them.

**When the owner says push**
1. Push server and web `main`. This needs the owner's explicit yes.
2. On EC2, pull, then rebuild and restart the server, worker and web (see `docs/DEPLOY_EC2.md`).
3. **Add `scout-ideas` to the web's `WEB_FEATURES` on EC2.** Without it, the old idea list hides snoozed, re-check, expired and archived ideas.
4. Check Settings → Time & scheduling and the Scout drawer on EC2.

Google Ads is not part of this deploy. It stays on its own `google-ads` branch until reviewed and merged. Its own deploy order: migrate, deploy, then `GOOGLE_ADS_ENABLED=true` on EC2 only.

## Google Ads connection (branch `google-ads`, written 2026-12-07, not merged)

- Plan: `docs/superpowers/plans/2026-12-07-google-ads-connection.md` (each task's Done notes).
- **Version:** Google Ads API v26 sunsets in November 2027. Moving is the `GOOGLE_ADS_VERSION` constant plus a check
  against the fixtures in `tests/fixtures/google-ads/`.
- **Quota:** Explorer, 2,880 operations a day. 3 calls a day per account, 18 per backfill, up to 31 per picker
  read (500 a day per brand at most). Worst cases are in `server/data/google-ads-sync.ts`.
- **Deploy order:** (1) apply the migrations to Neon (enum values and the decimal change are safe for the old code;
  `AdAlert.platform` has a default); (2) deploy the new server and worker on EC2; (3) only then set
  `GOOGLE_ADS_ENABLED=true` there; (4) add `/api/v1/integrations/google_ads/callback` to the OAuth client.
- **Rollback:** switch off (rows and alerts hide, tokens keep refreshing). Before old code runs against Neon again:
  set `GOOGLE_ADS` sources OFF, delete pending `data.sync` jobs for them, delete `GOOGLE_ADS` connections, optionally
  delete `AdAlert` rows with platform GOOGLE. Enum values can't be dropped.

**Update (afternoon 2026-12-07): Google Ads merged to local main** (server a6e4cce, web a0c7943), after its four-lens review and fix pass.
- **Neon:** its 4 additive migrations are applied (`20261207100000_ad_day_purchases_decimal`, `20261207110000_google_ads_provider`, `20261207110100_google_ads_source_kind`, `20261207120000_ad_alert_platform`). EC2's current code was tested against the decimal column.
- **`GOOGLE_ADS_ENABLED` is off everywhere.** Turn it on, on EC2 only, after the deploy and after adding the OAuth redirect URI `<server>/api/v1/integrations/google_ads/callback`.
- **Owner on the picker's daily Google-call cap per brand:** "keep it loose" (one brand, not live yet). The owner then chose 2,000 a day.

## Settings redesign Phase 1a, branch `settings-redesign` (written 2026-12-07, not merged, not pushed)

Plan: `docs/superpowers/plans/2026-12-07-settings-redesign.md` §3 Phase 1a (owner answers: `backups/sma-settings/review-and-answers.md`).
Web only, plus this repo's guarded fixture and docs. No server code, no schema change. Mobile untouched.

**Web** (on web main `08d396b`, branch `settings-redesign`; the plan said `settings-1a`):
- `components/ui/pill-tabs.tsx` `PillTabs`: the one pill-tab strip, now on Settings, Performance and CRM (ids unchanged).
  It scrolls the chosen tab in by setting the strip's own `scrollLeft`, and fades an edge only where more tabs lie past it.
  Settings keeps its deferred focus: an arrow key focuses the new tab only once the unsaved guard lets it show.
- `components/settings/settings-frame.tsx` `SettingsTab` (the `@container/settings` root, optional `intro`).
- `components/settings/shared.tsx`, all additive: `LoadedSection`, `LoadCacheContext` and `useLoad(fetcher, { cacheKey })`,
  `settleLoad`, `ListSkeleton` `rowClass`, `ConfirmDialog` `confirmVariant`. Callers without the new options are unchanged.
- Roles, Invitations, Languages and Time & scheduling are on the frame:
  - Invitations keeps Invite on the title line, shows its description in every state, and its rows switch at `@2xl/settings`.
  - Languages uses a `PageSection` heading. A 403 shows an `EmptyState` ("You can't see this business's languages").
  - Time keeps `@container/time` on a child of `SettingsTab`.
    Its loading and couldn't-read states stay as they were, with no intro line.
  - After a schedule save, the schedule is read again quietly, so the cache never holds the pre-save schedule.
    Checked on the stack: without the reread, switching away and back showed "Channel defaults" first; with it, "Custom days".
  - Cache keys: `invitations`, `languages`, `roles-catalog`, `timezone-slots`, each `:<workspace>:<brand or ->`.
- e2e: `e2e/support/port-guard.ts` (used by both time specs). `global-setup.ts` has a `readonly` role, signed in only when
  `E2E_ROLES` names it. New spec `e2e/settings-layout.spec.ts`.
- `tests/status.test.ts`: the old-Pill check reads `<Pill\b`, so `PillTabs` doesn't trip it.

**Server:** `scripts/settings-fixture.ts` sets up the throwaway stack.
- It refuses any database except a `settings_*` or `sma_settings_*` name on `localhost:55432`.
- It builds the §1.1 fixture, plus the "Read only" workspace role and its user from `E2E_READONLY_*`.
- When `E2E_VIEWER_*` are set, it also adds the viewer (Member, Viewer on the project) that `time-scheduling.spec.ts` needs.
- The database name follows this run's rule (`settings_1a_<mmdd>`), so the plan's `sma_settings_\d{4}` pattern was widened to accept it.
- Also in this branch: DESIGN_SYSTEM §7 (`PillTabs`, `SettingsTab`, `LoadedSection`, the cache, `ConfirmDialog`, `ListSkeleton` and `Table` in
  place of the stale `DataTable` and `LoadingSkeleton` rows) and the §10 "Container queries" block.

**Checks** (throwaway stack: web 3900 / server 3901, DB `settings_1a_1207` on `sma-testdb:55432`, mock AI, egress guard):
- web typecheck clean, eslint clean on the changed files, vitest 1596 / 1596 (164 files; main 1563 / 160).
- e2e: `settings-layout`, `time-layout` and `time-scheduling` together, 27 / 27, none skipped, on the final tree.
  - One earlier run lost the 1440 case to a Chromium crash ("GPU process launch failed"); the rerun passed.
  - In Git Bash, set `MSYS2_ENV_CONV_EXCL=E2E_TIME_BASE`. Otherwise `/api/...` turns into a Windows path.
  - The cache check fails as it should when the Invitations cache key is removed.
- Screenshots in `backups/sma-settings/screens/`: BEFORE `before-<tab>-<w>x<h>.png` (44, retaken on today's main) and AFTER
  `after-1a-<tab>-<w>x<h>.png` (44: seven tabs at six sizes plus `/performance` and `/crm` at 390).
  - The Next dev badge shows in both. The fonts carry the plan's §1.1 caveat.
- Keyboard pass at 1440:
  - Arrows, Home and End move along the strip and focus follows. Tab goes to the panel.
  - The invite dialog closes on Escape or Cancel, and focus returns to Invite.
- Row heights for `rowClass`:
  - Invitations: 75 px from `@2xl/settings`, 124–135 px below it (now `h-32 @2xl/settings:h-[75px]`).
  - Languages: its skeleton already matches the body (140 px).
  - Roles: rows run 112–261 px because of the permission chips, so it keeps the default until Phase 3 replaces the chips.

**Fix pass after the four-lens review (2026-12-07, 17:00):**
- `useLoad` returns `set(data)`: the save's answer is shown and cached at once, and a read started before it is dropped.
  Time's schedule and Languages call it with their PUT answer; the extra post-save GET is gone.
- The quiet refresh after a cache hit is decided by a ref set when the state comes from the cache (so React's dev
  double effect doesn't turn a failed refresh into an error). `tests/use-load-effect.test.ts` runs the effect in jsdom
  (dev deps `jsdom`, `@testing-library/react`, `@testing-library/dom`).
- Skeletons: Roles has a `rowClass` near its rows; `LoadedSection` keeps its `className` while loading; `inset` lists get a
  gapless skeleton. `PillTabs` drops a pending arrow-key pick when the tab changes another way; its unused `className` is gone.
- The fixture refuses a URL with any query parameter but `schema` (libpq's `?host=` could point elsewhere).
- The read-only e2e excludes disclosure buttons only by name (none in the 1a tabs).

**Accepted trade-offs (four-lens review):**
- A cached tab can show its last data for one round-trip after access is revoked; the refresh's 403 then replaces it.
- The Invitations row layout switches at `@2xl/settings` (672 px); at 1280 the tab is 680 px, an 8 px margin.
- The strip scrolls the chosen tab into view only when the tab changes, not on a resize.

**Open points:**
- Merging needs the owner's OK. Phase 1b is cut as `settings-1b` from main after this merge.
- Plan 1a e2e covers 1722, 1440, 1280, 1024, 768 and 390. The 838×900 probe starts in 1b.

## Settings redesign Phase 1b, branch `settings-1b` (written 2026-12-08, not merged, not pushed)

Plan: `docs/superpowers/plans/2026-12-07-settings-redesign.md` §3 Phase 1b. Web only, plus this repo's DESIGN_SYSTEM and
HANDOVER. No server code, no schema change. Mobile untouched.

**Phase 1a browser check (main, before 1b):** throwaway stack web 3961 / server 3960, DB `settings_1b_1208` on
`sma-testdb:55432`, mock AI, egress guard. All seven tabs plus `/performance` and `/crm` at 1440, 1024 and 390, as owner and
as the read-only user; every pill clicked on Settings, Performance and CRM at 390 and 1440. No hydration warning, console
error, failed request or sideways overflow; the chosen pill always lands inside the strip. The read-only user has no enabled
control in any Settings tab, no Invitations tab (by design), and gets "You can't see performance" on `/performance` (one
expected 403). No 1a regression, so no `settings-1a-fixes` branch. Shots: `backups/sma-settings1b/screens/1a/`.

**Web** (branch `settings-1b`, rebased onto web main `e750404` after Scout Phase 1 merged; the patch is unchanged):
- `components/ui/notice.tsx` `Notice`: tones info/warning (`note`), ok (`status`), error (`alert`), each with an icon;
  optional `title`, `action`, `onDismiss`. `AnalyticsDataNotice` wraps it; its markup is unchanged (recorded as strings in
  `tests/notice.test.ts` before the change). A bare message (no title, no action) shrinks beside its icon: with the 16rem
  minimum the icon took a line of its own inside a phone card (seen on the Project access link notice at 390).
  `announce={false}` drops its role. `LiveNotice` (same file) is the result line: two always-mounted sr-only live
  regions (`status` for ok, `alert` for errors) holding only the text, and a role-less `Notice` with Dismiss under them,
  so there is no live region inside another and the share link is shown but never read out.
- Members, Project access and Connections are on `SettingsTab` + `LoadedSection`, with cache keys `members:<ws>:-`,
  `project:<ws>:<brand>`, `connections:<ws>:<brand>` (the `/connections` page has no cache provider, so it always reads).
  - Members keeps its own table and cards; the table shows from `@3xl/settings` (1722, 1440, 1024 and a 790 px tab), cards at
    1280, 768 and 390. Role column `w-44`; crown and bin side by side in `w-24` (one control tall: rows 69 px, were ~105).
  - Project access rows and the add form switch at `@2xl/settings`; the form is capped at `max-w-3xl`.
  - Connections' provider row switches at `@xl/settings`; the connect/disconnect banner is a `Notice` with Dismiss.
  - Members' and Project access's status lines are a `LiveNotice`. Owner (2026-12-08): the line stays until the next
    result replaces it (plan §2.4: no longer cleared when a request starts), and it has a Dismiss button.
  - Project access and Connections are keyed by business in the board (as Languages and Time were), so a business switch
    drops the last business's status line, share link and OAuth banner (review M1; the bug predates 1b).
  - Hand-over confirm is ink (`confirmVariant="default"`).
  - Skeleton rows measured: Members `h-40 @3xl/settings:h-[69px]`, Project access `h-28 @2xl/settings:h-[73px]`,
    Connections `h-40 @xl/settings:h-28` (real rows vary 78 to 311 px by provider).
- Two pre-existing bugs found by the 1b checks and fixed (both seen on main too):
  - OAuth return that started on `/connections`: in dev, React's double effect ran the notice handler twice, and its
    `replaceState` put the URL back on Settings under the `router.replace`. The handler now runs once per notice.
    Seen in dev only; a production build was not checked.
  - The Members, Project access and Connections confirms opened from code, so closing one left focus on the page body.
    They now use `rememberFocus`. Invitations' Revoke confirm has the same gap; it predates 1a (web 08d396b) and is not
    changed here.
  - After a confirmed removal (Members Remove, Project access Remove/Revoke, Disconnect), `rememberFocus(…)({ removed:
    headingId })` focuses the next row's first enabled control (else the previous row's), else the card heading. It is
    chosen while the row is still there, and both exist on Settings and `/connections` (review M3). Checked: Project
    access Revoke lands on the next Revoke; a Disconnect on `/connections` lands on the next provider's Reconnect.
  - Owner: focus return moves into the shared `ConfirmDialog` in Phase 6 (per tab until then).
- e2e: `settings-layout.spec.ts` now also covers the three tabs at the six sizes plus the 838×900 probe (Members table,
  wrapper not scrolling, action buttons on one line), the read-only user in the three tabs, the OAuth return notice on
  Settings and `/connections` and the bounce back, and the tab cache for five tabs. `e2e/support/port-guard.ts` gains
  `throwawayPort()`: `E2E_THROWAWAY_PORT` picks the stack's web port (default 3900; only 3900–3999), and the guard
  accepts only localhost or 127.0.0.1. `time-layout` and `time-scheduling` use it too (owner/coordinator, 2026-12-08).
  A new e2e case checks that Cancel and Escape put focus back on the opener (Members remove and hand-over, Project
  access remove, Connections disconnect). New jsdom tests: `tests/settings-brand-switch.test.ts` (M1) and
  `tests/return-focus.test.ts` (M3).
- Source checks (`tests/uiux-b3-settings.test.ts`) cover the three tabs.

**Server:** DESIGN_SYSTEM §7 row `Notice`; §10 container steps `@xl/settings` and `@3xl/settings` now in use.

**Checks** (stack above; run with `PLAYWRIGHT_BASE_URL=http://localhost:3961 E2E_THROWAWAY_PORT=3961
E2E_ROLES=owner,viewer,readonly`, `-c playwright.t2.config.ts`):
- Before the fix pass: web typecheck clean; lint 0 errors (3 old warnings in other files); vitest 1663 / 1663 (174 files);
  e2e `settings-layout` 25 / 25, none skipped.
- After the fix pass: typecheck clean, lint 0 errors, vitest 1675 / 1675 (176 files). A first `settings-layout` run was
  cut off when Docker Desktop's engine stopped; after its restart, 26 / 26 passed, none skipped. That run first caught
  a race in the OAuth bounce case: `/connections` drops `?connected=` from its URL once read, so the case now matches the
  path only (passed 3 of 3 alone, then in the full run). Browser checks of the fix pass did run before that (Members live
  regions and Dismiss; Project access Revoke focus; `/connections` Disconnect focus): shots in
  `backups/sma-settings1b/screens/1b-fix/`.
- Keyboard pass at 1440: remove, hand-over and disconnect confirms return focus to their button after Cancel or Escape.
- Project access at 1440 and 390: the share-link notice (email off) and the error tone ("already reaches every project")
  render as `Notice`s; shots `after-1b-owner-project-{link,error}-notice-*.png`.
- One e2e run lost a test to Chromium's `ERR_INSUFFICIENT_RESOURCES`; it passed on rerun.
- The worktree's server deps were installed with `--ignore-scripts` (the ffmpeg-static download failed), then
  `prisma generate`.
- Shots in `backups/sma-settings1b/screens/1b/` (`after-1b-<role>-<page>-<w>x<h>.png`; the three tabs also at 1280, 838
  and 768; `/connections` at three widths; the two notices and the hand-over dialog).

**Fix pass after the four-lens review (2026-12-08):** M1, M2, M3, L1 and L5 fixed as above. Left for later, on purpose:
- L2: after a removal, switching tabs before the reload lands keeps the pre-removal list in the cache until the quiet
  refresh (a failed refresh keeps it). Cheap fix when wanted: drop the cache entry after a successful write.
- L3: the remember-focus steps are copied in five tabs; they fold into the Phase 6 `ConfirmDialog` move.
- L4: one `LiveNotice` now holds the live wrapper (done with M2); further copies go away with the Phase 6 move.

**Open points:** merge with the owner's OK. `time-layout` and `time-scheduling` now run on `E2E_THROWAWAY_PORT` but were
not run in this pass.

## Handover for Tuesday 2026-12-08: start here (written 2026-12-07, last updated ~18:00 IST)

**State:** everything is on LOCAL main and NOTHING is pushed. EC2 runs old code; Neon is shared.
- server main: this handover commit (about 131 commits ahead of GitHub; docs since fa9c7bb: the ads plan revision plus handover updates);
- web main b14f85b (100 ahead; calendar P1 merged 12-07 ~17:58).

**Start 12-08 here:** all four plans are reviewed and every owner question is answered. The calendar P1 is merged. Start the 4 lanes (below), plus the small P1 follow-ups listed under "Calendar P1 bugs". No agent is running overnight.

Push only with the owner's explicit yes, each time. When the owner says push, follow "Waiting for deploy (2026-12-07)" above, and add `scout-ideas` to EC2's `WEB_FEATURES`.

**Neon is migrated through `20261207120000`:**
- Scout `20261204190000` and `190100`;
- Google Ads `20261207100000`, `110000`, `110100` and `120000`.

Until EC2 is deployed:
- no local Snooze or Archive of ideas;
- `GOOGLE_ADS_ENABLED` stays off everywhere;
- never start a two-account workflow (F6) against Neon.

### How we work from 2026-12-08 (owner decisions)

**Four lanes run at once, one builder each:**
1. calendar and workflow;
2. Settings;
3. Scout ideas list;
4. ads checklist.

**Process for every item:**
- Every plan gets a four-lens review (correctness, security, performance, maintainability), and so does every branch before it merges.
- Every open choice goes to the owner as a question with a recommended answer. Builders stop and report instead of deciding.
- Merges go one at a time, bug fixes first, then whichever branch was ready first. A change to `shared/` merges server first, then web straight after.
- Local tests use Docker `sma-testdb:55432` only, never Neon.

**Daily:** this "Done / Still left" checklist is carried forward every day, and nothing is dropped.

**Plans and owner answers:**
- **Calendar and workflow:**
  - `backups/sma-calroad/server` branch `calendar-roadmap` (7c8be03): `docs/superpowers/plans/2026-12-07-calendar-workflow-roadmap.md`;
  - owner answers in `backups/sma-calroad/review-and-answers.md`.
- **Settings:**
  - `docs/superpowers/plans/2026-12-07-settings-redesign.md` on server main (merged with Phase 1a);
  - answers in `backups/sma-settings/review-and-answers.md`.
- **Scout ideas list:** `backups/sma-scoutux/server` branch `scout-ideas-ux` (3564366): `docs/superpowers/plans/2026-12-07-scout-ideas-ux.md`. NOT reviewed yet; 17 owner questions.
- **Ads checklist:** `docs/superpowers/plans/2026-12-07-ads-checklist-roadmap.md` on server main. NOT reviewed yet; 10 owner questions. The owner asked for its review FIRST THING on 12-08.

### Done / Still left

**Done on 2026-12-07 (local main):**
- [x] Scout lifecycle, ideas screens and smarter Scout: server merge of scout-smart, plus 9cc9d70; web merge of scout-ideas. Neon migrated.
- [x] Time & scheduling redesign (web 31cf74f) and its layout (web d63a36d).
- [x] Top-bar hydration error: menus gated with `useHydrated` (web f5a67f0).
- [x] Google Ads connection, reviewed and fixed (server a6e4cce, web a0c7943). The picker cap is 2,000 calls per brand per day (d1dbb6d). The switch is off.
- [x] Design-system doc rows for EmptyState and ListDetail (server 40d9132).
- [x] Channel logos in the idea-card chips (web 860b5ca, 08d396b).
- [x] Calendar fixes `cal-fixes-1207` (server cbc37bc, web 3595456):
  - R6: the bell badge counts groups;
  - R9: shared `EDITABLE_STATUSES` / `STAGE_WAITING_STATUSES` (Brief, Creator and Quality picks), the brand-day wizard, `UNFINISHED_BY_STAGE`;
  - R1: the overdue rule;
  - R10: checked, not a bug;
  - R12: lint.
- [x] Settings Phase 1a (server fa9c7bb, web a0603e8):
  - the shared frame (`SettingsTab`, `LoadedSection`, `PillTabs` for Settings, Performance and CRM);
  - the tab cache (`useLoad` with `set(data)`);
  - container-query layout;
  - the e2e fixture `scripts/settings-fixture.ts`.
  - Four-lens review: no blockers, every finding fixed. The accepted trade-offs are in its HANDOVER entry.
  - jsdom, `@testing-library/react` and `@testing-library/dom` are now web dev dependencies.
- [x] Calendar P1 bugs R2, R3, R4: MERGED into local web main 2026-12-07 ~17:58 (fast-forward to b14f85b; not pushed):
  - R2: Approve is hidden while the draft or the alt text is open, with no leak through the peek footer.
  - R3: an old chain failure shows a muted "Last run failed".
  - R4: shell menus wait for hydration, and the e2e fails on a hydration warning.
  - The owner decided (17:05) to clear the approval note when the person's own save moves the pin. Built at head `5a2b12d`.
    - It also clears after the person's own alt-text or picture save, since that save moves the pin too. Confirm with the owner during review.
    - Web tests pass: 1578.
  - **Four-lens review DONE 12-07 evening** (reports `backups/reviews-1207/p1-*.md`). Security and performance are clean. Not mergeable yet:
    - HIGH: commit 1273ac2 deleted the e2e block "day presets just after local midnight east of UTC" (`e2e/phase6.spec.ts`, line 641 in 08d396b). Restore it unchanged.
    - Merge conflicts with main in `e2e/global-setup.ts` and `e2e/README.md`. Resolve onto main's `DEFAULT_ROLES`: `ROLES = [owner, viewer, admin, readonly, approver]`, and the approver signs in by default only when `E2E_APPROVER_EMAIL` is set. Keep both README rows, plus one sentence that a named `approver` needs its values.
    - Commit messages mention tests (1273ac2, 0f7c0bf, test-only bfce3b6). Squash bfce3b6 into 0f7c0bf and reword them (unpushed, so safe).
    - Lows worth doing in the same pass:
      - an own save should also disarm "Confirm: reject" and reset `dateChanged` (`release-panel.tsx:375`; move the comment at :370);
      - add a test that `DraftSection.onSaved` calls `setOwnSave`;
      - wrap `brand-switcher.tsx:52-61` `DialogTrigger` in `UntilHydrated`;
      - hide `DateChangedDialog` while suspended;
      - drop the unread `DrawerData.workflow` and the `failedNow` alias;
      - add a "for tests" doc on `SlotsContext`.
    - Owner answered: an Analyst or SEO drawer that shows muted in Overview and red in the header stays as is; just reword the comment.
  - **Fix pass DONE 12-07 at 17:37:** rebased onto web main a0603e8, new head `b14f85b` (4 commits: 28619c3, caf4845, 3303ede, b14f85b).
    - Conflicts resolved onto `DEFAULT_ROLES`; the IST-midnight block restored byte-identical; commit messages reworded.
    - Lows a and c–g done.
    - Typecheck and lint clean; unit suite 168 files / 1620 passed.
    - Backup of the old head on local branch `wfui-pre-rebase` (5a2b12d): delete it after the merge.
  - **e2e on the test DB (12-07, wfui_stack on localhost:55432):**
    - Hydration block: 4/4 cold and 4/4 warm, as owner and approver, with the editor at 1440 and 390.
    - IST-midnight block: passes only when the brand is Asia/Kolkata; fails with Paris or a NULL zone. It's a spec assumption, the same on main: "today" follows the brand's zone.
    - Logs are in `backups/sma-wfui/stack/logs/*-1207b-*`.
    - /social logged a 500 on `GET .../insights/channel` on the test stack (not hydration). Look at it.
  - **Still open for 12-08:**
    - Pin the IST-midnight spec's brand to Asia/Kolkata, or ask the owner whether the person's day should win over the brand's.
    - Low (b): pin `onSaved → setOwnSave` (`content-panels.tsx:1652`).
    - The rest of phase6 needs the old seed-t2 data (gone), and `seed-workflow-states.mts` hardcodes dev-brand ids.
    - Worktrees and branches are removed; the `wfui_stack` DB is kept on sma-testdb.
  - ~~FIRST THING 12-08 (owner: test before merge):~~ done on 12-07, see above.
    - Run the e2e on the test-DB stack (sma-testdb, ports 3930/3931), at 1440 and 390: the restored IST-midnight block, and the hydration block cold and warm, as owner and approver.
    - Then a fast-forward merge into web main.
    - Still open: Low (b), a test that `DraftSection.onSaved` calls `setOwnSave` (`content-panels.tsx:1652`), or a browser check of it. Review Lows 6 and 7 are unchanged.
  - The R3 red case is checked by unit test only.
- [x] Cleanup:
  - finished worktrees and branches removed (Scout ×3, time-layout, settings-redesign);
  - backups from before 12-07 deleted;
  - test DBs `sma_local` and `sma_local_tpl` dropped.
  - Lesson repeated: never run plain `npm install` in `apps/*`; use `npm install --prefix .`.

**Calendar and workflow (Lane 1), still left, in order:**
- [ ] R5: browser walk of last week's features, plus the R6 badge and R9 Kolkata-brand-in-New-York-browser wizard checks.
- [ ] R7: the calendar shrinks beside the side panel at 1440 (readable = card ≥ 640, day ≥ 80, row ≥ 72, two-row toolbar; otherwise the panel goes over).
- [ ] F1 and R8: campaign workflows.
  - Every post is tied to the campaign, at most 2 per account without a schedule, and 30 in total.
  - An ended campaign is refused at start; one that ends mid-run stops and refunds.
  - A post with no slot is kept undated but tied, and counted (plain Planner runs too).
  - Posts are ordered by date within each channel.
- [ ] F2: Quality warns on a carousel with too few pictures (person-only, wording from `REFUSE.minImages`).
- [ ] F3: the editor's Back goes to Overview, Calendar or Channels (the origin is carried through the Calendar drawer). Also R11: the phone indicator as an icon, and the 8 px nudge.
- [ ] F4: `posteditor` on locally, after R2, R4 and R5.
- [ ] F5: the activity feed reads only new events (`after` cursor).
- [ ] F6: several accounts on one channel. Test DB only until EC2 is deployed. An account and draft-only can't both be ticked; a duplicate-idea move is refused.
- [ ] F8: the `content.approveAsClient` permission, in two steps (slug fallback until after the deploy, then the owner's Neon count must be 0).
- [ ] F7: browser push, LATER (keep its security and performance requirements).

**Settings (Lane 2), still left:**
- [x] Browser check of Phase 1a on the test-DB stack (2026-12-08): no regression, see the Phase 1b entry.
- [~] Phase 1b: Members, Project access and Connections on the frame: built on `settings-1b` (2026-12-08), awaiting the four-lens review and merge.
- [ ] Phase 2:
  - Resend with "Replaced";
  - paged invitations (50 per page, exact counts);
  - own-role changes refused;
  - the strict-subset rule for project roles;
  - signed-in acceptance into existing accounts;
  - last active per workspace (hourly; "Not recorded yet");
  - one-row member updates;
  - the EmailOutbox index.
- [ ] Phase 3: Roles: holders (only projects the viewer can open), the stale-edit 409 with Overwrite, people counts, delete refused only for pending invites.
- [ ] Phase 4: Connections in 5 groups, unconfigured providers folded, "Last updated".
- [ ] Phase 5: Languages and Time leftovers.
- [ ] Phase 6: consistency and tests.

**Scout ideas list (Lane 3), still left:**
- [x] Four-lens review of the plan DONE 12-07 evening: all four reports in `backups/reviews-1207/scout-plan-*.md`. No High security findings. The plan needs a revision before building.
  - Correctness headlines: H1 a web defaulting to `sort=fit` on an older server breaks the whole drawer, and "Clear filters" keeps `fit` (EC2 server first, and the web falls back to `best` once on a refused sort/cursor); the bulk-filter body must carry `sort` and a strict `status` (missing status widens to "all"); preview returns a digest of the ids and apply sends it back (409 on mismatch); Undo after "archive all expired" can never work (skip past-window rows, say "Can't be undone"); `act` must return `{ok, changed} | {ok:false, status, detail}` for review mode; review progress counts from the entry card.
  - Security headlines: one shared per-person row budget across both bulk routes; a batch id plus the filter stored once in the audit; `liveFitIds` as a tagged `$queryRaw`.
  - More owner Qs: Apply changes exactly the previewed ideas [rec. yes]; expired dismiss/archive is final, no Undo toast [yes]; EC2 server first AND a web fallback [both]; progress "40 of 151" [yes]; shared row budget 2,000 per 10 min, Undo exempt [yes]; batch id in audit [yes]; keep `content.create` for bulk on a filter [yes]; 120-a-minute read limit on the ideas GET [yes].
  - Performance headlines: review mode must not refresh the whole list after each decision (`act` gets a `quiet` option, refresh once on leaving); measure the whole `sort=fit` route (not EXPLAIN on Docker), run `liveFitIds` in parallel and limit it to the tab's status; keep the 5 s transaction timeout and read `liveIds`/`productOk` before the bulk transaction. Owner Qs: refresh the page once on leaving review [rec. yes]; the bulk preview gets its own 30-a-minute limit [rec. yes].
  - Maintainability headlines: Phase 0 and Q17 are out of date (jsdom and RTL are on main now, so Phase 0 shrinks to the IntersectionObserver stub); name `SegmentedRadios size="sm"` for Cards / Lines; update DESIGN_SYSTEM each phase; one helper on `ideasWhere` (no `ideasListWhere` copy); a shared `expiredWhere`; one tiered pagination loop; a container step in the drawer, not `max-sm:`; build Phases 1 and 2 in series; copy the `--unsaved-bar-h` pattern; rebase onto current `shared/`.
  - New owner questions: N1 one branch per phase, 1→2→3→4→5 (rec. yes); N2 Playwright only for review mode (rec. yes); N3 `SegmentedRadios` (rec. yes). Plus the plan's 17 (Q17 is now moot).
  - Then fold the findings into the plan and the owner answers it.
- [x] Owner answered EVERY Scout question 2026-12-07 evening (binding; full text in `backups/reviews-1207/owner-answers.md`):
  - Best first: advice first, product fit within each tier. It's the default, and "Scout's ranking" stays in the menu. The EC2 server deploys first, and the web falls back to Scout's ranking on a refused sort.
  - Review mode:
    - starts at the focused card; progress reads "40 of 151", with the total fixed at entry;
    - leaving goes to the last idea reviewed, with one refresh on leaving;
    - Dismiss without a reason;
    - **Undo key is Ctrl/Cmd+Z** (not U), only while review has focus and no text field is focused, plus the button.
  - Compact line date: "found" age, the window end when there is one, the snooze date on Snoozed.
  - Logo chips show counts, plus Unassigned only when needed; the drawer hides the platform filter row.
  - Bulk on a filter:
    - every page, applying exactly the previewed ideas (409 + re-confirm if changed), all or none;
    - expired ideas: Archive (first) or Dismiss, final, no Undo;
    - 500 per request; a shared 2,000-rows-per-10-min budget (Undo exempt); the preview limited to 30 a minute;
    - a batch id in the audit; `content.create`;
    - the generic menu only.
  - Load on scroll stops at 200; drawer only; inside the `scout-ideas` flag; Cards/Lines per browser with SegmentedRadios.
  - A 120-a-minute read limit on the ideas GET.
  - Branch per phase (1 → 2 → 3 → 4 → 5, with 1 and 2 in series); Playwright for review mode only. Q17 is moot.
- [x] Plan revised with all findings + answers on `scout-ideas-ux` (13e4db6, rebased onto main; Q18–Q28 added). Follow-ups: History 'Window passed' excludes held ideas; Undo after bulk-by-filter is offered (expired stays final) with budget headroom (2,000 + 500 per 10 min), not a flat exemption. Merge the plan doc into main with Phase 1.
- [x] Phase 0: the IntersectionObserver stub only (`tests/stubs/intersection-observer.ts`), first commit of web `scout-ux-1-scroll`.
- [~] Phase 1: load on scroll and Jump to top BUILT 12-08, not merged: web `scout-ux-1-scroll` (worktree `backups/sma-scoutux/web`), docs on server `scout-ideas-ux` (DESIGN_SYSTEM: `useLoadOnScroll`, `JumpToTop`, `--ideas-bar-h`, Scout's ideas list). Waiting for the four-lens review, then merge server (plan + docs) and web; no `shared/` change.
  - New: `use-load-on-scroll.ts`, `jump-to-top.tsx` (`JumpToTop`, `useBarHeightVar`), `autoLoadOn`/`countText`/`jumpLabel`/`AUTO_LOAD_MAX` in `lib/ideas-filter.ts`, `loaded` and `settling` from `useIdeasPages` (the Ideas panel ignores them).
  - Browser-checked on the test stack (sma-testdb `scoutux_stack`, server 3970, web 3971, 305 seeded ideas) at 1440, 390 and a 400 px drawer: stops at 200 with the line; Shortlisted (45) loads fully and the count goes; Jump to top above the bulk bar at 390 (reason field open); a refused page shows the button's alert and loads nothing more; offline, the page waits and finishes when back. Screenshots `backups/sma-scoutux/screens/p1`.
- [~] Phase 2: compact view and logo filter chips BUILT 12-08, not merged: web `scout-ux-2-compact` (worktree `backups/sma-scoutux/web`, from main e750404), docs on server `scout-ideas-ux` (DESIGN_SYSTEM: `PlatformQuickChips`, `IdeaCard` `compact`). Waiting for review; no `shared/` change.
  - Cards / Lines per browser (`scout-ideas.view.v1`); the line shows the found age, the window's last day, the snooze date on Snoozed; logo chips with counts, Unassigned only when needed; the drawer drops its Active filters row.
  - The narrow step is `@max-md` (under 28rem), not the plan's `@max-sm`: the narrowest drawer is 400 px, so under 24rem never fired.
  - Fix pass after the four-lens review (`reviews-1208/scout-p2-review.md`, owner answers `scout-p2-owner-answers.md`):
    - H1: Z on a line opens the full card with its Snooze menu ("Pick a date" keeps its form).
    - M1: focus moves only after the line's own button or Details/Less, never on a mount, a page, a poll or the Lines switch.
    - M4: an ended snooze back in To review shows no past "back" date.
    - M2 (owner: the bigger option): `useStoredChoice` (`components/shell/use-stored-choice.ts`) now holds all seven remembered choices with their keys and behaviour: `cal.view.v1`, `tasks.view.v1`, `agent-strip.collapsed.v1`, `peek.width.v1`, `ws.layout.v1` (and its `.hint`), `nav.agentOrder.v1`, `scout-ideas.view.v1`. The top bar's Logs open/closed (`ws.logsOpen`) moved onto it too (owner: consolidate every copy). Left as they are: records rather than choices (the agent watcher's seen runs, Today's marks, the due-stories dismissal time).
    - M3: `SegmentedRadios size="sm"` is 44 px on touch screens (all five callers).
    - Lows: cached date formatter, one found-age helper, the line named title first, no Cards flash on reopen, no `aria-controls` on a closed line (recorded in the plan).
  - Browser-checked on the test stack at 1440 and 390 and a 400 px drawer: Lines saved and read back after a reload; a chip toggles the filter and shows pressed. Screenshots `backups/sma-scoutux/screens/p2`. The app has no dark theme (`color-scheme: light`); the "dark" shots emulate the browser preference and look the same.
- [~] Phase 3: best first BUILT 12-08, not merged: server `scout-ux-3-best` (worktree `backups/sma-scoutux/server`, from main c4164a1), web `scout-ux-3-best` (worktree `backups/sma-scoutux/web-p3`, on main a93cec1a). **`shared/` changed** (`shared/ideas.ts`: `fit` sort, `IDEA_SIGNAL_FILTERS`, `IDEA_HISTORY_KINDS`); synced to web, mobile not synced (web only).
  - **Deploy order: the EC2 server before the web** (owner Q18). A web ahead of its server gets a 400 on `sort=fit` and falls back to Scout's ranking once; an older server ignores `signal` and `kind`, so those don't narrow until it updates.
  - Server: `sort=fit` (six tiers: advice, then a live product; best's order inside), cursor `{o:"fit",t,…}`, one paging loop for every sort (`readTiers`), `signal=product_fit`, `kind=expired` (History only; held ideas excluded, owner Q25), a 300-a-minute read limit per person on the paged GET (owner Q24, raised from 120 after the review counted fast triage at 80 to 160; the legacy list is not limited).
  - Measured end to end on the test DB (`tests/db/idea-list-fit-measure.db.test.ts`, opt-in with `MEASURE_FIT=1`; 5,000 ideas a brand, 200 products): each tier read 1-4 ms; a page reads 1-4 tiers in sequence; handler 7-28 ms against 9-24 ms for `sort=best`. No index added. On Neon a fit page costs (tiers read - 1) x the round trip more than best; the upgrade path is in the route's comment.
  - Web: "Best first" is the drawer default, "Scout's ranking" in the menu; Filters gets "Strong product fit only" and, on History, "Show: All / Window passed". A drawer filter saved before Best first with Scout's ranking (the old default) moves to Best first once (owner answer 1, `backups/reviews-1208/scout-p3-owner-answers.md`): the saved value carries `v: 2`, so Scout's ranking chosen after the change sticks. A drawer that fell back on an older server stays on Scout's ranking for the tab's session.
  - Browser check: at the end-of-day lane pass (owner, 12-08).
- [ ] Phase 4: review mode.
- [ ] Phase 5: bulk on a filter.

**Ads checklist (Lane 4).** The owner's checklist shows 3 of 12 ticked; the real count is 5 done.
- [x] Connect the Meta Ads API (built earlier; untick → tick on the owner's checklist).
- [x] Connect the Google Ads API (12-07; off until the deploy and the redirect URI).
- [x] Connect the Shopify orders API.
- [x] Daily sync: Shopify orders, plus Meta and Google spend.
- [~] Date range picker: on the performance tabs; campaign-wise spend and ROAS wait for A.
- [x] Four-lens review of the plan DONE 12-07 evening: `backups/reviews-1207/ads-plan-{correctness,security,performance,maintainability}.md`. The plan needs a revision before any build. Headlines:
  - C would break EC2: old code reading a `GOOGLE_BUSINESS` data-source row on the shared Neon could stop every brand's daily sync. C goes behind an off-by-default switch, and its first row is written only after the deploy.
  - A must mark campaigns REMOVED only after a complete read of the current ad account, from the after-run hook (never on a partial read or a backfill), and only on the daily run.
  - Google Ads quota: there is no project-wide counter. The picker's 2,000 per brand plus an uncounted sync can use up Explorer's 2,880 a day. Add one shared counter with a reserve for the nightly syncs.
  - E: use the last visit, not the first, for last click; bucket days by the ad account's day; raise `ORDER_NODE_COST`; compute on read instead of a stored `AttributedDay` copy.
  - Meta reads in A, D and F go through `data/meta-ads.ts` (usage throttling), not `providers.ts` `call()`.
  - The plan still lists the Google Ads connection as to-do (it's merged). It needs a branch and migration order with at most one migration branch open at a time, and a docs line per item.
  - F: rolling product totals, not per-day rows. G: only draft new reviews, with their own hourly limit.
  - New owner questions (recommended in brackets), on top of the plan's 10:
    - Ads tab counts only the accounts connected now [yes];
    - plain SVG chart [yes];
    - "no purchases" alert only for sales campaigns, as its own change [yes];
    - drill-down in the Overview peek [yes];
    - stop live review reads after the first full sync [yes];
    - Meta "ongoing" = switched on and not past its end [yes];
    - attributed sales by the ad account's day [yes];
    - shared Google Ads daily budget, picker cut to about 300 to 1,000 per brand [yes];
    - F rolling 7- and 30-day totals, top 200 products [yes];
    - landing source only from the capture start, said on screen [yes];
    - AI drafts only for reviews after the sync is on [yes];
    - a week's delay to hide a deleted review [yes].
  - Security headlines:
    - D/F: check that the campaign belongs to the brand before any platform call, using only the stored ids (one Meta or Google manager login can see other clients' campaigns).
    - G: auto-reply only when the review has no reply at send time, with a conditional "sending"/"cancelled" update and one job per review; record automatic sends with no actor; give auto drafts their own cap; plain-code checks on the output; default "drafts only".
    - New tables need `workspaceId` and the composite brand link.
    - Blank deleted reviews; route Google calls through a helper that refuses `:mutate`; never log raw landing URLs.
    - Owner Qs:
      - erase a review deleted on Google, keeping only the rating [yes];
      - purge reviews 30 days after a disconnect [yes];
      - attributed ROAS is information only [yes];
      - no `catalog_management`; use URL matching [yes];
      - auto-reply never replaces a person's reply [yes];
      - store only the matched campaign id, not raw `utm_campaign` [yes].
- [x] Owner answered EVERY ads question 2026-12-07 evening (binding; full text in `backups/reviews-1207/owner-answers.md`):
  - E: store landing source + MATCHED campaign id only, from the capture date; the owner asks AskCart for journey fields and adds the UTM tags (Meta `utm_campaign={{campaign.id}}`, Google `{campaignid}` via the Final URL suffix). Attributed figures are "unverified", information only; days are by the ad account's day.
  - G: drafts only (a person approves every reply); AI drafts only for new reviews, with their own hourly limit; no public AI label.
  - C: store reviews while connected; blank a review deleted on Google (keep the rating); delete 30 days after a disconnect or location switch; stop live reads after the first full sync; store the daily profile numbers; a weekly delete re-read is fine.
  - A: "ongoing" = switched on and not past its end; mark removed only after a complete read. The "no purchases" alert fires only for sales campaigns, as its own small change after A.
  - F: Google Shopping/PMax first; Meta later by URL matching (never `catalog_management`); rolling 7/30-day totals, top 200 products.
  - D: basics only (locations, age, gender), read-only.
  - B: spend + ROAS chart in plain SVG; the drill-down is a side panel reusing the Overview peek.
  - The Ads tab counts only the accounts connected now, everywhere.
  - Google Ads: one shared daily counter, about 1,500 reserved for the nightly syncs, the picker cut to about 300 per brand.
- [x] Plan revised with all findings + answers and merged into local main (branch `ads-plan-rev` at 45a281b). It has an 11-branch order with one migration branch open at a time.
  - Follow-up answers:
    - auto drafts 20/hour per location, all ratings;
    - anyone with `publish.execute` approves, edits or discards replies;
    - show campaign budgets in A;
    - one Business Profile location per brand;
    - last click, labelled "unverified";
    - F also matches non-Shopping/PMax Google campaigns BY LINKS (owner's choice, against the recommendation).
  - Note: counting only connected accounts changes today's totals and export for brands with a disconnected account.
- [ ] A: list ongoing campaigns per platform.
- [ ] B: daily spend and detailed analytics views. Built 2026-12-08 on `ads-days-view` (server + web), not merged:
  spend + ROAS pair, Days table and CSV/Excel export, campaign peek via `?campaign=`, CTR/CPC/CPM, digest "through".
  Totals, export and digest now count connected accounts only. A platform in its first sync is not "missing": its
  days aren't partial, and with only first-sync platforms the tab says it is reading the history (owner).
  Custom ranges go up to 366 days on every Performance tab, with a "12 months" preset, so the weekly view (over 92
  days) is reachable. "Before" figures are hidden wherever the period before starts ahead of the stored history
  (`previousCovered`; Ads tab, Search tab, URL history, both chat tools, the digest's stored Search week); Search
  Console keeps 90 days back, so its tab says "Search Console data from <day>".
  Review fix pass 2026-12-08: panel close keeps the picked range, digest "no data yet" for a platform synced only
  before the week, cleaned names in the campaign-day export. The weekly digest now shows "was" (last week) figures for
  Search and each ads platform, hidden with a one-line reason where stored history doesn't cover that week (owner);
  digests stored before that show no "was". UI/UX review pass 2026-12-08 done (measured chart canvas, readout beside
  the crosshair or a fixed phone line, weekly Days table, scroll cues, export labels "Export … to Excel/CSV").
  Merge server first (shared/ changed), then web; re-sync the mobile shared copy.
- [ ] C: sync the Google Business Profile.
- [ ] D: targeting and audience per campaign.
- [ ] E: ROAS and attributed sales per day (needs the owner's privacy decision on order source and UTM).
- [ ] F: click a campaign to see its products.
- [ ] G: automate replies to Business Profile reviews (owner rules first).

**Owner actions, still left:**
- [ ] Permission to push, then the EC2 deploy (`docs/DEPLOY_EC2.md`). Then `scout-ideas` in EC2 `WEB_FEATURES`, and the products backfill re-run.
- [ ] Google OAuth redirect URI `<server>/api/v1/integrations/google_ads/callback`, then `GOOGLE_ADS_ENABLED` on EC2.
- [ ] Google branding verification, privacy-policy wording, production domain, demo video.
- [ ] 7 Boisetchiffons carousels need pictures before they can be scheduled.

## Post Preview, branch `post-preview` (server + web, written 2026-12-08, not merged, not pushed)

- Plan: `docs/superpowers/plans/2026-12-08-post-preview.md` ("As built" section at the top). Reviews:
  `backups/reviews-1208/post-preview-plan-review.md` and `post-preview-review.md`.
- **What:** `/calendar/<postId>/preview` (web, flag `posteditor`): Instagram feed, carousel, Reel and Story, Facebook,
  Pinterest, drawn from exactly what the publisher sends (`shared/publish-content.ts`, now used by
  `executePublication` too; nothing published changes, proven by a parity table over all 10 channels). Version
  switcher (latest by default; an older approved one is "Approved earlier, superseded"), account switcher (the post's
  own platform), readiness notices outside the post. Entry points: the drawer, the editor (unsaved draft in a new tab),
  the calendar day popover.
- **API:** `GET/POST content/:id/preview` (see API_CONTRACTS "Post Preview"). Attempts in the post view now carry
  `contentVersionId` and `version`; the drawer and the preview say which version a scheduled or published post carries.
- **No migration.** `shared/` changed: merge server first, then web, and run the sync.
- **Later branch:** Threads, LinkedIn, X and YouTube mocks (registry entries); the readiness input builder shared
  between `releaseState` and `unsavedPreview`.
- **Local stack:** `backups/sma-preview/stack` (`up.sh`, the storage stub on 3992, `scripts/preview-fixture.ts`, which
  refuses any DB but a `preview_*` one on localhost:55432).
