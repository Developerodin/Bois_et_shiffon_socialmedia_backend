# Plans catalogue

Written 2026-12-03, about 16:30 IST, read-only. It was checked against server `main` `3850c9a` and web `main` `23ebd5f`. Server `main` is 94 commits ahead of `origin/main`; web is 106 ahead.

It covers:
- the 49 plan files in `docs/superpowers/plans/`, dated 2026-10-28 to 2026-11-30;
- the post editor review and plan, and the reels media spec, in `docs/reviews/`;
- the three baseline docs;
- the specs and briefs that have no plan file of their own.

How each status was decided:
- A status comes from merge commits (`git log --merges`), grep of the code and the `HANDOVER.md` sections it cites.
- The checkboxes in the plans are never ticked, so they say nothing about status.
- Mobile-only tasks are marked "mobile (out of scope)" and left out of the done/total counts.
- "(unverified)" means it was not confirmed in the code.

Status words:
- **Done:** merged and present in the code.
- **Partly done:** some phases are not built.
- **Not started.**
- **Superseded:** a later plan replaced it.
- **Blocked:** the phase waits on the owner or an outside party.

A merged phase that waits only on an outside approval is still **Done**, with its "Blocked by" cell filled.

**Update 2026-12-04 (end of day):** marked done what merged today: the post editor (PR-1, PR-3/4 as approval pinning,
PR-5, PR-6, PR-7, PR-8, PR-10; PR-0 and PR-U merged 12-03), the review drawer (D1–D7, which replaced PR-2 and PR-9),
brand time zones and the calendar in the brand's zone, and the workflow's Phase 7, owner answer 6 and the time-zone
calendar leftover. Merge ids are in `HANDOVER.md` "End of day 2026-12-04". Nothing is pushed. The counts below are
from 12-03 except where a row says otherwise.

## 1. Summary table

### Partly done (3)

| Plan (file) | Area | Date | Status | Done/total | What's left | Blocked by |
|---|---|---|---|---|---|---|
| `2026-11-27-product-aware-content-workflow.md` (and its child plans; see §2.1) | Content calendar and agent workflow | 11-27 | Nearly done (12-04 pm) | 8 of 8 phases built | Left: reviewer LATER items; several accounts on one channel (owner question). Variants and the preview count were already built (checked 12-04). | Owner decisions: double credits, Pinterest board, pause model, preferred days replace or narrow channel days, started-notice recipients. |
| `2026-11-27-crm.md` | CRM | 11-27 | Partly done | Phase A of 4 phases | Phase B (Instagram/Messenger, 7.5 d), Phase C (AskCart customers, 4 d), Phase D (Gmail, 4 d plus verification) | Meta app roles or review; AskCart customer API; B&C's Google Workspace answer |
| `2026-11-24-phase-3-crm.md` | CRM, digest, blog, quotes, Google Ads | 11-24 | Partly done | Tier 1 done, Tier 2 superseded, Tier 3 not started | Tier 3, Google Ads, Tasks 17–19 (5 d). No later plan covers it. | Google Ads developer token |

### Not started on 12-03 (2 work items in 3 files; by 12-04 the post editor is partly done and the other two moved to Fully done)

| Plan (file) | Area | Date | Status | Done/total | What's left | Blocked by |
|---|---|---|---|---|---|---|
| `docs/reviews/2026-12-03-post-editor-plan.md` (plus `-review.md`) | Post editor and integrity | 12-03 | **Partly done (12-04)** | 12 of 15 merged or replaced (PR-0, 1, 3, 4, 5, 6, 7, 8, 10, U merged; PR-2 and PR-9 replaced by the drawer) | PR-11 full-page editor, PR-12 `MediaManager`, PR-13 product picker. Pre-deploy checks (a), (c), (d) on Neon (HANDOVER 12-04). | Owner questions in HANDOVER 12-04 |

### Fully done (40 on 12-03, plus 2 on 12-04)

Added 12-04:

| Plan (file) | Area | Date | Done/total | Evidence | Left / note | Blocked by |
|---|---|---|---|---|---|---|
| `docs/reviews/2026-12-04-post-review-drawer-plan.md` | Post review drawer | 12-04 | D1a–D6 merged; D7 folded into the existing footer as planned (unverified) | merge `4f2a8ba` / web `87d8c01` (12-04); review `backups/sma-drawer-premerge-review.md` | Owner: smaller drawer header on phones; remove a picture's note with the picture. Later: per-picture alt text | none |
| `docs/reviews/2026-12-04-reels-strict-media-spec.md` | Publishing integrity (= post editor PR-0) | 12-04 | 1/1 | merge `91fd610` / web `d7af803` (12-03) | none | none |

From 12-03:

| Plan (file) | Area | Date | Done/total | Evidence | Left / note | Blocked by |
|---|---|---|---|---|---|---|
| `2026-10-28-brand-assets-v2.md` | Brand assets | 10-28 | 5/5 (Task 5 mobile) | `server/research/brand-assets.ts`, `colorsEditedAt` in schema | none | none |
| `2026-10-28-brand-summary.md` | Brand summary | 10-28 | 5/5 (mobile parts out of scope) | `server/research/brand-summary.ts`, "Owner's choices" in `server/content/knowledge.ts` | none | none |
| `2026-10-30-ai-reels.md` | Reels engine | 10-30 | 9/9 server (Tasks 7–8 mobile) | `server/reels/`, handover l.1261 | Never run live | Higgsfield credits |
| `2026-10-30-user-activity.md` | Admin activity | 10-30 | 6/6 | `app/api/v1/activity/page-views`, `admin/activity/[userId]` | none | none |
| `2026-11-03-audit-fixes.md` | Audit fixes | 11-03 | Phases 1 and 3 (2 and 4 are mobile) | handover l.1357; `docs/handover/2026-11-03-*` | Phase 5 web polish: some items folded into 3a/3b; the rest (unverified) | none |
| `2026-11-03-refined-workspace-shell.md` | Web shell | 11-03 | 4/4 | shell in web; later work went through the B&C roadmap plans | Its "Roadmap after the shell" was replaced by later plans | none |
| `2026-11-13-instagram-stories.md` | Stories | 11-13 | Tasks 1–13 and 20 (14–19 mobile) | handover l.1184 (all review items fixed 11-16) | Go-live: an end-to-end run on an IG Business account | IG Business account; Higgsfield credits for Generate |
| `2026-11-16-server-web-split.md` | Architecture | 11-16 | 9/9 | web merge `4dd4698`; handover l.1043 | none | none |
| `2026-11-17-foundations-0a-server-safety.md` | Server safety | 11-17 | 13/13 (Task 12 mobile) | handover l.1011 | none | none |
| `2026-11-17-foundations-0b-web-plumbing.md` | Web plumbing | 11-17 | 10/10 | handover l.966 | none | none |
| `2026-11-17-foundations-0c-web-ui-kit.md` | UI kit, a11y | 11-17 | 13/13 | handover l.905 | none | none |
| `2026-11-17-feature-1-brand-library.md` | Brand look, library | 11-17 | 7/7 | handover l.867 | none | none |
| `2026-11-18-feature-2-photoshoot.md` | Photoshoot | 11-18 | 7/7 | handover l.780 | Fashion tiers never run live | Higgsfield credits |
| `2026-11-18-feature-3a-reels-plan-storyboard.md` | Reels web | 11-18 | 13/13 | handover l.717 | none | none |
| `2026-11-18-feature-3b-reels-steps-voice.md` | Reels web | 11-18 | 10/10 | handover l.643 | none | none |
| `2026-11-19-feature-3c-reels-render-review-publish.md` | Reels web | 11-19 | 11/11 | handover l.522 | none | none |
| `2026-11-19-chat-products-expand.md` | Chat | 11-19 | 4/4 | web `c9f37e3`; handover l.499 | none | none |
| `2026-11-19-languages.md` | Languages | 11-19 | 4/4 | web `8ed684b`; handover l.479 | none | none |
| `2026-11-20-overview-side-peek.md` | Overview | 11-20 | 5/5 | merge `a1d9d4d` | Two side by side (A3) was out of scope; full pages for posts and docs not built | none |
| `2026-11-20-phase-0-quick-wins.md` | B&C roadmap Phase 0 | 11-20 | 10/10 (Task 10 mobile) | web `2d5efc6`, `af5a35e`, `23d88ae`, `c9a44e8`; handover l.230 | none | none |
| `2026-11-20-phase-0-followup.md` | B&C roadmap Phase 0 | 11-20 | 7/7 | web `118bcc5`, `ac03d90`; handover l.343 | none | none |
| `2026-11-20-uiux-audit-fixes.md` | UI/UX audit | 11-20 | 17/17 | web, all on 11-20: A1 `4a7b691`, A2 `7bbfa89`, A3 `9c962a4`, A4 `ec5b108`, A5 `c0bfdf7`, A6 `ba6722d`, A7 `045b4e6`/`4287df4`, B1 `39bf301`, B2 `2d62678`, B3 `29183a7`, B4 `64cbbfb`, B5 `7135b40`, C1 `e8633fb`, C2 `e5e9eda`, C3 `0860b3a`, C4 `36226c4`, C5 `dd29c5c` | 15 "Needs owner / visual check" items (§3) | Owner |
| `2026-11-23-phase-1-tasks.md` | B&C Phase 1 tasks | 11-23 | 22/22 (Task 1 mobile) | merge `7bf4717` / web `9e76bb7` | none | none |
| `2026-11-23-task-assignment-visibility.md` | Tasks | 11-23 | all | `tasks.all` in `shared/permissions.ts`, `Task.ownerRoleId`; web `12cc24b` | none | none |
| `2026-11-23-performance-findings.md` | SEO/GEO to tasks | 11-23 | 6/6 (Task 6 mobile sync) | merge `cf75a57` | none | none |
| `2026-11-23-chat-posts-awareness.md` | Chat | 11-23 | 4/4 | `listPosts` in `server/chat/tools.ts` | none | none |
| `2026-11-23-phase-2-data.md` | B&C Phase 2 data | 11-23 | 11/11 (H1 moved to the follow-up) | p2-wire merges 11-23; handover l.1549 | Live data | Meta Ads for B&C; Meta review for insights; Google verification |
| `2026-11-23-phase-2-premerge-fixes.md` | Phase 2 review | 11-23 | all | merged with Phase 2 | supporting note | none |
| `2026-11-23-phase-2-review-notes.md` | Phase 2 review | 11-23 | all | folded into the Phase 2 plan | supporting note | none |
| `2026-11-24-product-import.md` | Products | 11-24 | 9/9 | merges `e805615` (Part A), `50586da` (Part B) | none | none |
| `2026-11-26-phase-2-followup.md` | Money layer | 11-26 | 6/6 | merge `0c7e80d`; "As built" section | Tasks 4, 5 and 6 can't run live yet | B&C Meta System User; Meta review `instagram_business_manage_insights`; Shopify `read_all_orders` |
| `2026-11-26-chat-data-tools.md` | Chat, ads alerts | 11-26 | 8/8 | merge `870efd8` | none | none |
| `2026-11-26-seo-depth.md` | SEO | 11-26 | 8/8 | merge `4e434ca` | Owner Q7 (top queries in the digest) | none |
| `2026-11-27-social.md` | Social landing | 11-27 | 5/5 | merge `03252be` / web `2b787dd` | Owner Qs: the Threads row, Wave's role line | none |
| `2026-11-27-overview.md` | Overview | 11-27 | 3/3 | merge `a011477` | none | none |
| `2026-11-27-tasks.md` | Task calendar, documents | 11-27 | 4/4 | merge `d0ffdfe` | none | none |
| `2026-11-27-channel-composer.md` | Channel batch 2 | 11-27 | all | merge `d32e020` / web `ac81afd` | Skipped: Pinterest board in New post; Facebook with several images | none |
| `2026-11-27-channel-assistant.md` | Channel batch 3 | 11-27 | all | merge `d6c01c5` / web `d58941c` | none | none |
| `2026-11-30-youtube-publishing.md` | YouTube | 11-30 | 5/5 | merge `814acb8` / web `c96adbd`; `server/youtube/` | Owner to-do in Google Cloud | Google: enable the API, scopes, redirect, verification, API audit (6 uploads a day until then) |
| `2026-11-30-pinterest-boards-sandbox.md` | Pinterest | 11-30 | all | merge `8668a94` / web `158df1f` | A needs-reconnect account is missing from the payload (noted) | Pinterest Standard access |

The four content-workflow child plans are also **Done** within their own scope. They are counted under the parent row's partly-done effort, not as separate rows above.

| Plan (file) | Done/total | Evidence | Left |
|---|---|---|---|
| `2026-11-30-workflow-phase-3.md` | all | merge `6db9b2d` / web `92d7688` | Its "out of scope" items are in §2.1 |
| `2026-11-30-calendar-phase-6.md` | 11/11 | merges `caaf867`, web `265e2f5`, `46be4d1` | Calendar leftovers | S | **Done (12-04 pm)** | Preferred posting days and time (`BrandProfile.postingSlots`, migration `20261204180000`, merge server `1dd4202` / web `1539ba4`); campaign picker in the wizard; month fits the window at every size, filters folded in Month, No date button, legend under the grid (web `cb40d4b`). | none |
| `2026-11-30-workflow-notifications.md` | all | merges `2708d78` / web `f863777` | Browser push (optional); "started" and "finished" notices (§2.1) |
| `2026-11-30-old-buttons-pause.md` | all | merges `69a4853` / web `7d3346c` | none |

### Superseded (2 plans, Tier 2 of a third, and the 3 baseline docs)

| Plan (file) | Area | Date | Replaced by |
|---|---|---|---|
| `2026-10-28-brand-assets.md` | Brand assets | 10-28 | `2026-10-28-brand-assets-v2.md` ("revised after review") |
| `2026-11-24-phase-2-followup.md` | Money layer | 11-24 | `2026-11-26-phase-2-followup.md` (the refresh, built) |
| Tier 2 of `2026-11-24-phase-3-crm.md` (Tasks 10–16) | CRM inbox and customers | 11-24 | `2026-11-27-crm.md` Phases B and C ("extends Tier 2") |
| `IMPLEMENTATION_PLAN.md`, `FINDINGS_REGISTER.md`, `PRODUCT_REQUIREMENTS.md` | Baseline (Phase 0/0.5, 2026-10-16) | 10-16 | The superpowers plans. They are reference docs; their Status lines still read "pending sign-off" and "In progress, Screen 1.1–1.2". |

### Specs and briefs with no plan file of their own

| Doc | Status | Evidence |
|---|---|---|
| `specs/2026-10-21-foundation-design.md`, `-rbac-api-contract.md` | Done (baseline) | the codebase |
| `specs/2026-11-05-product-catalogue-design.md` | Done | handover l.1388 |
| `specs/2026-11-05-products-in-content-design.md` | Done | handover l.1390; `server/content/product-checks.ts` |
| `specs/2026-11-05-offers-campaigns-design.md` | Done | handover l.1413; `server/content/offer-checks.ts` |
| `specs/2026-11-12-reels-templates-actors-voices-design.md` | Done; never run live | handover l.1261 |
| `briefs/agent-drawer-brief.md` | Done | web `4cc90f9` |
| `briefs/workflow-card-brief.md` | Done | web `213a073` |
| `briefs/analytics-ui-brief.md` | Done | web `798e63d` |
| `briefs/content-workflow-brief.md` | Partly done | turned into the product-aware workflow plan (§2.1) |

**Counts:** 52 work items (49 plan files, plus the post editor and the reels spec, plus the baseline docs as one item):
- 44 done: 40 own rows, plus the 4 child plans counted inside the workflow effort;
- 3 partly done;
- 2 not started;
- 3 superseded: 2 whole plans, plus the 3 baseline docs as one item. Tier 2 of phase-3-crm is counted under partly done.

## 2. Detail: partly done and not started

### 2.1 Content calendar and agent workflow (`2026-11-27-product-aware-content-workflow.md`)

| Phase | Size | Status | Evidence | Depends on |
|---|---|---|---|---|
| 1 Orchestration parity | 4–6 h | Done | merge `3fa7995`, `ddbc11f` | none |
| 2 `ContentWorkflow` | 14–18 h | Done | merge `148f1d4`; `server/content/workflow.ts` | none |
| 3 Selectors, wizard, REVIEW_IDEAS | 14–18 h | Done | merge `6db9b2d` | 2 |
| 4 Channel variants | 10–12 h | **Done (checked 12-04)** | One post per idea, channel and account (`content-workflow-variants.db.test.ts`); Start shows "Up to N posts" with a second confirmation above 12. Left: several accounts on one channel (deliberately one per network; owner question). | 3 |
| 5 Product-aware Quality, 2-rewrite cap | 8–10 h | Done | merge `3438e85`; `server/content/rewrite-cap.ts`, `product-checks.ts` | none |
| 6 Entry points and filters | 8–10 h | Done | `caaf867`, web `265e2f5`, `46be4d1` | 3 |
| 7 Monitoring and retries | 10–12 h, migration | Done (12-04) | Try again and Past workflows (web `76276f0`); per-post timeline, `AgentEvent @@index([entityType, entityId])`, per-row agent and "Stage n of m": merge `8e0d08e` / web `119c00a` | 2 |
| 8 Analyst loop | 3–4 h | Done (12-04) | `learningBlock` (`server/content/knowledge.ts`) feeds the newest notes to the Scout and the Planner: `2c175fb`, in merge `8e0d08e` | none |
| Owner answer 6: disconnected channel | M | Done (12-04) | `CHANNEL_DISCONNECTED` notice and badge: merge `8e0d08e` / web `119c00a` | none |
| Calendar leftovers | S | **Partly done (12-04)** | Done: days in the brand's time zone (web `5fa0d8f`, brand time zones `4b28711` / web `1bff5c2`). Campaign context for the Scout added in merge `8e0d08e` (whether it fully follows the preset: unverified). Left: preferred days and times; a campaign picker in the wizard; 6-week months at 1440 px; filter row wraps | none |
| Dialog polish | S | **Done (12-04 pm)** | "Workflow started" notice (WORKFLOW `started` event, merge `1dd4202`); "finished" already existed as the `drafts` event; step-event tests exist. Optional browser push not built. | none |
| Reviewer LATER items | S | Not started | handover 11-30 item 9: `notifications/list.ts` comment; 4–8 queries per settle; a possible wrong "failed" notice; `WAITING_FOR` mirrored by hand | none |

### 2.2 CRM (`2026-11-27-crm.md`; supersedes Tier 2 of `2026-11-24-phase-3-crm.md`)

| Phase | Size | Status | Evidence | Depends on / blocked by |
|---|---|---|---|---|
| A (A1–A10) | 12.5 d | Done | merges `b042dd7`, web `a6f6be0`, `c48a464`; extras `08d781e` / `f37d59d` (12-03); `server/crm/*`, `crm/follow-ups/counts` | Owner: turn the `crm` flag on for B&C on EC2 |
| B: Instagram DMs and Messenger | 7.5 d | Not started | `ConversationChannel` has INSTAGRAM and MESSENGER, but there is no Meta webhook route (`app/api/v1/webhooks/` holds only `higgsfield`) | For B&C: their admins need roles on our Meta app. For other brands: App Review, Business Verification, Tech Provider. |
| C: customers from the store | 4 d | Not started | no `partner/customers` client | AskCart customer endpoint (fallback: a custom Shopify app with Level 2 protected data) |
| D: Gmail inbox | 4 d plus verification | Not started | no `GOOGLE_GMAIL` provider | Is B&C on Google Workspace? If not: restricted-scope verification and CASA |

### 2.3 Phase 3 CRM, Tier 3 (`2026-11-24-phase-3-crm.md`)

| Phase | Size | Status | Evidence | Blocked by |
|---|---|---|---|---|
| Foundation and Tier 1 (Tasks 1–9) | 15 d | Done | merge `79153c4` / web `e760260`; `server/digest`, `server/blog`, `server/quotes` | none |
| Tier 2 (Tasks 10–16) | 12.5 d | Superseded | by CRM Phases B and C | none |
| Tier 3: Google Ads (Tasks 17–19) | 5 d | Not started | no Google Ads client in the code; only `AdPlatform` GOOGLE for budgets (`20261126120000_ad_platform_google`) | Google Ads developer token |

### 2.4 Post editor (`docs/reviews/2026-12-03-post-editor-plan.md`) and the reels spec

The owner's order: integrity (B-S1, B-S3, B-S4, B-S6), then B-S5 and B-S7, then B-S8, then dates (B-F1–F3), then the shell, `PostView` and `CHANNEL_SPEC`, then the UI.

| PR | What | Size | Depends on | Status |
|---|---|---|---|---|
| PR-0 | Strict approved video for non-Studio Reels (= the 12-04 spec) | M | none | Done: merge `91fd610` / web `d7af803` (12-03) |
| PR-1 | Exactly the approved pictures; caps when saving | M | none | Done: merge `bf3b335` / web `b0ce544` (12-04). Pre-deploy checks (a) and (c) on Neon still to run |
| PR-2 | The approver sees every picture | S/M | PR-1 | Replaced by the review drawer (12-04) |
| PR-3 | Approval pinned to what was shown; cancel in one transaction | S/M | none | Done: approval pinning, merge `67fc3b1` / web `5545e10` (12-04) |
| PR-4 | Pinned Approve; hidden while editing | S | PR-3 | Done: with PR-3; typed note kept, web `d34c732` (12-04) |
| PR-5 | One source of truth for products | M | none | Done: merge `40c6cd1` (12-04). Re-run the products backfill after deploy |
| PR-6 | Complete date history; date on the approval | M | none | Done: merge `40c6cd1` (12-04) |
| PR-7 | One date field (web) | M | PR-6, PR-4 | Done: date editor fix web `2f1d735` (12-03), Schedule prefill web `e2c6fe3` (12-04) |
| PR-U | Unsaved-changes bar | M | none | Done: web `9ff447a` (12-03) |
| PR-8 | `CHANNEL_SPEC` | L | PR-1 | Done: merge `bf3b335` / web `b0ce544` (12-04). Owner: Instagram hashtag limit 5 or 30 |
| PR-9 | `PostView` and `PostEditorShell` | L | PR-2, 4, 5, 7, 8 | Replaced by the review drawer D1–D7, merge `4f2a8ba` / web `87d8c01` (12-04) |
| PR-10 | Manual LinkedIn and X | S/M | PR-8 | Done: merge `bf3b335` / web `b0ce544` (12-04) |
| PR-11 | Full-page editor | L | PR-9, PR-U | **Done (12-04 pm)**: `/calendar/<post>/edit` behind `posteditor`, web `0337ff5`, follow-ups `7c1eab9` |
| PR-12 | `MediaManager` | M | PR-11, PR-1 | **Done (12-04 pm)**: pictures in posting order on the full page; drawer Add pictures up to the channel's most and editable alt text |
| PR-13 | Product picker | M | PR-11, PR-5 | **Done (12-04 pm)**: catalogue picker on the full page, 44px on phones |

### 2.5 Work with no plan file found

- Notifications part 2 (handover 12-03 "Tomorrow" item 2). Part 1 is merged (`de67b3b`).
- Calendar drag-and-drop, which can reuse the `set-date` action. Not built: there are no drag handlers in the calendar components.
- Post-date follow-ups:
  - may New post take past dates?
  - the approval line should say when auto-publish is off;
  - PENDING_VERIFY reconciliation.
- `calendar.spec.ts:249`, "Month fills the page", fails at 1280×720 and on 6-week months.
- Earlier follow-ups:
  - a bare own domain without https is refused;
  - `POST_LINK` is quadratic;
  - Radix Popover for the bell;
  - compact month cards at 1280;
  - the bug 8 layout jump.
- Before customers: separate the dev, staging and prod databases and workers, and add an environment id on jobs.
- The blog editorial calendar (handover 11-27 "Next builds"). No plan exists.
- The date-bound test `tests/content-owner.test.ts`: make the fixture date relative.
- Unmerged server branch `design-doc-emptystate` (2 docs commits from 11-25).

## 3. Open owner decisions

| Decision | Source |
|---|---|
| Double credits: a single Planner run (5) plus Write the briefs (5), against Create with agents (5) | HANDOVER "What is still remaining" item 10 |
| A Pinterest post's planned board follows the board it is scheduled on | HANDOVER 11-27 batch 1 |
| CRM: keep accepted quotes through retention; erase and export only for Owner/Admin; Approvers can't start conversations or use AI drafts | HANDOVER CRM item 3; `2026-11-27-crm.md` "Late decisions" |
| B&C's privacy notice must name this tool, OpenAI and Neon (check Neon's region) | HANDOVER CRM item 3 |
| Block `crm.read`/`ads.read` for the Client reviewer role, as `tasks.all` is | HANDOVER "Phase 2 in progress" (l.1546) |
| Social landing: keep the Threads row? Wave's role line "Social & Content"? | `2026-11-27-social.md` open questions |
| SEO Q7: name the top search queries in the digest email? | `2026-11-26-seo-depth.md` |
| Client reviewer: move its restriction (a role-name rule today) into the permission matrix? Give it `content.approveDateChange` by default? | HANDOVER "End of day 2026-12-04" |
| Post dates: may New post take past dates? PENDING_VERIFY reconciliation wanted? | HANDOVER 12-03 "Tomorrow" item 5 |
| UI/UX: button shape (pill or 16 px); persona mapping for built agents; should agents read only confirmed docs; should roles without approve download reels; one word for business, brand and project; and 10 visual items | `2026-11-20-uiux-audit-fixes.md` "Needs owner" |
| Brief → Creator → Quality pause model for mobile and the monthly automation (they run straight through today "until the owner says otherwise") | `2026-11-27-product-aware-content-workflow.md` answer 2 |
| Approve migrations on EC2: 4 from 11-30 and 2 from 12-03 (with the duplicate-attempt check first) | HANDOVER "Deploy" sections |

## 4. Outside blockers

| Party | What | Holds up |
|---|---|---|
| Meta | Roles for B&C's admins on our app, and Live mode; App Review (`instagram_business_manage_insights`, `pages_read_user_content`, messaging); Business Verification; Tech Provider | CRM Phase B; story and post insights; Facebook per-post numbers; publishing for other brands |
| Meta (B&C) | A System User token with `ads_read`; Meta Ads not connected for B&C | Live ads, pacing, ROAS |
| Pinterest | Standard access (Trial blocks pin creation in production) | Pinterest publishing and reporting |
| Google / YouTube | Enable YouTube Data API v3, add the scopes and redirect, test users, verification, the API Services audit (quota is about 6 uploads a day) | YouTube publishing beyond testing |
| Google (Gmail) | Restricted-scope verification and CASA, unless B&C is on Google Workspace | CRM Phase D |
| Google Ads | Developer token | Phase 3 Tier 3 |
| AskCart | Customer records API; deploy of `3e05bfc` (order lines); per-brand public app | CRM Phase C; order-line backfill (`reset:shopify-orders`) |
| Shopify | `read_all_orders` for the Shop Assistant app; a live Admin and MCP check with a public https `UCP_PROFILE_URL` | Order history past 60 days |
| Higgsfield | Credits | Live reels, photoshoot fashion tiers, story Generate |
| Owner infrastructure | EC2 push and deploy; pause the EC2 worker while local tests share Neon; separate the environments; rotating `AUTH_SECRET` to be considered; BIOS update and CPU warranty for PC crashes | All of the above going live |

## 5. Suggested order of work

1. ~~Strict approved video for non-Studio Reels~~ (done 12-03). Before deploying today's work: the Neon checks in HANDOVER "End of day 2026-12-04".
2. **Notifications part 2.** Tomorrow's item 2; no plan file.
3. **Post editor:** all 15 built (12-04 pm). Turn on the `posteditor` flag once the owner has looked at the full page.
4. **Calendar drag-and-drop** on the `set-date` action. Tomorrow's item 4.
5. **Post-date follow-ups.** Tomorrow's item 5.
6. Fix `calendar.spec.ts:249` and the date-bound test (tomorrow's items 8 and 9).
7. Workflow: Phase 4 variants and preview count, then the calendar leftovers (answer 6, Phase 7 and Phase 8 done 12-04).
8. CRM: turn the flag on for B&C (deploy). Then Phase B as soon as B&C's admins have Meta app roles. Phases C and D, and Google Ads, wait on their blockers.
9. Before customers: separate the environments.

## 6. Keeping this file current

When a branch merges, update its row in the same session as the handover entry:
- the status;
- the done/total phases;
- the merge commit;
- what's left.

When a new plan is written, add a row under "Not started". When a plan is replaced, move it to "Superseded" and name what replaced it. When an owner decision or an outside blocker is settled, move it out of §3 or §4.

Re-check the counts line with `grep -c` on the tables. Don't rely on the plans' checkboxes; nobody ticks them.
