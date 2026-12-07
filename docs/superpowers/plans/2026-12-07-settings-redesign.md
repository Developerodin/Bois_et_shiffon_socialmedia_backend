# Settings redesign (seven tabs, one system): plan

Date: 2026-12-07. Branch `settings-redesign` in both worktrees (`backups/sma-settings/server`, `backups/sma-settings/web`),
rebased onto server main `40d9132` and web main `a0c7943` (web: fast-forward, no commits yet).
Scope: web Settings (seven tabs), the shared pill-tab strip (Settings, Performance, CRM), and the additive server work the
owner's answers need (resend, invitation pages, role holders, self-demotion and peer rules, signed-in acceptance, last
active, stale role edits, people counts). Mobile is out of scope: no mobile change, and every server change keeps the
current request/response shapes working for any client that doesn't opt into the new ones.
Status: PLAN ONLY, revision 2. Nothing is built. Revision 2 applies the owner's answers (§6) and folds the four-lens
review (`backups/sma-settings/review-and-answers.md`; every finding is traced in §9). A builder needs no product
decision except the items in §7, each of which blocks only the task that names it.

Contents: §1 what exists (measured), §2 architecture (incl. migrations and EC2 compatibility), §3 Phase 1a and 1b in
build detail, §4 Phases 2–6 in build detail, §5 risks and failure modes, §6 owner answers, §7 questions still open,
§8 BEFORE screenshots, §9 review ledger (answers and findings → where they landed, or why rejected).

---

## 1. What exists today

### 1.1 Measured (BEFORE run, throwaway stack)

Setup: web `next dev` on 3920 and server on 3921 from these worktrees; fresh DB `sma_settings_1207` on
`sma-testdb:55432`, migrated, `prisma/seed.ts`, then a fixture (6 members incl. one DISABLED and a second Owner, a custom
PROJECT role "Content lead" with real keys, two `BrandMember` grants, invitations in all four states incl. two project
invitations, three connections: Instagram ACTIVE, Facebook Page ERROR, Pinterest ACTIVE, no credentials). Mock AI
(`OPENAI_API_KEY=` empty, `server/ai/provider.ts:74-75` picks `mock`), egress guard, `devIndicators: false` for the run only.
Headless Chromium, Europe/Paris, signed in as the seed owner. Type caveat: `next/font/google` could not
download Inter through the egress guard (no `.woff2` in `web/.next`), so the pages used the stack's fallback ("Inter"
if installed on this PC, else "Inter Fallback"/system-ui). Metrics are close, but text widths in the shots are not
proof of production wrapping; the AFTER run has the same caveat, so BEFORE/AFTER compare like with like. The DB was
dropped and the env files, session state and logs deleted afterwards. (That run was on the pre-rebase mains; Task 1a.0
retakes BEFORE on today's mains, which changed `connections-tab.tsx` for Google Ads.)

Width of the board (`#content > div`, `SettingsBoard`'s root) at each size:

| Viewport | Board | Docked assistant | Sideways overflow |
|---|---|---|---|
| 1722×900 | **1058** | 384 | none |
| 1440×900 | **840** | 320 | none |
| 1280×800 | 680 (from the 2026-12-07 time-layout run) | 320 | none |
| 1024×768 | **976** | drawer, closed | none |
| 768×1024 | 720 (time-layout run) | drawer | none |
| 390×844 | **358** | sheet, closed | none |

Consequences that drive the width rules (§2.3):
- The board's `max-w-7xl` (1280) never binds at any test size (owner: keep it, A2).
- **1280 is narrower than 1024** (680 vs 976 px): the sidebar and assistant dock at `xl`. Layout keyed to the viewport
  (`md:`, `sm:`) is wrong for this page; layout follows the tab's own width (named container queries).

### 1.2 What the BEFORE shots show (the problems the redesign answers)

- **Roles**: every role prints every permission key as a mono chip (`roles-tab.tsx:122-132`): Owner and Admin are
  4–5 rows of chips each. The editor is a `max-w-2xl` dialog of checkboxes grouped by the raw category string
  (`role-dialog.tsx:72-77`), no search, no "who is affected", last write wins.
- **Members**: the primary owner sorts last (`workspace-admin.ts:146`, `orderBy createdAt`); the actions column is
  `w-14` (`members-tab.tsx:160`), so the crown and the bin stack and every row is two buttons tall (1440). Table vs cards
  switch on the viewport (`md:`, `members-tab.tsx:152,183`).
- **Invitations**: the Invite button wraps under the long description (1024). Accepted, revoked and expired rows still
  say "expires 12 Dec 2026" (`invitations-tab.tsx:98-99`). No filter, search, resend or copy link after the first dialog.
- **Project access**: workspace owners/admins, project members and pending invites are one undifferentiated list.
- **Connections**: "Not set up" providers and connected accounts are interleaved; on a phone each provider is a tall
  stack. Providers are in server order, no categories.
- **Languages**: its own `<section>` with a `font-semibold` heading (`languages-tab.tsx:46-50`), not `PageSection`; no
  Cancel, no unsaved guard, no `SaveRow`; forbidden shows a red `LoadError` with "Try again" (`languages-tab.tsx:23`).
- **Phone (390)**: the tab strip scrolls sideways with no cue; "Invitations" is cut at "Invita". Performance
  (`performance-tabs.tsx:136`) and CRM (`crm-tabs.tsx:61`) have the same strip with the same problem.
- The "empty and error states are boxes of their own" block (`inCard`) is repeated in five Settings tabs
  (`members-tab.tsx:139`, `invitations-tab.tsx:65`, `roles-tab.tsx:46`, `project-access-tab.tsx:66`,
  `connections-tab.tsx:130`) plus `ai-models-tab.tsx:36` (the `/admin/models` page, not a Settings tab) and
  `products/products-board.tsx:254`. This work moves the five Settings copies to `LoadedSection`; `ai-models-tab` and
  `products-board` **stay as they are** (other pages, other owners of the layout; they can adopt `LoadedSection` later).

### 1.3 Reusable inventory (web)

| Piece | File | Use in the redesign |
|---|---|---|
| `PageSection` | `components/ui/page-section.tsx` | The card for every section. Unchanged. |
| `PageHeader` | `components/ui/page-header.tsx` | Page h1 (sr-only by owner decision 2026-11-27). Unchanged. |
| `EmptyState` | `components/ui/empty-state.tsx` | Empty and forbidden states (outside the card). Unchanged. |
| `StatusBadge` + `lib/status.ts` | `components/ui/status-badge.tsx` | Member, invitation and connection status. `REPLACED` needs no change: `lib/status.ts` makes any unlisted status muted, as `REVOKED` is today. |
| `FilterSelect` | `components/ui/filter-select.tsx` | Members role/status filters (Phase 2). |
| `SegmentedRadios` | `components/ui/segmented-radios.tsx` | Invitation status pills (A12) with counts (it already takes `count`); Phase 2 adds an optional `scrollable` prop for six pills at 358 px. |
| `Sheet` | `components/ui/sheet.tsx` | Role edit drawer (Phase 3). |
| `Table` | `components/admin/table.tsx` | Moved to `components/ui/responsive-table.tsx` in Phase 2 (no shim, §2.2). |
| `Avatar` | `components/ui/avatar.tsx` | Initials in Members / Project access (Phase 2). |
| `Pagination` | `components/ui/pagination.tsx` | Invitations pages of 50 (Phase 2). |
| `AnalyticsDataNotice` | `components/social/analytics/analytics-states.tsx:15` | Becomes a wrapper over the new `components/ui/notice.tsx` with byte-identical output (Phase 1b). |
| `ConfirmDialog`, `useLoad`, `ListSkeleton`, `LoadError`, `SaveRow`, `useSingleSave`, `selectClass`, `formatDate` | `components/settings/shared.tsx` | **Imported by 67 files outside `components/settings/`** (incl. `ui/pagination.tsx`, `shell/unsaved-bar.tsx`). Every export keeps its signature; changes are new optional props/params and new exports only. |
| `useUnsavedGuard`, `okToDiscard` | `components/context/unsaved.ts` | Every editor that can hold unsaved work. |
| `UnsavedHost` bar | `components/shell/unsaved-bar.tsx` | Not changed (A11: later shell pass). |
| `rememberFocus` | `components/settings/return-focus.ts` | Dialog/drawer focus return; relies on `settings-panel-<tab>` ids. |
| `LanguageSelects` | `components/languages/languages.tsx` | Shared with the first-run `LanguageDialog`; **not touched** (A27). |
| `ZoneCombobox`, `ZonePreview`, `PostingSlotsSection` | `components/settings/*` | Time & scheduling; only aligned. |
| `ApiError` (`status`, `code`, `data`) | `components/settings/api.ts:7-18` | Already carries a problem's `code` and body: the web branches on `code` (A20, signed-in acceptance). |

Not present (built once, in the phase that first needs it): a shared search field (`SearchField`, Phase 2); a tab-level
frame (`SettingsTab`, Phase 1a); a label/hint/error wrapper (`Field`, Phase 3, the first phase with per-field hints and
errors). There are already two error components (`settings/shared` `LoadError`, `ui/load-failed` `LoadFailed`): no third.

### 1.4 Server: what each tab gets today (read on `40d9132`)

- **Permissions**: `shared/permissions.ts` (`[key, group, description]`, 32 keys); scope from
  `server/auth/permissions.catalog.ts`; `GET /api/v1/permissions` → `{permissions:[{key,category,description,scope}]}`.
- **Errors**: `AccountFlowError(message, status)` (`accounts.ts:15-23`) has no code or body; `accountErrorResponse`
  (`workspace-route.ts:34-44`) writes `{type,title,status,detail}`. `ApiProblem` (`shared/contract/errors.ts:2-11`)
  already allows `code` and extra fields. `workspaceHandler` takes **one** permission key (`workspace-route.ts:14-16`).
- **Roles**: `listRoles` (`workspace-admin.ts:29-45`) → `{id,slug,name,description,isSystem,scope,permissions,memberCount}`,
  `memberCount = _count.members + _count.brandMembers` (grants, not people). `updateRole` (`:88-121`): Owner/Admin 409,
  other built-ins only with `workspace.manage`, `assertCanGrant`, `assertCanShapeRole` (can't edit a role you hold,
  workspace or any project grant), `assertFitsScope`, client-reviewer rule, then `prisma.role.update` by id only (no
  workspaceId in the write, no concurrency check). `deleteRole` (`:123-139`) refuses when any invitation of **any
  status** uses the role (`_count.invitations`; `Invitation.roleId` is `onDelete: Restrict`).
  `ensureSystemRoles` (which bumps `Role.updatedAt`) runs only from `prisma/seed.ts:108`, never per request.
- **Members**: `listMembers` (`:141-164`) includes the whole `user` row (incl. `passwordHash`) and orders by join date;
  PATCH member re-lists everyone to return one row (`members/[memberId]/route.ts:10-11`); `ownerCount` (`:166-169`)
  re-lists everyone. `changeMemberRole` (`:178-202`) has no self check. No last-active data anywhere.
- **Invitations**: `listInvitations` (`:242-265`) → newest first, **`take: 200`**, status derived
  `accepted → revoked → expired → pending` (`:257`), inviter by `.find` per row. `inviteEmailStatuses`
  (`accounts.ts:137-151`) scans outbox rows with `.find` per invitation; `EmailOutbox` has only
  `@@index([status, createdAt])`. **No resend**; `createInvitation` (`accounts.ts:62-129`) revokes every open row for the
  same email + project (`:95-98`, no `expiresAt` filter, so expired-but-open rows too) and creates a new one.
  Copy link exists only at creation (only `tokenHash` is stored; that stays).
- **Accepting**: `acceptInvitation` (`accounts.ts:191-238`): for an **existing ACTIVE account** no password, no code and
  no session are needed (`needsPassword` false, `:195-207`): anyone holding the link adds that account to the workspace.
  The other join path, `provisionGoogleUser` (`google-signup.ts:12-38`), only runs for a new Google account with a
  Google-verified email.
- **Project access**: `GET .../brands/:b/members` → `{viaWorkspace, people, invitations(pending), roles}`; names/emails
  masked without `project.members.manage` (`brands/[brandId]/members/route.ts:28-34`). `listProjectPeople`
  (`project-members.ts:14-33`) loads every workspace member with its whole user row; also used by `brandOwners`
  (`publishing.ts:413`). `changeProjectRole` / `removeFromProject` (`project-members.ts:72-87`) check only
  `assertCanGive` on the new role: a project admin can demote or remove anyone, equal or stronger included.
- **Connections**: `toConnectionDto` (`connections.ts:124-135`) → `{id,provider,displayName,status,lastError,
  tokenExpiresAt,connectedAt,via?}`; `MANAGE_ONLY` (`connections/route.ts:12`) hides Meta Ads, Google Ads and Shopify
  rows from non-managers. `updatedAt` moves on every write to the row: status changes **and token refreshes**
  (`connections.ts:65-68`; Google tokens refresh about hourly). The only sync record is Shopify's catalogue
  (`BrandProfile.catalogSync`, type `CatalogSync` in `shared/products.ts:48-51`: `at` is the last run, failed or not;
  `error` is null on success).
- **Sessions**: `auth.ts` `jwt` callback (`:65-92`) reads `User{status,deletedAt,sessionVersion}` on every web request;
  `mobileUserId` (`request-user.ts:17-23`) does the same for mobile tokens. Nothing reads `User.updatedAt`.
- **Languages**: `fr` and `en` only. **Time**: zone and posting slots (merged 2026-12-07).

---

## 2. Architecture

### 2.1 Principles

1. Keep the visual identity exactly: `PageSection` cards (`rounded-2xl border bg-card shadow-sm`, `px-5`), ink primary
   buttons, `bg-accent` + `--control` outline for chosen items, Inter, `text-xs` floor. No new token, no purple (A1), no
   theme, no shell change; board `max-w-7xl` (A2).
2. One frame, seven tabs: the tab chooses its content; the frame owns the strip, the panel, the tab container and the
   load/empty/error states.
3. Layout follows the **tab's width** (one named container, `@container/settings`), never the viewport.
4. Reuse before building; extend the existing component when it nearly fits; no second copy.
5. Server stays the authority: the UI hides what a role can't do and explains it; every route keeps its own check.
6. Every schema change is additive and safe for EC2's older code on the shared Neon database (§2.5).

### 2.2 Shared pieces (names, homes, phase)

| Piece | Home | Phase | What it is |
|---|---|---|---|
| `PillTabs` | `components/ui/pill-tabs.tsx` (new) | 1a | The one pill-tab strip (A4) for Settings, Performance and CRM: `role="tablist"`, ids `${idPrefix}-tab-<key>` / `${idPrefix}-panel-<key>`, roving `tabIndex`, Arrow/Home/End. An arrow key calls `onPick(key)` and focuses that tab **once `current` equals it** (Settings' deferred focus for the unsaved guard; for CRM/Performance, whose pick is immediate, the effect fires on the next render, same result). Scrolls the chosen tab into view by setting the strip's `scrollLeft` directly in a `useLayoutEffect` keyed on `current` (never `scrollIntoView`, which also scrolls the page). Edge fade: two 1 px sentinel spans at the strip's ends observed by one `IntersectionObserver` (root = the strip); each callback sets `fadeStart`/`fadeEnd` only when the boolean changes; the fade is a `mask-image` gradient on the overflowing side. No new dependency. |
| `SettingsTab` | `components/settings/settings-frame.tsx` (new; holds only this) | 1a | A tab's root: `@container/settings flex min-w-0 flex-col gap-5`, optional `intro` (`max-w-prose text-sm text-muted-foreground`). Each tab renders its own `SettingsTab`, so `/connections` (which renders `ConnectionsTab`) needs no change and nothing nests twice. |
| `LoadedSection` | `components/settings/shared.tsx` (new export, next to `useLoad`/`LoadError`) | 1a | Replaces the `inCard` blocks: `PageSection` props + `state: Load<T>` + `onRetry` + `loadingLabel` + `intro?` + `empty?` + `forbidden` + `children(data)`. Loading → card with `intro` then `ListSkeleton` inside; ready non-empty → card with `intro` then `children(data)` (`pb-0` list inset); empty/forbidden/error → card holding only the header and `intro`, and the `EmptyState`/`LoadError` **below** it (DESIGN_SYSTEM §4 "never a card in a card"). The `intro` slot is what keeps the Invitations description visible in every state (A5). The section id and `<id>-h` exist in every branch. |
| `useLoad` cache option | `components/settings/shared.tsx` (additive optional 2nd param) | 1a | `useLoad(fetcher, { cacheKey? })` reads an optional `LoadCacheContext`. With a provider and a hit: the state starts `ready` with the cached data and the fetch runs as a quiet refresh (`poll` semantics: a failure keeps the data; a 403 still replaces it with `forbidden`). Every `ready` result writes the cache. No provider (the 67 other importers) → today's behaviour exactly. (A10) |
| `ConfirmDialog` `confirmVariant` | `components/settings/shared.tsx` (additive prop) | 1a (prop), 1b (first use) | `confirmVariant?: "destructive" \| "default"`, default `"destructive"` (today's look). The name matches `Button`'s `variant`. |
| `Notice` | `components/ui/notice.tsx` (new) | 1b | One bordered notice for the app: `tone: "info" \| "warning" \| "ok" \| "error"`, optional `title`, `onDismiss`, `action`. Role by tone: `note` (info/warning), `status` (ok), `alert` (error); icon + text, never colour alone. `AnalyticsDataNotice` becomes `<Notice tone=… title=…>` with byte-identical markup (inline-string test recorded before the change). |
| `ResponsiveTable` | `git mv components/admin/table.tsx components/ui/responsive-table.tsx` | 2 | No shim: the four importers change their import (`admin/ui.tsx:3`, `performance/sales-tab.tsx:5`, `performance/search-tab.tsx:5`, `performance/url-history.tsx:5`); `admin/table.tsx` is gone. Additive props, see Task 2W.1. |
| `SearchField` | `components/ui/search-field.tsx` (new) | 2 | `type="search"` `Input` with the leading `Search` icon, `aria-label`, `maxLength`, clear on Esc. The six ad hoc copies elsewhere stay (not in this work). |
| `PermissionGroups` | `components/settings/permission-groups.tsx` | 3 | Grouped, searchable permission view; read and edit modes share it. |
| `RoleDrawer` | `components/settings/role-drawer.tsx` (replaces `role-dialog.tsx`) | 3 | `Sheet` side right, `sm:max-w-xl`, full screen below `sm`. |
| `Field` | `components/ui/field.tsx` (new) | 3 | `Field({ label, hint?, error?, children: (ids: { id, describedBy }) => ReactNode })`: a render prop hands the control its `id` and `aria-describedby`, so it works with `Input`, `select` and custom controls alike. Built in Phase 3 because the role drawer is the first form with per-field hints (A19) and errors. |

### 2.3 Width and breakpoint rules

- **Board cap: `max-w-7xl`** (A2). Tables and lists take the full tab width; form blocks cap at `max-w-xl`; inline forms
  cap at `max-w-3xl`; prose `max-w-prose`.
- **Container**: `@container/settings` on each tab root (`SettingsTab`). Every container class in Settings is a **named
  literal** (`@3xl/settings:block`), so nothing reads an inner unnamed container by accident. Steps used:
  - `@md/settings` (448): two-up fields and chips; one column below (390 phone = 358 px tab).
  - `@xl/settings` (576): a Connections account row lays out side by side (name/status left, actions right).
  - `@2xl/settings` (672): tables of ≤ 3 columns; inline forms (email + role + button) in one row.
  - `@3xl/settings` (768): tables of 4–5 columns (Members, Invitations). Tab widths: 1722 → 1058, 1440 → 840,
    1024 → 976 show tables; 1280 → 680, 768 → 720, 390 → 358 show cards (A3).
  - `@4xl/settings` (896): side-by-side panes (Roles list + summary, Phase 3).
- **Why named literals** (finding C1): `components/admin/table.tsx:19` wraps itself in an unnamed `@container`, so its
  `@3xl` reads the table's own wrapper, which inside a `PageSection` is the tab width minus 42 px (`px-5` both sides +
  border): the table would appear only from a 810 px tab, not 768. The settings tables therefore emit `@3xl/settings:`
  classes (Members' own table in 1b; `ResponsiveTable`'s `container="settings"` option in Phase 2). The e2e probes a tab
  width of 790 (viewport 838×900, no docked assistant, board = viewport − 48) and expects a table: the unnamed-container
  version would show cards there.
- **Time & scheduling** keeps `@container/time` and its `xl:` gate (owner 2026-12-07). Today `@container/time` sits on the
  tab's root `div` (`time-zone-tab.tsx:49`). In 1a that `div` becomes the child of `SettingsTab` (which carries
  `@container/settings`) and keeps `@container/time`; the intro `<p>` moves up into `SettingsTab intro`. Both containers
  are the tab's width, so `xl:@4xl/time:grid-cols-2` (`:55`) matches exactly as before. Two names on one element would not
  combine (one wins), which is why they stay on two elements.
- **Tab strip**: `PillTabs` everywhere it appears (A4).

### 2.4 Cross-cutting behaviour

- **Save/Cancel/Saved**: editable sections use `useSingleSave` + `SaveRow` + `useUnsavedGuard(label, save, discard)`.
  Immediate actions (role select in a row, remove, revoke, resend) act at once with a toast (Undo where it exists).
- **Tab switching (A10)**: the board provides `LoadCacheContext` (a `useRef(new Map())`); the loads below pass
  `cacheKey = \`<name>:${workspaceId}:${brandId ?? "-"}\``. Switching back shows the last data at once and refreshes
  quietly; no skeleton flash. Which load, per tab:
  - Members `members`, Invitations `invitations` (Phase 2: `invitations:<page>:<status>:<q>`), Project access
    `project`, Connections `connections`, Languages `languages`: the tab's one `useLoad`.
  - Roles: its list is the **board's** `roles` load (`settings-board.tsx:52-56`), which already survives tab switches
    (the board never unmounts); only the permission catalogue (`roles-tab.tsx:30-34`) gets `roles-catalog`.
  - Time: the zone comes from `useBrandZone` → `useJob` (`components/shell/brand-zone.ts:56-58`), whose shared response
    store already answers a remount at once (`components/workspace/use-job.ts:132-136`); the posting slots' `useLoad`
    (`posting-slots.tsx:36-37`) gets `timezone-slots`. Invalidation: a tab's own writes reload its load (which rewrites the cache); a brand or
  workspace switch changes the key (no other brand's data ever shows); the cache dies with the board (sign-out, leaving
  Settings). Cross-tab staleness (a role change in Members while Roles is cached) is fixed by the quiet refresh on show.
  Failure mode: a quiet refresh that fails keeps the old data with no error shown; the next show or the `online` event
  retries (today's `poll` rule).
- **Read-only (A7)**: values as plain text plus one "Ask an owner or admin to change these." line, instead of disabled
  controls. Done **per tab in Phases 2–5**, not in Phase 1. Phase 1 changes no read-only rendering.
- **Disabled controls that remain** (e.g. your own row's role, A18) show a visible muted `text-xs` reason linked by
  `aria-describedby`, never `title` alone.
- **Confirm titles name the person or thing (A8)**, per tab in Phases 2–5: "Remove Marc Leroy from this project?",
  "Revoke the invitation to marc@example.com?". Description states the effect; confirm label is the verb; destructive
  variant for loss of access or data; hand-over uses `confirmVariant="default"` (A5).
- **Notices**: a status line is never cleared before its request; it is replaced when the result arrives (no layout
  shift, finding P7). The `aria-live` wrapper is always mounted; the bordered `Notice` renders inside it only when there
  is text.
- **Skeletons**: `ListSkeleton` gets an additive optional `rowClass` (default `h-16`, today's); each tab passes the
  height of its real rows, measured in the Phase 1 browser check (finding P8).
- **Errors with codes**: the server sends a stable `code` on every new refusal (§2.6); the web branches on `code`, never
  on the status alone.

### 2.5 Migrations and EC2 compatibility

EC2 runs older server code against the **same Neon database** (`feedback-local-test-db`, `project-2026-12-04-work`).
Each migration below is additive, nullable or index-only, and safe while the old code runs. Each is applied
**before** the new server starts, never with or after it: the new code selects the new columns, and MG2's column is
read by the session check on every request (Task 2S.9), so a new server on a database without it would fail that read
and mark **every** session unverified (every page "didn't load") until the migration ran. Old Prisma clients select only the columns in their own schema, so an unknown nullable column is invisible
to them, and their inserts leave it `NULL`.

| # | Phase | Migration | SQL shape | What EC2's old code does with it |
|---|---|---|---|---|
| MG1 | 2 | `Invitation.replacedById` | `ALTER TABLE "Invitation" ADD COLUMN "replacedById" TEXT;` nullable, no FK, no default (a metadata-only change in Postgres; no rewrite, no long lock). No index (read only through rows already selected by `workspaceId`). | Never reads or writes it. A replaced row also has `revokedAt` set (the resend claim sets both), so old `listInvitations` derives **REVOKED** and old `findOpenInvitation` refuses the old link. Rows old code creates have `NULL` → never "Replaced". Old code's own re-invite (`accounts.ts:95-98`) sets only `revokedAt` → those rows read **Revoked** in the new code too. |
| MG2 | 2 | `User.lastActiveAt` | `ALTER TABLE "User" ADD COLUMN "lastActiveAt" TIMESTAMP(3);` nullable, no default, no index. Hand-reviewed so `migrate dev` doesn't touch the hand-written `User_email_lower_idx`. | Ignores it; its inserts leave `NULL`. Requests served by EC2 don't record activity until EC2 runs the new code: until then, "Last active" reflects only requests served by the new code (named in the UI rule, Task 2S.9). |
| MG3 | 2 | `EmailOutbox(to, createdAt)` index | Its own migration file, one statement: `CREATE INDEX CONCURRENTLY IF NOT EXISTS "EmailOutbox_to_createdAt_idx" ON "EmailOutbox"("to", "createdAt");` with the recovery comment of `20261204150000_agent_event_entity_index` (drop the INVALID index, `migrate resolve --rolled-back`, deploy again). | Unaffected (reads and writes continue during the concurrent build). Schema gets `@@index([to, createdAt])`. |

No other phase changes the schema. Not done, because it would break old code: making `Invitation.roleId` nullable
(old `listInvitations` reads `r.role.id`, `workspace-admin.ts:255`, and would 500 on a null role).

### 2.6 API compatibility (old clients, new server; and the reverse)

- **New problem codes**: `AccountFlowError` gains an optional third argument `{ code?: string; body?: Record<string,
  unknown> }`; `accountErrorResponse` adds `code` and spreads `body` into the problem JSON. Existing throws are unchanged
  (no code), so every current response is byte-identical. Codes introduced: `invitation.notResendable`,
  `invitation.signInRequired`, `invitation.wrongAccount`, `member.selfRole`, `project.selfRole`, `project.peerRole`,
  `role.stale`.
- **Invitations list**: a `GET .../invitations` **without** `page` keeps today's shape exactly (array of up to 200,
  statuses `PENDING|ACCEPTED|REVOKED|EXPIRED`, Replaced reported as `REVOKED`), so the old web's
  `STATUS[inv.status].label` (`invitations-tab.tsx:103`) can't meet an unknown status. Only a request with `page` gets the
  paged shape with `REPLACED`.
- **Roles**: new fields only (`updatedAt`, `peopleCount`, `heldByMe`); `memberCount` stays. `expectedUpdatedAt` is
  optional; without it PATCH behaves as today. The web offers the stale flow only when the role it opened carried
  `updatedAt` (an old server never sends it, and would ignore `expectedUpdatedAt`).
- **Members**: new field `lastActiveAt` (nullable). PATCH returns the same `{ member }` shape.
- **Deploy order**: the new server serves the old web unchanged (above). The new web's Phase 2+ screens need the
  matching server phase: deploy server first or both together, never the web alone.
- **Behaviour changes old clients will see** (all security fixes the owner asked for): accepting an invitation into an
  existing active account needs that account's session (mobile never calls accept: `apps/mobile/src` has no
  `invitations/accept`); a person can't change their own role; a project admin can't change or remove an equal or
  stronger project role. Each refusal carries a readable `detail`, which old web screens already show.

---

## 3. Phase 1: the shared frame, in two merges

Goal: every tab on the frame, the pill strip shared app-wide, **no behaviour change** beyond the visible changes the
owner accepted (A5) and tab caching (A10). Same requests, permissions, actions and copy otherwise. 1a and 1b are each
built on their own branch from main, reviewed, browser-checked and merged on their own (A6).

### Phase 1a: frame + Roles, Invitations, Languages, Time

Branch: `settings-1a` in both repos from main. No server code changes: the server repo gets only the guarded fixture
script (1a.1) and the DESIGN_SYSTEM/HANDOVER edits.

**Task 1a.0 BEFORE shots on today's main.** Re-run the BEFORE recipe (§1.1, but on the 3900/3901 stack below) at
1722×900, 1440×900, 1280×800, 1024×768, 768×1024 and 390×844 for the seven tabs, plus `/performance` and `/crm` at 390.
Files: `backups/sma-settings/screens/before-<tab>-<w>x<h>.png` (overwrite the old 28; 44 files). Done when all exist.

**Task 1a.1 Port guard and fixture (shared e2e support).**
- New `web/e2e/support/port-guard.ts`: `onPort(url, port)` + `requireThrowawayPort(port)` (the two `test.skip` lines).
  `time-layout.spec.ts:17-27` and `time-scheduling.spec.ts:19-28` import it (their behaviour unchanged).
- New `server/scripts/settings-fixture.ts` (committed, guarded): refuses to run unless `DATABASE_URL` points at
  `localhost:55432` **and** the database name matches `/^(sma_)?settings_[a-z0-9_]+$/` with no query but `schema` (built 2026-12-07; the 1a run used `settings_1a_<mmdd>`); creates the §1.1 fixture plus a
  "Read only" custom WORKSPACE role (`members.read`, `roles.read`, `brand.read`, `inbox.read`) and a user holding it,
  whose email and password come from `E2E_READONLY_EMAIL` / `E2E_READONLY_PASSWORD` (never in the file). Phase 2 adds a
  `--members=500` option (finding P5). `backups/sma-settings/scripts/*` are never copied into a repo.
- `web/e2e/global-setup.ts`: `ROLES` gains `"readonly"`; a new `DEFAULT_ROLES = ["owner","viewer","admin"]` is what an
  empty `E2E_ROLES` means (`:23-24`), so existing runs don't start needing read-only credentials. Session file
  `e2e/.auth/readonly.json` (git-ignored, `.gitignore:46`).
- Before each commit: `git diff --cached | grep -F "$E2E_READONLY_PASSWORD"` must print nothing.
- Tests: none new (exercised by the specs below).

**Task 1a.2 `PillTabs` and the three moves.**
- Files: new `components/ui/pill-tabs.tsx`; `settings/settings-board.tsx:95-163` (strip + `onTabKey` + `focusNext` go;
  the URL/`okToDiscard` effect stays, `onPick = setActive`); `performance/performance-tabs.tsx:81-161`;
  `crm/crm-tabs.tsx:42-86`. Exports used by tests (`crmTabs`, `defaultCrmTab`, `pollEvery`, `CRM_TAB_LABEL`) stay.
- Ids unchanged: `settings-tab-<key>`/`settings-panel-<key>`, `performance-…`, and CRM's current ids (read them from
  `crm-tabs.tsx:70-90` and keep them).
- Tests: new `tests/pill-tabs.test.ts` (static render: ids, `aria-selected`, exactly one `tabIndex=0`, sentinels present,
  no `scrollIntoView` in the source). Existing `crm-customers`, `crm-follow-ups`, `crm-pipeline`, `sync-status` green.

**Task 1a.3 Frame pieces.**
- `settings-frame.tsx`: `SettingsTab({ intro?, className?, children })`.
- `shared.tsx` (additive): `LoadedSection`, `LoadCacheContext` + `useLoad(fetcher, { cacheKey })`, `ListSkeleton`
  `rowClass?`, `ConfirmDialog` `confirmVariant?`.
- `settings-board.tsx`: wraps the panel in `LoadCacheContext.Provider`; root loading/forbidden/error unchanged.
- Tests: new `tests/settings-frame.test.ts` (house pattern: `renderToStaticMarkup`, as `unsaved-bar.test.ts`): every
  `Load` kind renders the right structure; empty/error/forbidden are **not** inside the `section`; `intro` renders in all
  five branches; `<id>-h` in every branch. New `tests/use-load-cache.test.ts` (a hit starts `ready`; a failed quiet
  refresh keeps data; a 403 replaces it; no provider = no cache). New `tests/confirm-dialog-variant.test.ts` (default
  renders the destructive button classes; `"default"` the ink ones).

**Task 1a.4 Migrate four tabs (one commit each).**

| Tab | File | Change |
|---|---|---|
| Roles | `roles-tab.tsx` | `SettingsTab` + `LoadedSection` over the board's `roles` load (no cache key needed, §2.4; the catalogue load gets `roles-catalog`). Chips stay until Phase 3. |
| Invitations | `invitations-tab.tsx` | `SettingsTab` + `LoadedSection`; Invite button in `actions` (title line); the description moves to `intro` so it shows in every state incl. empty/error/forbidden (A5). Rows keep their current layout but switch at `@2xl/settings:` instead of `sm:` (`:91`). |
| Languages | `languages-tab.tsx` | `SettingsTab` + `PageSection id="languages"` (heading now matches every card), fields in a `max-w-xl` block. Loading → skeleton in the card; forbidden → `EmptyState` (icon `Languages`, "You can't see this business's languages", "Ask an owner or admin for access."); error → `LoadError` with `useLoad`'s message (A5). Selects, Save and the ask line unchanged (Phase 5). |
| Time & scheduling | `time-zone-tab.tsx` | Posting slots' load gets `timezone-slots` (§2.4). `SettingsTab intro="Configure your business time zone and the default posting schedule used by your AI agents."`; the `@container/time` div (`:49`) becomes its child, minus the intro `<p>` (`:51`). Grid classes untouched. |

- Source checks (extend `tests/uiux-b3-settings.test.ts`), naming the files explicitly: for `roles-tab.tsx`,
  `invitations-tab.tsx`, `languages-tab.tsx`, `time-zone-tab.tsx`: renders `SettingsTab` and `LoadedSection` (Time:
  `SettingsTab` only); no viewport layout prefixes (`/\b(sm|md|lg):(flex|grid|block|hidden|items|justify|gap|col|row)/`)
  outside dialog components, except the documented `xl:` in `time-zone-tab.tsx`; `languages-tab.tsx` has no
  `font-semibold`. Dialogs are exempt because they render in a portal outside `@container/settings`, where only the
  viewport can drive layout: the check skips the bodies of the named dialog components (`InviteDialog`,
  `SystemTokenDialog`, `ShopifyDialog`, and all of `role-dialog.tsx`), e.g. `connections-tab.tsx:498`.

**Phase 1a e2e: `web/e2e/settings-layout.spec.ts`** (new; `requireThrowawayPort(3900)`; read-only, never writes).
Runs on the existing throwaway stack: web 3900 / server 3901, fresh `settings_*` DB (e.g. `settings_1a_<mmdd>`), migrated, seeded,
`settings-fixture.ts`, `-c playwright.t2.config.ts`, `E2E_ROLES=owner,viewer,readonly`, `E2E_TIME_BASE` set. The run must
report **zero skipped**.
- Sizes 1722×900, 1440×900, 1280×800, 1024×768, 768×1024, 390×844 (+ 838×900 probe from 1b on).
- Per size, owner, tabs Roles/Invitations/Languages/Time: no sideways overflow; the chosen tab fully inside the strip
  (strip `scrollLeft` brought it in); every `PageSection` inside the board; `#settings-panel-<tab>` and each `<id>-h`
  exist; Invitations' description visible; Time two columns only at 1722.
- `/performance` and `/crm` at 390 and 1440: the chosen tab fully visible; the fade shows only on an overflowing edge.
- Read-only user: Project access, Members, Roles, Connections, Languages and Time visible, Invitations hidden; **no enabled edit
  control** in the 1a tabs (`button:enabled`, `select:enabled`, `input:enabled` inside the panel, excluding the strip and
  disclosure buttons); the ask line present on Languages and Time (the only tabs that have one today).
- Unsaved guard (finding C6), owner: dirty the time zone → click the Members tab, and separately press ArrowRight on the
  strip → the unsaved dialog shows → "Keep editing" → the URL is back at `?tab=timezone` and the Time panel shows.
- Tab cache: open Invitations, switch to Time, back to Invitations: no `[aria-busy=true]` skeleton appears; the same
  for Languages. (Roles can't prove it: its list is board-owned and never reloads on a switch.)
- Existing specs that must pass unchanged on the same stack: `time-layout.spec.ts`, `time-scheduling.spec.ts`.

**Phase 1a browser check** (same stack): AFTER shots `after-<tab>-<w>x<h>.png` for the four tabs + `/performance`,
`/crm` at 390; side-by-side with BEFORE; keyboard pass at 1440 (Tab/arrows through the strip, open and close the invite
dialog, focus returns via `rememberFocus`). Measure real row heights for `rowClass`.

**Phase 1a done-check**: `npm run typecheck`, `npm run lint`, `npm test` green in web; e2e as above with zero skipped;
AFTER shots reviewed; `server/docs/DESIGN_SYSTEM.md` §7 gains rows `PillTabs`, `SettingsTab`, `LoadedSection`, and the
stale rows `DataTable` and `LoadingSkeleton` (`DESIGN_SYSTEM.md:164,169`) are replaced by what exists (`Table` →
`ResponsiveTable` from Phase 2, `ListSkeleton`); §10 gains a "Container queries" block (named containers `settings`,
`time`, `empty`, their steps, and the rule "named literals only inside Settings"); a `HANDOVER.md` entry. Four-lens review
before merge.

### Phase 1b: Members, Project access, Connections

Branch: `settings-1b` in both repos, cut from main after this 1a merge (1a was built on `settings-redesign`; server repo: DESIGN_SYSTEM/HANDOVER only).

**Task 1b.1 `Notice`.** New `components/ui/notice.tsx`. Before editing `analytics-states.tsx`, record
`renderToStaticMarkup(<AnalyticsDataNotice …/>)` for both tones as inline strings in `tests/notice.test.ts`; after the
change the same strings must match (the repo uses no `toMatchSnapshot`). Plus cases for `ok`/`error` roles and dismiss.

**Task 1b.2 Migrate three tabs (one commit each).**

| Tab | File | Change |
|---|---|---|
| Members | `members-tab.tsx` | `SettingsTab` + `LoadedSection` (cache key `members`). **Keeps its own table and cards** (finding C2, maintainability's choice): only `md:block`/`md:hidden` (`:152,183`) → `@3xl/settings:block`/`@3xl/settings:hidden`; actions column `w-24` with crown and bin in one row (`flex justify-end gap-1`); role column `w-44`. Status line (`:207-212`) → always-mounted `aria-live` wrapper holding a `Notice` (ok/error) when there is text (A5). Hand-over confirm `confirmVariant="default"` (A5). Row order unchanged (Phase 2). |
| Project access | `project-access-tab.tsx` | `SettingsTab` + `LoadedSection` (cache key `project`); rows `sm:` (`:74`) → `@2xl/settings:`; invite form one row from `@2xl/settings` (`:139`), capped `max-w-3xl`; status line (`:157`) → `Notice` in the always-mounted live wrapper (the link input kept). |
| Connections | `connections-tab.tsx` | `SettingsTab` + `LoadedSection` (cache key `connections`); banner (`:218-235`) → `Notice` with the same text and roles; provider row `sm:` (`:144`) → `@xl/settings:`. `/connections` page unchanged. |

- Source checks extend to `members-tab.tsx`, `project-access-tab.tsx`, `connections-tab.tsx` (same rules as 1a).

**Phase 1b e2e** (extend `settings-layout.spec.ts`): the six sizes for the three tabs; Members is a table at 1722,
1440, 1024 **and at the 838×900 probe (790 px tab)**, cards at 1280, 768, 390; read-only user: no enabled edit control
in Members/Project access/Connections; OAuth return (finding C7): `/settings?tab=connections&connected=INSTAGRAM` shows
the ok `Notice` once the list loads, and `/connections?connected=INSTAGRAM` still renders its notice (`app/(shell)/connections/page.tsx:55-56`,
unchanged).

**Phase 1b browser check**: AFTER shots for the three tabs at six sizes; side-by-side; keyboard pass (remove dialog,
hand-over dialog, disconnect dialog: focus returns).

**Phase 1b done-check**: as 1a, plus `tests/notice.test.ts`; DESIGN_SYSTEM §7 row `Notice` (and `AnalyticsDataNotice`
noted as its wrapper); HANDOVER entry; four-lens review before merge.

---

## 4. Phases 2–6 (build detail)

Each phase: branch from main after the previous merge (server and web branches of the same name when both change) →
tests → throwaway-stack browser check (3900/3901, fresh DB, `settings-fixture.ts`) at the six sizes + the 838 probe →
four-lens review → merge. Every phase updates `server/docs/DESIGN_SYSTEM.md` §7 (and §10 when it adds a container
step) and `HANDOVER.md` **in its own merge**. No new permission names. Server tests that need a database use the
`tests/db/*.db.test.ts` suite (`vitest.db.config.ts`) on `sma-testdb:55432`, never Neon.

### Phase 2: Members, Invitations, Project access (server + web)

Blocked parts: Task 2S.3's re-invite marking (Q2), Task 2S.6's equal-or-wider self change (Q4), Task 2S.7's
incomparable-role row (Q3), the Members "never active" label (Q5) and where last-active lives (Q6). Everything else in
this phase is decided.

#### Server

**Task 2S.1 Problem codes.** `accounts.ts`: `AccountFlowError(message, status, extra?: { code?: string; body?:
Record<string, unknown> })`; the status union is unchanged (no 401: see 2S.8). `workspace-route.ts`
`accountErrorResponse` adds `code` and spreads `body` (body keys never overwrite `type/title/status/detail/code`).
Tests: `tests/account-error.test.ts`: a throw without `extra` produces today's exact JSON; with `extra`, `code` and the
body fields are present.

**Task 2S.2 Invitation status, pages and counts (MG1).**
- Schema: `Invitation.replacedById String?` (MG1). Migration hand-checked to be the single `ADD COLUMN`.
- One status rule, `invitationStatus(row, now)` in `workspace-admin.ts`, in this order: `acceptedAt` → **ACCEPTED**;
  `replacedById` → **REPLACED**; `revokedAt` → **REVOKED**; `expiresAt < now` → **EXPIRED**; else **PENDING**
  (today's `:257` rule with REPLACED inserted; accept and revoke exclude each other through their own claims,
  `accounts.ts:212-216`, `workspace-admin.ts:268-271`).
- The same rule as Prisma filters, `STATUS_WHERE(now)`: PENDING `{acceptedAt:null, revokedAt:null, expiresAt:{gte:now}}`;
  EXPIRED `{acceptedAt:null, revokedAt:null, expiresAt:{lt:now}}`; ACCEPTED `{acceptedAt:{not:null}}`; REVOKED
  `{acceptedAt:null, revokedAt:{not:null}, replacedById:null}`; REPLACED `{acceptedAt:null, replacedById:{not:null}}`.
  A unit test checks that for every fixture row exactly one filter matches and it equals `invitationStatus`.
- `listInvitations(workspaceId, opts?)`:
  - **No `opts` (legacy, §2.6)**: today's query and shape (`take: 200`, newest first), REPLACED reported as `REVOKED`.
  - **`opts = { page, status?, q? }`**: `where = { workspaceId, ...STATUS_WHERE(now)[status], ...(q && { email: {
    contains: q, mode: "insensitive" } }) }`, `orderBy: [{ createdAt: "desc" }, { id: "desc" }]`, `skip (page-1)*50`,
    `take 50`. Counts: **one** `$queryRaw` with `COUNT(*) FILTER (WHERE …)` per status plus `COUNT(*)` for All, scoped
    by `workspaceId` and the same `q`, with the **same `now`** passed as a parameter (a row can't be counted Pending and
    listed Expired). Returns `{ invitations, page, pageSize: 50, total, counts: { ALL, PENDING, ACCEPTED, EXPIRED,
    REVOKED, REPLACED } }`, `total` = the count for the chosen status. A page past the end returns an empty list and the
    real `total` (the web goes back to the last page). Pending rows are always reachable through the Pending pill.
  - Inviter names through a `Map` (O(n)).
  - The DTO is an explicit field map: `id, email, role{id,name}, project, status, createdAt, expiresAt, acceptedAt,
    revokedAt, invitedBy, emailStatus` (never a spread row: `tokenHash`).
  - Ceiling comment at the query: offset pages are fine to ~10,000 invitations per workspace; past that, keyset on
    `(createdAt, id)` (the existing `@@index([workspaceId, createdAt])` serves both).
- Route `GET .../invitations`: `?page=&status=&q=` validated by zod (`page` int 1–10000, `status` one of the five,
  `q` trimmed ≤ 120); `page` absent → legacy. Permission unchanged (`invitations.manage`).
- Tests (`tests/db/invitations-pages.db.test.ts`): every status incl. REPLACED; counts equal each filter's total; `q`
  narrows list and counts alike; page 2; page past the end; the legacy shape maps REPLACED → REVOKED and caps at 200.

**Task 2S.3 Resend (A13, A14, A16).**
- `createInvitation` gains optional `replacesId`. `resendInvitation({ workspaceId, brandId?, invitationId, actorUserId })`
  loads the row scoped `{ id, workspaceId, ...(brandId && { brandId }) }` (none → 404 "Invitation not found"); accepted
  or revoked (incl. replaced) → 409 `invitation.notResendable` ("This invitation was already accepted or closed. Send a
  new one."); pending or expired → `createInvitation({ workspaceId, brandId: row.brandId, email: row.email, roleId:
  row.roleId, invitedByUserId: actorUserId, replacesId: row.id })`. So every creation check runs again: role still in
  scope, "only owners invite owners" (`accounts.ts:81-83`), `assertCanGive` for the resender on that project, "already
  a member" (`:86-88`).
- Inside the transaction, **first** the guarded claim: `tx.invitation.updateMany({ where: { id: replacesId,
  workspaceId, brandId: row.brandId, acceptedAt: null, revokedAt: null }, data: { revokedAt: now } })`; `count !== 1` →
  409 `invitation.notResendable`. This serialises two resends (and a resend racing a revoke or an accept): one wins, the
  other gets 409. It must run before today's blanket revoke (`:95-98`), which has no `expiresAt` filter and would
  otherwise close the old row and make every claim fail. Then the blanket revoke, the create (fresh token, 7 days,
  `invitedByUserId` = the resender), `tx.invitation.update({ where: { id: replacesId }, data: { replacedById: new.id }
  })`, the email through the outbox, and audit `invitation.resent { replacedId, invitationId }`. The old row ends with
  `revokedAt` **and** `replacedById`: Replaced to the new code, Revoked to EC2's old code, refused by
  `findOpenInvitation` everywhere. One live link per person and scope.
- Re-inviting through the Invite dialog or Project access (no `replacesId`) keeps today's blanket revoke: those rows
  stay **Revoked** unless Q2 is answered "Replaced too" (then the blanket revoke also sets `replacedById` on the rows it
  closes, in the same transaction, after the create).
- Routes: `POST /api/v1/workspaces/:w/invitations/:id/resend` (`workspaceHandler("invitations.manage")`, any invitation
  of the workspace, project ones included: the same reach as DELETE today); `POST
  /api/v1/workspaces/:w/brands/:b/invitations/:id/resend` (`authorizeBrandRoute(…, "project.members.manage")`, filters
  `brandId`). Both answer 201 `{ invitation: <explicit DTO>, inviteUrl, emailDelivery }` and call `kickRunner()` after
  the transaction. No rate limit (A16; the owner's choice, recorded in a comment).
- Tests (`tests/db/invitation-resend.db.test.ts`): 403 without the permission (both routes); 404 for another
  workspace's id; 404 for another project's id on the project route; 409 revoked, accepted, replaced; pending → 201, old
  row REPLACED, old token refused by `previewInvitation`; expired → 201, old row REPLACED (A14); two resends at once
  (`Promise.all`) → one 201, one 409; `invitedByUserId` is the resender; DTO keys exactly the whitelist (no
  `tokenHash`); "already a member" re-checked (the person joined meanwhile → 409).

**Task 2S.4 Email statuses (MG3).** Migration MG3 alone in its file. `inviteEmailStatuses`: group the outbox rows by
`to` into a `Map` (rows stay newest first), then per invitation take the first row of its address with `createdAt ≥
invitation.createdAt − 1 s`. Called only for the Pending rows of the current page. Test: same results as today on a
fixture with two addresses and several sends.

**Task 2S.5 Members (A9, findings P1, P5).**
- `listMembers(workspaceId, opts?: { id?: string })`: `select` user `{ name, email, status, lastActiveAt }` and
  `roleRef { id, name, slug }` only (no `passwordHash` etc.); the legacy-role read only when a row has `roleId: null`.
- Order (A9): primary owner first, then Owners, then Admins, then everyone else; by `name ?? email`
  (`localeCompare(…, "en", { sensitivity: "base" })`) within each. Done in `listMembers`, so every client gets it
  (mobile only counts rows).
- DTO adds `lastActiveAt: string | null`.
- The PATCH member route returns `listMembers(workspaceId, { id: memberId })[0]` (one row, not the list).
- `ownerCount`: one `prisma.workspaceMember.count({ where: { workspaceId, OR: [{ roleRef: { isSystem: true, slug:
  "owner" } }, { roleId: null, role: "OWNER" }] } })`, keeping the legacy fallback of `:150-152`.
- Ceiling comment in `listMembers`: unpaged, fine to ~500 members (the Phase 2 browser check loads 500); past that,
  server `?q=&page=` and `Pagination`.
- Tests: DTO keys exact (no `passwordHash`); order; `ownerCount` counts a legacy `OWNER` row; PATCH returns one row.

**Task 2S.6 Self-demotion (A18).**
- `changeMemberRole`: after "Member not found", if `member.userId === actorUserId` and `roleId` differs from their
  current role and the new role lacks any key of the current one (a demotion) → 403 `member.selfRole` "You can't
  lower your own role. Ask another owner or admin." Raising is already refused by `assertCanGive`. A move to a role
  with every key of the current one (equal or wider, which only an Owner could do) waits on Q4; Q4's recommendation is
  to refuse every change to your own role, which makes this check simply "different role id". The primary owner is
  already refused earlier (`assertNotPrimaryOwner`).
- `changeProjectRole`: read the grant first (`findFirst({ where: { id: grantId, workspaceId, brandId }, include: { role:
  true } })`, 404 as today), then if `grant.userId === actorUserId` and the new role lacks a key of the current one →
  403 `project.selfRole` "You can't lower your own project role. Ask a workspace owner or admin." (Equal or wider:
  Q4, as above.) The write stays an `updateMany` scoped by `workspaceId` and `brandId`.
- Removing yourself (leaving) is unchanged (Q4).
- Tests: a self demotion refused at both levels with the code; another person's change still works; an Owner lowering
  their own role is refused too; the equal-or-wider case per Q4's answer.

**Task 2S.7 Equal-or-higher project rule (A24a).** In `project-members.ts`, `assertOutranks({ workspaceId, brandId },
actorUserId, targetRole)`, called by `changeProjectRole` (on the grant's **current** role, after the self check, before
`assertCanGive` on the new role) and by `removeFromProject` (which now reads the grant first, scoped as above):
- The actor's workspace role (`memberRole`) is Owner → allowed. It holds `project.members.manage` (Owners, Admins, any
  custom workspace role with it: they manage every project through the workspace) → allowed.
- Otherwise `PA` = `effectivePermissions(workspaceId, actor, brandId)` restricted to PROJECT-scope keys
  (`permissionScope(k) === "PROJECT"`), and `T` = `rolePermissions(targetRole)` (a project role holds only project
  keys). **Allowed iff `T ⊊ PA`**: every key of `T` is in `PA` and `PA` has at least one key `T` lacks. Else 403
  `project.peerRole` "You can't change or remove someone whose project role is equal to or stronger than yours."

| Actor (on this project) | Target's project role | Result |
|---|---|---|
| Workspace Owner | any other person's grant | allowed |
| Workspace role holds `project.members.manage` (e.g. Admin) | any | allowed (`assertCanGive` still limits the new role) |
| Grant "Project admin" = P | "Content lead" ⊊ P | allowed |
| Grant "Project admin" = P | "Project admin" (same keys) | refused |
| Grant "Project admin" = P | a role with a key not in P | refused |
| Grant "Project admin" = P | incomparable to P (neither contains the other) | refused (pending Q3) |
| anyone | their own grant | refused by 2S.6 (`project.selfRole`) first |

- Tests (`tests/db/project-peer-rule.db.test.ts`): one case per table row, for change and for remove.

**Task 2S.8 Signed-in acceptance for existing accounts (A24b).**
- `accept/route.ts` reads `requestUserId(request)` (a failed session check → 503 through `fromAccessError`, as today)
  and passes `signedInUserId` to `acceptInvitation` (so `accounts.ts` doesn't import Auth.js).
- `acceptInvitation`: when the invited email belongs to an **ACTIVE** account: no session → 403
  `invitation.signInRequired` "Sign in as <email> to accept this invitation."; another user's session → 403
  `invitation.wrongAccount` "You're signed in with another account. Sign out, then sign in as <email>." Both before the
  claim. 403, not 401: the web's `request()` sends every `/api/` 401 to the login page
  (`web/components/settings/api.ts:136`), which would drop the invite page. New accounts (password + emailed code) and
  DISABLED accounts: unchanged. `provisionGoogleUser` is unaffected (new Google-verified accounts only).
- `GET /auth/invitations/:token` adds `signedIn: "invitee" | "other" | null` (additive; from `requestUserId` compared
  with `findUserByEmail(inv.email)`). It never says which other account is signed in.
- Web `app/invite/[token]/accept-invite.tsx`: an existing account with `signedIn !== "invitee"` shows no Accept button
  but "Sign in as {email} to accept" → `/login?next=/invite/<token>` (`app/login/page.tsx:8-16` allows that path); with
  `"other"` it adds "You're signed in with another account." and the existing sign-out control
  (`components/workspace/sign-out-item.tsx`). Accept errors branch on `code` (`signInRequired` / `wrongAccount` show
  the same two states; 404 → invalid, as today).
- Tests: db tests for no session / wrong session / right session / the new-account path unchanged; a web unit test of
  the three page states. Browser check: the accept call carries the session cookie through the web's proxy.

**Task 2S.9 Last active (A23, MG2).** Blocked on Q6 for where the column lives; the design below is the User column
(Q6's recommended option).
- New `server/auth/last-active.ts`: `touchLastActive(userId, lastActiveAt)` returns at once when `lastActiveAt` is
  under an hour old; else fires (not awaited) `prisma.$executeRaw` `UPDATE "User" SET "lastActiveAt" = now() WHERE
  "id" = ${userId} AND ("lastActiveAt" IS NULL OR "lastActiveAt" < now() - interval '1 hour')` with `.catch` logging.
  Raw SQL, so `User.updatedAt` (Prisma-managed) doesn't move.
- Called from the two reads that already run on **every** authenticated request: the `auth.ts` `jwt` callback (its
  `select` adds `lastActiveAt`; called after the revocation check passes) and `mobileUserId` in `request-user.ts`
  (same). So the check costs no extra query and the write happens at most hourly.
- Failure modes (comment in the file): write cost ≤ 1 `UPDATE` per person per hour, plus at most a no-op per burst of
  concurrent stale requests (the `WHERE` makes the later ones match nothing); a failed write is logged and the request
  is unaffected; a failed session read means no write (the session is already "unverified"); the DB clock (`now()`) is
  the only clock; **EC2's old code never writes it**, so activity served by EC2 is invisible until EC2 runs this code.
- Members shows `timeAgo(lastActiveAt)` (`web/lib/time.ts:5`) as "Active 3 h ago" ("Active just now" under a minute);
  `null` → the Q5 label.
- Tests: unit with a mocked client: fresh → no write; stale → one `$executeRaw`; null → one.

**Task 2S.10 Project people (finding P4).**
- `listProjectPeople`: read the workspace's WORKSPACE roles (`select id, isSystem, slug, permissions`), keep the ids
  whose `rolePermissions` include `brand.read` (Owner/Admin read from code, never the stored copy), then
  `workspaceMember.findMany({ where: { workspaceId, roleId: { in: ids } }, select: { userId, user: { select: { name,
  email, status, deletedAt } }, roleRef: { select: { name } } } })`. Grants: `select` only the fields used, plus
  `createdAt`. Same output (the `brandOwners` caller, `publishing.ts:413`, is unaffected) plus `grantedAt` on
  `people[]`.
- `GET brands/:b/members`: `grantedAt` only in the managers' branch (`route.ts:28`); the masked branch is unchanged.
- Tests: the existing publishing/brandOwners tests stay green; a db test that `viaWorkspace` matches the old query for
  a fixture with a custom workspace role holding `brand.read`.

#### Web

**Task 2W.1 `ResponsiveTable` (move, additive props).**
- First, in `tests/responsive-table.test.ts`, record the admin `Table`'s `renderToStaticMarkup` for three cases (≤ 3
  columns, 4+, `wide`) as inline strings. Then `git mv` to `components/ui/responsive-table.tsx` (export
  `ResponsiveTable`, plus `Table` as the same function so the four importers only change their import path). The three
  strings must still match.
- Props, all optional so admin output is unchanged:
  - `head: (string | { label: string; srOnly?: boolean })[]`: an `srOnly` header renders `<span class="sr-only">`
    (Members' Actions). Keys use the column index (labels can repeat or be empty).
  - `container?: "settings"`: no wrapper `@container`; classes come from a literal map of `@<step>/settings:` pairs.
    Absent → today's unnamed wrapper and classes.
  - `at?: "@md" | "@2xl" | "@3xl" | "@4xl"`: the step (default: today's rule from the column count). `wide` stays for
    admin and means `at="@4xl"`; the prop type is a union, so both can't be passed.
  - `bare?: boolean`: no border, radius or background; the wrapper is `-mx-5`, cells `px-5 py-3` (the first and last
    cell line up with the `PageSection` title).
  - `columnClass?: string[]` (widths), `rowKey?: (i: number) => string`, `rowLabel?: (i: number) => string` (the
    card's `aria-label`; one name, `cardTitle` dropped).
  - `empty?: string`: absent and no rows → renders nothing (`LoadedSection` shows the empty state).
- Settings callers always pass `rowKey` (filtered lists keyed by index would hand one row's select state to another).
- Card `li`s get `[content-visibility:auto] [contain-intrinsic-size:auto_6rem]`. Table rows get it only if the Phase 2
  browser check (500 members, Performance panel, rendering time with and without) shows an effect on `tr`; CSS
  containment is specified for block-level boxes, so it may do nothing on table rows. Comment: both forms are in the
  DOM, so 500 rows is the ceiling per table; past it, pages.
- `SegmentedRadios`: additive `scrollable?: boolean` (`max-w-full overflow-x-auto`, pills `shrink-0`); its doc comment's
  "2–4 choices" becomes "2–4, or up to 6 with `scrollable`".

**Task 2W.2 Members.**
- `ResponsiveTable bare container="settings" at="@3xl" rowKey=id`; five columns: **Member** (`Avatar` initials, name,
  email), **Status**, **Role**, **Last active** (the 2S.9 label, with "Joined 3 Nov" beneath in `text-xs` muted),
  **Actions** (sr-only header). Order from the server (A9).
- Primary owner row: "Primary owner" badge (crown icon + text); no role select, no remove; hand-over only by the
  primary owner (rules unchanged).
- Your own row: the role select is disabled with the visible reason "You can't change your own role." linked by
  `aria-describedby` (A18).
- Toolbar: `SearchField` (name/email, `useDeferredValue`), role and status `FilterSelect`s, "N of M members", and
  "No matches · Clear filters" (DESIGN_SYSTEM §11, the Calendar pattern). Client-side over the loaded list (≤ 500).
- A role change replaces the row from the PATCH response (no `reload()`), keeps Undo, still calls `onRolesChanged`.
- Read-only (A7): without `members.manage` the role is text, there are no actions, and "Ask an owner or admin to
  change roles." shows.
- Confirm titles (A8): "Remove Marc Leroy from this workspace?", "Make Marc Leroy the primary owner?"
  (`confirmVariant="default"`).
- A `member.selfRole` refusal shows the server's detail in the notice.

**Task 2W.3 Invitations.**
- Data: `settingsApi.invitations(w, { page, status, q })` (the paged shape). Pills (A12): `SegmentedRadios scrollable`
  All · Pending · Accepted · Expired · Revoked · Replaced, each with its count from `counts`; default All. `SearchField`
  (email) sends `q` after 300 ms and resets to page 1. `Pagination` (pages of 50) under the list.
- `ResponsiveTable bare container="settings" at="@3xl" rowKey=id`, five columns so it fits a 768 px tab (A3):
  **Invitation** (email; "Role · Workspace" or "Role · <project>" beneath), **Status**, **Sent** (date; "by <name>"
  beneath), **Ends** (Pending: "Expires 12 Dec"; Accepted: "Accepted 28 Nov"; Revoked: "Revoked 3 Dec"; Replaced:
  "Replaced 3 Dec" (its `revokedAt`); Expired: "Expired 2 Dec" (its `expiresAt`)), **Actions** (sr-only header).
- Actions: Pending → Resend, Revoke; Expired → Resend; others none. Resend: `ConfirmDialog` "Resend the invitation to
  marc@example.com?" / "A new link is emailed and the old one stops working." / "Resend" (`confirmVariant="default"`);
  on success a dialog shows the delivery line and the new link with Copy (the link lives only in that component's
  state). Revoke: "Revoke the invitation to marc@example.com?" (destructive).
- Empty state per pill ("No expired invitations"); a search with no hit → "No invitations match" + Clear.
- The description stays in `intro` in every state (from 1a); Invite stays on the title line.
- After invite, resend or revoke: reload the current page and the counts.

**Task 2W.4 Project access.**
- Invite form (email + role + Add) in one row from `@2xl/settings`, `max-w-3xl`.
- One list in three labelled groups (h3): "On this project" (grants: name, email for managers, role select, "Added 3
  Nov" from `grantedAt`, remove), "Pending invitations" (email, role, expires, Resend, Revoke), "Through the workspace"
  (owners/admins: name, role, "Every project", read-only). Plus a three-line explainer: project access vs workspace
  membership vs owners.
- `SearchField` + role `FilterSelect` over the loaded lists (client-side).
- A `project.peerRole` or `project.selfRole` refusal shows the server's detail; rows the actor can't act on (own grant;
  an equal-or-stronger role, computed with the same rule in the web from `myPermissions(w, b)`, the workspace
  permissions and the roles' keys) show the action disabled with the reason.
- Read-only (A7): names and roles as text, no form, "Ask a project admin to change who has access."
- Confirm titles (A8): "Remove Marc Leroy from this project?", "Revoke the invitation to marc@example.com?".

**Phase 2 tests**: the server tests above; web unit tests for the Ends wording, the pill counts and the peer-rule
mirror; the `uiux-b3-settings` source checks still hold.
**Phase 2 browser check**: fixture `--members=500`: Members renders, filters and scrolls without a long task over
200 ms at 1440 (Performance panel), with and without `content-visibility` on table rows (keep it only if it helps); Invitations with 120 rows: pills, counts, pages, search; Resend end to end (old link
refused, history shows Replaced); signed-in acceptance: signed out → sign in → back on the invite → accept; read-only
user on the three tabs; six sizes + probe; AFTER shots.
**Phase 2 done-check**: server and web typecheck/lint/test green; db tests green on the local test DB; MG1–MG3 applied
locally with `prisma migrate deploy` and their SQL read once more against §2.5; HANDOVER notes for EC2 ("MG1–MG3 are
additive; apply them before the new server starts; old code reads Replaced rows as Revoked; deploy the server before
or with the web"); DESIGN_SYSTEM §7 rows
`ResponsiveTable`, `SearchField`, `SegmentedRadios` (scrollable); four-lens review.

### Phase 3: Roles

Blocked part: Task 3S.4 (Q1).

#### Server

**Task 3S.1 Roles list.** `listRoles(workspaceId, viewerUserId?)` adds, removing nothing:
- `updatedAt` (ISO).
- `peopleCount` (A22): WORKSPACE roles → `_count.members` (one row per person per workspace already; legacy
  `roleId: null` members aren't counted, as today, and none exist since the role migration, `project-members.ts:25`);
  PROJECT roles → one `$queryRaw` `SELECT "roleId", COUNT(DISTINCT "userId")::int AS n FROM "BrandMember" WHERE
  "workspaceId" = ${workspaceId} GROUP BY "roleId"`. Workspace roles only have workspace holders and project roles only
  project holders, so one card never needs both numbers (the "2 in the workspace · 3 on projects" design is dropped).
- `heldByMe` (with `viewerUserId`): the viewer's workspace `roleId` and their grants' role ids, read once
  (`brandMember.findMany({ where: { workspaceId, userId }, select: { roleId: true } })`).
- `memberCount` stays (the old web's delete message). Both route calls (`roles/route.ts:5,12`) pass the caller.

**Task 3S.2 Stale edits (A20).** Route: `RoleInput.partial().extend({ expectedUpdatedAt:
z.string().datetime().optional() })`. `updateRole(…, input, expectedUpdatedAt?)`: **all existing checks first, unchanged
and in their order** (`workspace-admin.ts:94-112`); then the write is `updateMany({ where: { id: role.id, workspaceId,
...(expected && { updatedAt: new Date(expected) }) }, data })` (the workspace scope is new even without `expected`).
`count === 0` with `expected` → re-read that role through the `listRoles` mapping, scoped by `workspaceId`: gone → 404
"This role was deleted"; else 409 `role.stale` "Someone changed this role while you were editing." with body `{ role:
<DTO> }`. After a successful write, re-read the row by `{ id, workspaceId }` for the audit and the response (`{ role }`,
today's raw shape, which carries the new `updatedAt`). Prisma sets `@updatedAt` on `updateMany` too; a test asserts it
moved. `ensureSystemRoles` (which also bumps `updatedAt`) runs only from the seed, so no false 409s.
Tests: matching `expected` → 200 and `updatedAt` moved; an old `expected` → 409 with the code and the current
permissions; no `expected` → today's behaviour; another workspace's role id → 404; the existing refusals (Owner/Admin
409, held role 403, can't give 403) still win over the stale check.

**Task 3S.3 Holders (A17, S4).** `GET /api/v1/workspaces/:w/roles/:id/holders`, `workspaceHandler("roles.read")`, then
a second gate in the handler: the caller needs `members.read` (names) **or** `roles.manage` (counts); with `roles.read`
alone → 403 (finding S4's "403 with `roles.read` only"; A17's "`roles.manage` without `members.read`: counts only").
The web shows "Who has this role" only to those two groups. The role is read by `{ id, workspaceId }` (404 otherwise). The caller's workspace permissions are read once
(`effectivePermissions(w, caller)`), and the projects they can open once (`listAccessibleBrands(w, caller)`).

| Caller holds | Workspace role | Project role |
|---|---|---|
| `roles.read` + `members.read` | `{ total, people: [{ memberId, name, email }] }` (≤ 50, by name) | `{ total, projects: [{ brandId, brandName, count, people: [{ grantId, name, email }] }], otherPeople }`: only projects the caller can open; ≤ 50 people over all projects, by project then name |
| `roles.manage` without `members.read` | `{ total }` | `{ total, projects: [{ brandId, brandName, count }], otherPeople }` |
| `roles.read` only | 403 | 403 |

`otherPeople` = people holding this role only on projects the caller can't open, never named: one `$queryRaw` returns
`COUNT(DISTINCT "userId")` overall and `COUNT(DISTINCT "userId") FILTER (WHERE "brandId" = ANY(${visibleIds}))`, and
`otherPeople = overall − visible`. Every query filters `workspaceId` and selects only the fields above. One email rule:
`members.read` shows emails (as the Members list). Fetched when a role card is expanded or the drawer opens, never per
card.
Tests: 403 without `roles.read`; 403 with `roles.read` only; `roles.manage` without `members.read` → no `people` or
`email` keys anywhere; a caller with a grant on
project A only sees A's names and counts B-only holders in `otherPeople`; another workspace's role → 404.

**Task 3S.4 Deleting a role that invitations used (finding C14).** Today `deleteRole` refuses while **any** invitation
row uses the role (`workspace-admin.ts:130`), and resends add rows. What happens to dead rows is Q1; build the answer.
Not an option either way: nulling `Invitation.roleId` (breaks EC2, §2.5).

#### Web

**Task 3W.1 Role cards.** Two groups, "Workspace roles" and "Project roles"; cards in one column, two from
`@3xl/settings`. Card: name, "Built-in" or "Custom" tag, description, "N people" from `peopleCount` ("No one yet" at
0), and a summary per module ("Content: create, approve, download · Publishing: none"; a module with every key says
"All"; a module with none is left out). Owner: "Everything, always"; Admin: "Everything except ownership"; neither has
Edit (A21). `heldByMe` → no Edit, with "You hold this role, so you can't edit it." Expand (a disclosure button with
`aria-expanded`) → `PermissionGroups` read mode (key descriptions by module) and "Who has this role" (holders per the
matrix, incl. "and N people on other projects"); a "Show permission keys" toggle (mono `text-xs`).
Module labels: a web map keyed by the catalogue's `category`, with a unit test that every category in `@/shared`
`PERMISSIONS` has a label.

**Task 3W.2 `RoleDrawer` + `Field`.** `Sheet` right, `sm:max-w-xl`. Name and description (`Field`; custom roles only;
built-ins show "Built-in role: its name can't change" and edit permissions only, A21), scope for new roles
(`SegmentedRadios` "Workspace · Project"), permission search, modules with a tri-state module checkbox
(`aria-checked="mixed"`), "N selected". Project roles don't list workspace keys. Keys the editor can't give are shown
disabled with the reason, from `myPermissions(w, null)` (workspace permissions only, as `assertCanShapeRole` checks
without a project): "You don't have this permission yourself"; `workspace.manage` for non-owners: "Only owners can
give ownership powers"; an Owner sees none disabled. Dependency hint (A19): a ticked `<group>.<verb>` (verb not `read`)
whose `<group>.read` exists and is unticked shows "Also needs: <that key's description>"; nothing ticks itself (unit
test over the catalogue). Before Save: "Who is affected" (holders, per the matrix) and the diff (added / removed by
module). `useUnsavedGuard("the role")` while dirty.

**Task 3W.3 Stale flow (A20).** Send `expectedUpdatedAt` only when the opened role had `updatedAt`. On
`ApiError.code === "role.stale"`: the drawer shows "Someone changed this role while you were editing." with their
version (`error.data.role`) as a diff against yours, and two buttons: "Use their version" (loads it, stays open) and
"Overwrite with mine" (resends with `expectedUpdatedAt` = their `updatedAt`). 404 → "This role was deleted." and the
drawer closes.

**Task 3W.4 The rest.** Delete confirm "Delete the role Content lead?" (A8) with Q1's wording; read-only (A7): without
`roles.manage` no New/Edit/Delete, and "Ask an owner or admin to change roles."
**Phase 3 browser check**: two browsers editing one role → the 409 flow both ways; a held role; read-only; six sizes +
probe. **Done-check**: tests green; DESIGN_SYSTEM §7 rows `PermissionGroups`, `RoleDrawer`, `Field`; HANDOVER; review.

### Phase 4: Connections

Blocked part: the category map (Q7).

**Task 4S.1 DTO.** `toConnectionDto` adds `updatedAt` (ISO). The GET route, after the `MANAGE_ONLY` filter, and only
when a `SHOPIFY` row survives: one read `brandProfile.findFirst({ where: { workspaceId: scope.workspaceId, brandId:
scope.brandId }, select: { catalogSync: true } })`; when `catalogSync.source === "SHOPIFY"`, each SHOPIFY row gets
`lastSyncAt` (= `at`) and `lastSyncOk` (= `error === null`). Only those two values are copied, never the object.
Tests: the DTO's keys are exactly the whitelist, and none of `encryptedCredentials`, `externalAccountId`, `scopes`,
`connectedByUserId`, `credentialKeyVersion` appears; no profile read when no SHOPIFY row survives; a non-manager never
gets SHOPIFY rows (unchanged).

**Task 4W.1 Grouped list (A26).** One `LoadedSection` "Connections"; inside, the five groups (A26) in the order Social,
Commerce, Insights & ads, Search, Other, each an h3, shown only when it has something. In a group: connected accounts
first; then providers set up on the server but not connected, one compact row each with Connect; then the providers
not set up on this server folded into **one** muted line ("Not set up on this server: Threads, YouTube"). Google Ads
sits in Insights & ads and stays hidden while switched off (`shownProvider`, `connections-tab.tsx:46-47`, unchanged).
The map lives in web next to `PURPOSE`; a provider missing from it falls into Other (a unit test checks every
`IntegrationProvider` value is mapped).
Account row: provider, account name, capability (`PURPOSE`), `StatusBadge` + icon, every line it shows today (errors,
reconnect text), plus **"Last updated 3 Dec"** from `updatedAt` (A25; a code comment says it moves on status changes and
token refreshes, so it means "the last time anything changed on this connection"), plus for Shopify "Products synced
2 h ago" (`lastSyncOk`) or "Last product sync failed 2 h ago" (`!lastSyncOk`) with `timeAgo`. Disconnect keeps its
confirm, titled "Disconnect <account name>?" (A8). Read-only (A7): rows without actions, plus "Ask an owner or admin to
connect or disconnect accounts."
**Browser check**: both `/settings?tab=connections` and `/connections`; the OAuth return as in 1b; six sizes.
**Done-check**: tests, DESIGN_SYSTEM, HANDOVER, review.

### Phase 5: Languages and Time & scheduling

- **Languages** (`languages-tab.tsx`): `useSingleSave` + `SaveRow` ("Save languages", Cancel when dirty, the why-off
  line) + `useUnsavedGuard("the languages")`. Today's default stays shown (A27: `shown = saved ?? { work: "en", post:
  "fr" }`, `:26`); no "Not chosen"; Save behaves as today. `LanguageSelects` and the first-run dialog are not touched.
  Read-only (A7): "Team language: English · Post language: French" as text (labels from the shared language list), plus
  the existing ask line, instead of disabled selects.
- **Time & scheduling**: read-only (A7): the zone and the posting slots as text plus the existing `ASK` line
  (`time-zone-tab.tsx:69`), instead of disabled controls; `Field` for its label/hint pairs. Layout rules unchanged;
  `time-layout.spec.ts` and `time-scheduling.spec.ts` pass unchanged.
- No server change. **Done-check**: tests incl. the unsaved-guard e2e on Languages; DESIGN_SYSTEM; HANDOVER; review.

### Phase 6: Consistency, accessibility, responsive testing

- `settings-layout.spec.ts` covers every tab state at the six sizes + probe, owner and read-only, plus 200% zoom at 1280
  and reduced motion (no smooth scrolling in `PillTabs`).
- Keyboard and screen-reader pass: strips, tables (`scope="col"`), drawers (focus trap, Esc, focus return), one live
  region per tab, disabled reasons linked.
- Copy pass: headings, confirm titles, empty states in one voice. No i18n work (the web has no UI i18n).
- DESIGN_SYSTEM.md and HANDOVER.md final update.

---

## 5. Risks and failure modes

| # | Risk | What happens | Handling |
|---|---|---|---|
| R1 | `settings/shared.tsx` has 67 importers outside Settings | A signature change breaks unrelated pages | New optional props/params and new exports only; typecheck is the gate. The cache option is inert without the board's provider. |
| R2 | UI shows an action the server refuses | A button that 403s/409s | UI reads `can` from `my-permissions`; server checks unchanged or stricter; refusals show the server's `detail`; read-only user in every e2e. |
| R3 | EC2's old code on the shared Neon DB | A new column or value breaks production | §2.5: nullable/additive only; Replaced rows also carry `revokedAt`; the legacy invitation shape for requests without `page`; no `roleId` nulling. |
| R4 | Deep links `?tab=` | OAuth or sidebar links break | Keys unchanged; unknown/hidden key → first visible tab; OAuth return tested (1b). |
| R5 | Unsaved guard | A tab switch loses a draft, or the guard fires twice | `okToDiscard` effect unchanged; `PillTabs` defers focus until the tab really shows; e2e: dirty time zone + click and arrow key → Keep editing restores `?tab=timezone`. |
| R6 | Container names | `@3xl` reading an inner unnamed container | Named literals only; the 790 px probe (§2.3); Time keeps two elements for two names. |
| R7 | `ResponsiveTable` renders rows twice | Duplicate controls; DOM size | One form is `display:none`; per-row `useId`; the 500-row ceiling; `content-visibility` on cards. |
| R8 | Concurrent role edits | Last write wins | `expectedUpdatedAt` + 409 `role.stale`; old clients unaffected; a deleted role → 404 message. |
| R9 | Resend races | Two live links; old link alive; two emails | Guarded claim first in the transaction; 409 for the loser; one email per success; the old row refused by `findOpenInvitation`. |
| R10 | Invitations past one page | Hidden rows | Server pages + filters + exact counts; Pending always reachable. |
| R11 | Holders leak names/emails | A `roles.read`-only caller sees people | 403 for `roles.read` alone; counts only for `roles.manage` without `members.read`; other projects as a number only; every query scoped by `workspaceId`. |
| R12 | Last-active write load | One write per request | The read rides on the existing session read; the write is ≤ hourly per person, conditional, fire-and-forget with logging. |
| R13 | Last active misleads | "Never" for active people | Null until the person's next request on new code; EC2 doesn't write it until deployed; label per Q5. |
| R14 | Signed-in acceptance | Someone can't accept | A clear sign-in path with `next=`; codes drive the page; new accounts unchanged. |
| R15 | The peer rule locks a project admin out | Can't tidy their own project | Workspace Owners/Admins are exempt and can always act; the reason shows on the row. |
| R16 | Phone (web) | Strip unreadable; tables overflow | `PillTabs` scroll + fade; cards below `@3xl/settings`; 390 in every check. Mobile app untouched. |
| R17 | Brand-scoped tabs with no brand open | Tabs vanish | Unchanged rule. The cache key includes the brand. |
| R18 | Owner/Admin roles are code-defined | The edit UI suggests they can change | No edit affordance; summaries "Everything, always" / "Everything except ownership". |

---

## 6. Owner answers (2026-12-07)

Binding. They replace revision 1's "questions with defaults"; there are no build-time defaults. Numbering follows
`review-and-answers.md`; the right column says where each answer is built.

| # | Answer | Built in |
|---|---|---|
| A1 | No purple; keep ink. | §2.1 |
| A2 | Board stays `max-w-7xl`. | §2.1, §2.3 |
| A3 | At 1280 with the assistant docked (~680 px) Members and Invitations show cards; tables from a ~770 px tab (1024, 1440, 1722). | §2.3 (`@3xl/settings` = 768, named), 1b, 2W.2, 2W.3 |
| A4 | Phones: one shared pill strip (`scrollLeft` keyed on the current key, edge fade by IntersectionObserver sentinels or boolean-change state); Settings, Performance and CRM move to it; Settings keeps its deferred focus. | §2.2 `PillTabs`, Task 1a.2 |
| A5 | Accepted in Phase 1: hand-over confirm in ink; Members status line as a small bordered notice (always-mounted `aria-live`); Invite on the title line with the Invitations description in every state (`LoadedSection` `intro`); Languages forbidden/error as the standard empty state. | 1a.3, 1a.4, 1b.2 |
| A6 | Phase 1 split into 1a (frame, Roles, Invitations, Languages, Time) and 1b (Members, Project access, Connections), each merged and browser-checked on its own. | §3 |
| A7 | Read-only users: plain text + an "ask an owner" line instead of disabled controls, per tab in Phases 2–5, not in Phase 1. Phase 1's e2e asserts "no enabled edit control" and checks the ask line only on Languages and Time. | §2.4, 1a e2e, 2W.2–2W.4, 3W.4, 4W.1, Phase 5 |
| A8 | Confirm titles name the person, per tab in Phases 2–5. | §2.4, 2W.2–2W.4, 3W.4, 4W.1 |
| A9 | Member order: primary owner, then Owners, Admins, others; by name within each. | 2S.5 |
| A10 | Tab switching keeps the last data per tab and refreshes quietly, no skeleton flash. | §2.2 cache option, §2.4, 1a.3 |
| A11 | Unsaved-bar width: a later shell pass, not this redesign. | §1.3 (unchanged) |
| A12 | Invitation status filter: pills. | 2W.1 (`scrollable`), 2W.3 |
| A13 | Resend: the old link stops working, a new one is sent; one live link per person. | 2S.3 |
| A14 | Resending an expired invitation: the old row shows "Replaced" (additive column; EC2 reads it as revoked or expired). | MG1, 2S.2, 2S.3 |
| A15 | Paginate the whole list, filters and counts on the server; pages of 50; exact counts from one aggregate query; pending always reachable. | 2S.2, 2W.3 |
| A16 | Resend: same permission as revoke; no rate limit. | 2S.3 |
| A17 | "Who holds this role": only projects the viewer can open (`listAccessibleBrands`) + "and N people on other projects"; every query by workspaceId; `members.read` shows emails; `roles.manage` without `members.read` → counts only. | 3S.3 (with S4: `roles.read` alone → 403), R11 |
| A18 | The server refuses lowering your own role (workspace and project), with a clear error; the UI disables it on your own row with the reason. | 2S.6, 2W.2, 2W.4 |
| A19 | Permission dependencies: a hint only, no automatic ticking. | 3W.2 |
| A20 | Two editors: show the other version with an explicit Overwrite; `expectedUpdatedAt` → 409 `role.stale` with a code; web branches on the code; re-read scoped by workspaceId; stale check after all existing checks; offered only when GET returned `updatedAt`. | 2S.1, 3S.2, 3W.3 |
| A21 | Built-in roles stay editable, except Owner and Admin. | 3W.1, 3W.2 (server rule unchanged) |
| A22 | Role cards count people (distinct userId); drop the workspace/project split. | 3S.1, 3W.1 |
| A23 | Last active: additive migration; updated on any authenticated request, at most hourly, as a cheap conditional update; failure modes named; Members shows "Active 2 h ago" or "Never". | MG2, 2S.9, 2W.2 (label: Q5) |
| A24a | A project admin can't remove or downgrade an equal-or-higher project role. | 2S.7 |
| A24b | Accepting into an existing active account needs that account's session. | 2S.8 |
| A25 | Connections date: label `updatedAt` "Last updated" (no migration). | 4S.1, 4W.1 |
| A26 | Connections in 5 categories (Social, Commerce, Insights & ads, Search, Other); providers not set up folded into one grey line per group; Google Ads under Insights & ads, hidden while off; keep the disconnect confirm. | 4W.1 (provider map: Q7) |
| A27 | Languages: keep today's default shown; no "Not chosen"; don't touch the shared first-run component. | 1a.4, Phase 5 |

---

## 7. Questions still open

New product choices raised by folding the findings. Each names the task it blocks; nothing else waits on it.

- **Q1 Deleting a role that old invitations used (blocks 3S.4).** Today any invitation row, of any status, blocks the
  delete, and resends add rows, so a custom role that was ever used to invite someone can practically never be
  deleted. *Recommended:* refuse only while a **pending** invitation uses the role ("Revoke or resend with another
  role first"); otherwise delete the role's dead invitation rows (accepted, revoked, expired, replaced) in the same
  transaction as the role (the audit log keeps `invitation.created` / `accepted`). Alternatives: keep today's refusal as
  a known limit; or move dead rows to another role (falsifies history). Ruled out: nulling `Invitation.roleId` (breaks
  EC2, §2.5).
- **Q2 Re-inviting the same person through the Invite dialog or Project access (blocks part of 2S.3).** Today that
  silently revokes their earlier open invitation (`accounts.ts:95-98`); after this work a Resend shows "Replaced" but a
  re-invite would show "Revoked". *Recommended:* "Replaced" too (one rule: a row closed by a newer invitation to the
  same person and scope is Replaced).
- **Q3 "Equal or higher" when two project roles are incomparable (blocks one row of 2S.7).** Roles are sets of keys,
  not ranks; a "Social lead" and a "Shop lead" may each hold something the other lacks. *Recommended:* refuse (someone
  is "lower" only when their role's keys are a strict subset of yours on that project).
- **Q4 Self changes that aren't a demotion, and leaving (blocks one case of 2S.6).** A18 refuses *lowering* your own
  role. Two cases it doesn't name: (a) moving yourself to a different role with every key of your current one (equal
  or wider; in practice only an Owner can, since `assertCanGive` stops everyone else from widening); (b) removing
  yourself (the Members bin on your own row; your own project grant). *Recommended:* (a) refuse every change to your
  own role, so the rule and the UI are simply "not on your own row"; (b) leave workspace self-removal as it is (leaving
  isn't a demotion; the last-owner and primary-owner rules already guard it); project self-removal by a grant-based
  manager is already refused by the peer rule (2S.7).
- **Q5 What "Last active" says when nothing is recorded (blocks the label in 2W.2).** The column starts empty for
  everyone at deploy, and EC2's requests don't write it until EC2 runs the new code, so "Never" would be wrong for
  people who were active yesterday. *Recommended:* "Never" only for people who joined after tracking began (a fixed
  date constant set at deploy); "Not recorded yet" for everyone older with no activity.
- **Q6 Last active per person or per workspace (blocks 2S.9's storage).** A `User` column means "active anywhere": a
  workspace sees, at one-hour precision, that a member was active in another workspace. Per workspace needs a
  `WorkspaceMember.lastActiveAt`, written only on workspace/brand routes (not "any authenticated request").
  *Recommended:* per person (`User`), as answered, accepting that small disclosure.
- **Q7 Which category each provider goes in (blocks 4W.1).** *Recommended:* **Social**: Instagram, Facebook Pages
  (`META`), Threads, Pinterest, YouTube, Reddit; **Commerce**: Shopify; **Insights & ads**: Meta Ads, Google Ads;
  **Search**: Google (Analytics + Search Console, one connection), Google Business Profile; **Other**: any provider not
  in the map (so a new one never disappears).

---

## 8. BEFORE screenshots

`C:\Users\INTEL\Desktop\Social Media Agent\backups\sma-settings\screens\before-<tab>-<w>x<h>.png`, tabs `project`,
`members`, `roles`, `invitations`, `connections`, `languages`, `timezone`. The first run (pre-rebase mains) has 1722×900,
1440×900, 1024×768 and 390×844 (28 files). Task 1a.0 retakes them on today's mains at all six sizes (adds 1280×800 and
768×1024) plus `/performance` and `/crm` at 390 (44 files). The old shot scripts stay in `backups/sma-settings/scripts/`
for reference only; the committed, guarded `server/scripts/settings-fixture.ts` (1a.1) replaces the fixture script.

---

## 9. Review ledger

Every review finding in `review-and-answers.md` and where it landed. Owner answers are in §6.

### Security

| # | Finding | Where |
|---|---|---|
| S1 | Resend: reuse `createInvitation` with `replacesId`; guarded claim with workspaceId/brandId, 409 unless one row; pending or expired only; re-check member and owner rules; resender as inviter; project route filters brandId; `kickRunner` after; explicit DTO; `inviteUrl` in component state only | 2S.3, 2W.3 |
| S2 | workspaceId in the role `updateMany` and the 409 re-read; 409 body from the `listRoles` mapping | 3S.2 |
| S3 | Shopify `lastSyncAt`: one timestamp from `catalogSync`, SHOPIFY only, the route's own workspace/brand, skipped when no SHOPIFY row survives; whitelist test | 4S.1 |
| S4 | Negative tests for every new route (resend, holders incl. 403 with `roles.read` only, stale PATCH, self-demotion) | 2S.3, 3S.3 (three-tier gate), 3S.2, 2S.6 |
| S5 | Read-only test user via `E2E_<ROLE>_*`, session in `e2e/.auth/`; grep the diff for the password; scripts never copied unless a guarded fixture is committed (it is) | 1a.1 |

### Correctness

| # | Finding | Where |
|---|---|---|
| C1 | Table breakpoint reads the unnamed inner container; named literals or `-mx-5` + real threshold; probe 770–810 | §2.3 (named literals), 1b (Members), 2W.1, probe at 790 px |
| C2 | `head` entries `{label, srOnly?}`; `bare` padding; one prop name; `empty` optional; `at` vs `wide`; keep Members' own table in 1b and move to the shared table in Phase 2 | 1b.2, 2W.1 |
| C3 | Drawer: `myPermissions(w, null)`; mirror "can't edit a role you hold" (grants count) and the owner exemption | 3S.1 `heldByMe`, 3W.1, 3W.2 |
| C4 | Expired resend shows "Replaced" | 2S.2, 2S.3 |
| C5 | `truncated` moot with pagination | Removed (2S.2) |
| C6 | Unsaved-guard e2e (time zone dirty → Members click and arrow key → Keep editing restores `?tab=timezone`; `onPick` calls `setActive`) | 1a e2e, 1a.2 |
| C7 | OAuth return tests | 1b e2e |
| C8 | Read-only user can't sign in through `global-setup` | 1a.1 |
| C9 | Source checks name the seven files and check the rule, not variable names | 1a.4, 1b.2 |
| C10 | Admin Table markup recorded as an inline string before the move | 2W.1 |
| C11 | BEFORE shots at 1280 and 768 | 1a.0, §8 |
| C12 | Invitations table "probably needs `wide` (`@4xl`)" | **Rejected**: A3 wants the Invitations table at 1440, where the tab is 840 px (§1.1); `@4xl` = 896 would show cards there. Instead five columns that fit a 768 px tab, like Members (2W.3). |
| C13 | Rebase onto main | Done (header) |
| C14 | `deleteRole` refuses for any invitation status; resend adds rows | 3S.4, Q1 |

### Performance

| # | Finding | Where |
|---|---|---|
| P1 | Member PATCH returns one row; `ownerCount` one count; web replaces the row | 2S.5, 2W.2 |
| P2 | `EmailOutbox @@index([to, createdAt])`; outbox and inviter lookups as Maps | MG3, 2S.4, 2S.2 |
| P3 | Holders: caller's grants once, by name, `count()` totals, narrow selects, fetched on open | 3S.3 |
| P4 | `listProjectPeople`: role ids with `brand.read` first, then `roleId in`, narrow selects | 2S.10 |
| P5 | Members: narrow user select, ceiling 500 with a comment, 500-member fixture in the browser check | 2S.5, 1a.1, Phase 2 browser check |
| P6 | `ResponsiveTable`: `rowKey` when filtering, `useDeferredValue`, `content-visibility:auto`, DOM ceiling | 2W.1, 2W.2. On card `li`s always; on `tr` only if the Phase 2 browser check measures an effect (containment may not apply to table rows). |
| P7 | Notices: reserve height or don't clear before the request | §2.4 (don't clear) |
| P8 | Skeleton rows as tall as real rows | §2.4 (`rowClass`), 1a browser check measures |
| P9 | Label the free items: role `_count` already loaded; `acceptedAt`/`revokedAt`/`grantedAt` already loaded; the Table move has no bundle effect | 3S.1 (`peopleCount` for workspace roles reuses `_count`), 2S.2, 2S.10, 2W.1 (all three cost no extra query or bundle) |

### Maintainability

| # | Finding | Where |
|---|---|---|
| M1 | `LoadedSection` in `settings/shared.tsx`; `Field` in `components/ui/field.tsx`, built when first needed, render-prop; `settings-frame.tsx` holds only `SettingsTab`; say whether `ai-models-tab` and `products-board` move | §2.2, §1.2 (they stay) |
| M2 | Name `AnalyticsDataNotice`; reuse it or build one `ui/notice.tsx` for both | §2.2 `Notice`, 1b.1 |
| M3 | Time's `@container/time` is on the tab root today; describe it accurately | §2.3, 1a.4 |
| M4 | `/connections` stays as it is | §2.2 `SettingsTab`, 1b.2 |
| M5 | `@xl` in the breakpoint list; DESIGN_SYSTEM §10 "Container queries" block; replace stale §7 `DataTable`/`LoadingSkeleton`; every phase updates §7 and HANDOVER | §2.3, 1a done-check, §4 preamble |
| M6 | Admin Table: no shim, `git mv`, edit the four imports, delete `admin/table.tsx` | §2.2, 2W.1 |
| M7 | `confirmVariant` | §2.2, 1a.3 |
| M8 | e2e on the 3900 stack; share the port guard via `e2e/support/` | 1a.1, 1a e2e |
| M9 | i18n not applicable | Phase 6 |
| M10 | §6 relabelled "Owner answers" | §6 |
