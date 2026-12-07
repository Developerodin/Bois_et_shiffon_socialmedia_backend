# Settings redesign (seven tabs, one system): plan

Date: 2026-12-07. Branch `settings-redesign` in both worktrees (`backups/sma-settings/server`, `backups/sma-settings/web`),
from server main `edddabe` and web main `7461eba`.
Scope: web Settings (seven tabs) plus the additive server endpoints and fields the later phases need. Mobile is out of
scope: no mobile change, and every server change is additive so the mobile client (which shares the API) keeps working.
Status: PLAN ONLY, revision 1. Nothing is built. A four-lens review (correctness, security, performance,
maintainability) comes before Task 1 of Phase 1.

Contents: §1 what exists (measured), §2 architecture, §3 Phase 1 in build detail, §4 Phases 2–6 in outline, §5 risks and
failure modes, §6 owner questions with defaults, §7 BEFORE screenshots.

---

## 1. What exists today

### 1.1 Measured (BEFORE run, throwaway stack)

Setup: web `next dev` on 3920 and server on 3921 from these worktrees; fresh DB `sma_settings_1207` on
`sma-testdb:55432`, migrated, `prisma/seed.ts`, then a fixture (6 members incl. one DISABLED and a second Owner, a custom
PROJECT role "Content lead" with real keys, two `BrandMember` grants, invitations in all four states incl. two project
invitations, three connections: Instagram ACTIVE, Facebook Page ERROR, Pinterest ACTIVE, no credentials). Mock AI
(`OPENAI_API_KEY=` empty, `server/ai/provider.ts:75` picks `mock`), egress guard, `devIndicators: false` for the run only.
Headless Chromium, Europe/Paris, signed in as the seed owner. Type caveat: `next/font/google` could not
download Inter through the egress guard (no `.woff2` in `web/.next`), so the pages used the stack's fallback ("Inter"
if installed on this PC, else "Inter Fallback"/system-ui). Metrics are close, but text widths in the shots are not
proof of production wrapping; the AFTER run has the same caveat, so BEFORE/AFTER compare like with like. The DB was dropped and the env files, session state and logs deleted afterwards.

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
- The board's `max-w-7xl` (1280) never binds at any test size. With the assistant docked it binds only above a ~1945 px
  window. A 1400 px cap would first differ above ~2065 px.
- **1280 is narrower than 1024** (680 vs 976 px): the sidebar and assistant dock at `xl`. Any rule keyed to the
  viewport (`md:`, `sm:`) is wrong for this page; layout must follow the tab's own width (container queries).

### 1.2 What the BEFORE shots show (the problems the redesign answers)

- **Roles**: every role prints every permission key as a mono chip (`roles-tab.tsx:113-124`): Owner and Admin are
  4–5 rows of chips each; the page is a wall of keys. The editor is a `max-w-2xl` dialog of checkboxes grouped by the
  raw category string (`role-dialog.tsx:72-77`), no search, no "who is affected", last write wins.
- **Members**: the primary owner sorts last; the actions column is `w-14`, so the crown and the bin stack vertically and
  every row is two buttons tall (1440). Table vs cards switch on the viewport (`md:`), not the tab's width.
- **Invitations**: the Invite button wraps under the long description (1024). Accepted, revoked and expired rows still
  say "expires 12 Dec 2026". No filter, search, resend or copy link after the first dialog.
- **Project access**: workspace owners/admins, project members and pending invites are one undifferentiated list; the
  difference between project access, workspace membership and owners is one sentence.
- **Connections**: "Not set up" providers and connected accounts are interleaved; on a phone each provider is a tall
  stack (description, badge, account box, Disconnect). Providers are in server order, no categories.
- **Languages**: its own `<section>` with `font-semibold` heading (`languages-tab.tsx:45-50`), not `PageSection`'s
  `font-display font-medium`; no Cancel, no unsaved guard, no `SaveRow`.
- **Phone (390)**: the tab strip scrolls sideways with no cue; "Invitations" is cut at "Invita".
- Each list tab repeats the same 10-line "empty and error states are boxes of their own" block (`inCard`) — five copies.

### 1.3 Reusable inventory (web)

| Piece | File | Reuse in the redesign |
|---|---|---|
| `PageSection` | `components/ui/page-section.tsx` | The card for every section. Unchanged. |
| `PageHeader` | `components/ui/page-header.tsx` | Page h1 (sr-only by owner decision 2026-11-27). Unchanged. |
| `EmptyState` | `components/ui/empty-state.tsx` | Empty and forbidden states (outside the card). Unchanged. |
| `StatusBadge` + `lib/status.ts` | `components/ui/status-badge.tsx` | Member, invitation and connection status. Unchanged. |
| `FilterSelect` | `components/ui/filter-select.tsx` | Role / status filters (Phase 2+). Unchanged. |
| `SegmentedRadios` | `components/ui/segmented-radios.tsx` | 2–4 choices only (its documented range), e.g. Roles "Workspace · Project". Not the five-way invitation filter (§4 Phase 2). |
| `Sheet` | `components/ui/sheet.tsx` | Role edit drawer (Phase 3) with a wider `className`; sides already exist. |
| `Table` | `components/admin/table.tsx` | Container-query table/cards. Its outer border makes a card in a card here: extended, not copied (§2.2). |
| `Avatar` | `components/ui/avatar.tsx` | Initials in Members / Project access (Phase 2). |
| `Pagination` | `components/ui/pagination.tsx` | Not needed until a list passes its ceiling (§4). |
| `ConfirmDialog`, `useLoad`, `ListSkeleton`, `LoadError`, `SaveRow`, `useSingleSave`, `selectClass`, `formatDate` | `components/settings/shared.tsx` | **Imported by 66 files outside Settings** (incl. `ui/pagination.tsx`, `shell/unsaved-bar.tsx`). Every export stays where it is with the same signature; changes are additive only. |
| `useUnsavedGuard`, `okToDiscard` | `components/context/unsaved.ts` | Every editor that can hold unsaved work. |
| `UnsavedHost` bar | `components/shell/unsaved-bar.tsx` | Shell-wide; not changed by this work (see Q5). |
| `rememberFocus` | `components/settings/return-focus.ts` | Dialog/drawer focus return; relies on `settings-panel-<tab>` ids. |
| `LanguageSelects` | `components/languages/languages.tsx` | Shared with the first-run `LanguageDialog`; Languages tab keeps it. |
| `ZoneCombobox`, `ZonePreview`, `PostingSlotsSection` | `components/settings/*` | Time & scheduling, rebuilt today; only aligned. |

Not present (to build once, in the phase that first needs it): a shared search field (six ad hoc copies exist:
`agents/drawer/idea-list.tsx:72`, `products/campaigns.tsx:314`, `workflow/product-picker.tsx:86`, …); a list toolbar
(search + filters + count); a tab-level frame. There are already two error components (`settings/shared` `LoadError`,
`ui/load-failed` `LoadFailed`): no third.

### 1.4 Server: what each tab gets today

The facts the plan depends on (read from the routes and services on `edddabe`):

- **Permissions**: `shared/permissions.ts:2-45` (`[key, group, description]`, 32 keys in 17 groups); scope from
  `server/auth/permissions.catalog.ts:15-22`; `GET /api/v1/permissions` → `{permissions:[{key,category,description,scope}]}`.
  Web already has the same list synced in `web/shared` (`check-shared`).
- **Roles**: `GET .../roles` → `{roles:[{id,slug,name,description,isSystem,scope,permissions,memberCount}]}`;
  `memberCount = _count.members + _count.brandMembers` (workspace and project holders summed). PATCH has **no
  concurrency check**; `Role.updatedAt` exists. No "who holds this role" endpoint. Owner/Admin are code-defined (409 on
  edit); other built-ins editable only with `workspace.manage`; nobody can edit a role they hold
  (`workspace-admin.ts:59-66`); nobody can give permissions they lack (`accounts.ts:31-38`).
- **Members**: `GET .../members` → `{members:[{id,userId,name,email,status,role,isPrimaryOwner,joinedAt}], me}`; no
  last-active data anywhere. Primary-owner rules in `workspace-admin.ts:171-240` (unchanged by this work).
- **Invitations**: `GET .../invitations` → all statuses, newest first, **`take: 200`**; status derived
  (`workspace-admin.ts:257`); `invitedBy`, `createdAt`, `expiresAt`, `project`, `emailStatus` present. **No resend
  endpoint** (re-POST revokes and re-issues, `accounts.ts:95-98`). **Copy link exists only at creation**: only
  `tokenHash` is stored, which is correct and stays so.
- **Project access**: `GET .../brands/:b/members` → `{viaWorkspace, people, invitations(pending), roles}`; names/emails
  masked for callers without `project.members.manage`. Grant `createdAt` exists but is not returned.
- **Connections**: `GET .../brands/:b/connections` → `{providers, connections:[{id,provider,displayName,status,lastError,
  tokenExpiresAt,connectedAt,via?}]}`; credentials never in the DTO. **No last-sync / last-used column.** The only sync
  record is Shopify's catalogue (`BrandProfile.catalogSync`).
- **Languages**: `fr` and `en` only (`shared/languages.ts:5`). **Time**: zone and posting slots, done today.
- No pagination or search on any of these lists. Extra queries but no per-row N+1: `listInvitations` matches inviters
  with an in-memory `.find` per row (O(n²) on ≤ 200); PATCH member and POST invitation re-run the full list to return
  one row; `listProjectPeople` loads every workspace member.

---

## 2. Architecture

### 2.1 Principles

1. Keep the visual identity exactly: `PageSection` cards (`rounded-2xl border bg-card shadow-sm`, `px-5`), ink primary
   buttons, `bg-accent` + `--control` outline for chosen items, Inter, `text-xs` floor. No new token, no theme, no shell
   change. (The brief's "restrained purple accents": the built tokens have none by the owner's decision, Q1.)
2. One frame, seven tabs: the tab chooses its content; the frame owns the strip, the panel, the tab container, the
   load/empty/error states, notices and the save row.
3. Layout follows the **tab's width** (container queries on one named container), never the viewport — §1.1.
4. Reuse before building; extend the existing component when it nearly fits; no second copy.
5. Server stays the authority: the UI hides what a role can't do and explains it; every route keeps its own check.

### 2.2 Shared pieces (names and homes)

Repo convention: feature components live in `components/settings/`, generic ones in `components/ui/`; settings
helpers are in `components/settings/shared.tsx`. The plan keeps that.

| Piece | Home | Phase | What it is |
|---|---|---|---|
| `SettingsTabs` | `components/settings/settings-tabs.tsx` (new, extracted from `settings-board.tsx`) | 1 | The tab strip + tabpanel: same ids (`settings-tab-<key>`, `settings-panel-<key>`), same roving tabindex and arrow/Home/End keys, same `?tab=` + `okToDiscard` logic stays in the board. Adds: scroll the chosen tab into view, and an edge fade when the strip overflows. |
| `SettingsTab` | `components/settings/settings-frame.tsx` (new) | 1 | A tab's root: `@container/settings flex min-w-0 flex-col gap-5`, optional `intro` line (`max-w-prose text-sm text-muted-foreground`, the Time tab's line moves here), optional `notice` slot above the cards. |
| `LoadedSection` | `components/settings/settings-frame.tsx` | 1 | Replaces the five `inCard` copies: takes a `Load<T>` plus `PageSection` props and `empty`/`forbidden` descriptors; renders the skeleton or the ready body **inside** the card, and `EmptyState`/`LoadError` **outside** it under a header-only card (DESIGN_SYSTEM §4 "never a card in a card"). Keeps each section's id. |
| `SettingsNotice` | `components/settings/settings-frame.tsx` | 1 | The ok/error line with optional dismiss, from the Connections banner (role `status`/`alert`, icon + text, never colour alone). Members, Project access and Connections use it instead of three local versions. |
| `Field` | `components/settings/settings-frame.tsx` | 1 | Label + control + optional hint/error with `aria-describedby`; the `flex flex-col gap-1.5 text-sm` + muted label span repeated in five forms. |
| `ConfirmDialog` `tone` | `components/settings/shared.tsx` (additive prop) | 1 | `tone?: "destructive" \| "default"` (default `"destructive"`, today's look). "Hand over" ownership is not destructive and gets the ink button. |
| `SaveRow`, `useSingleSave` | `components/settings/shared.tsx` (unchanged) | 1 (Time already), 5 (Languages) | The one save row: Save, Cancel when dirty, the "why off" line linked by `aria-describedby`, the saved/failed note. |
| `Table` → `ResponsiveTable` | move `components/admin/table.tsx` to `components/ui/responsive-table.tsx`; `components/admin/table.tsx` re-exports `Table` so admin callers don't change | 1 (Members only) | Adds optional `bare` (no outer border/radius; rows run edge to edge with `-mx-5`, for use inside a `PageSection`), `rowKey`, `columnClass` (widths), and `cardTitle` (custom card head) — all optional, admin output unchanged. Breakpoint picked by the caller (`at="@2xl"`), default unchanged. |
| `SearchField` | `components/ui/search-field.tsx` (new) | 2 | `type="search"` `Input` with the leading `Search` icon, `aria-label`, `maxLength`, clear on Esc. The six ad hoc copies can move to it later (not in this work). |
| `ListToolbar` | `components/settings/settings-frame.tsx` | 2 | Search + filters (`FilterSelect`) + "N of M" count in one wrapping row; a "No matches" line with "Clear filters" (the Calendar pattern, DESIGN_SYSTEM §11). |
| `PermissionGroups` | `components/settings/permission-groups.tsx` | 3 | The grouped, searchable permission view; read mode (summary) and edit mode (checkboxes) share it. |
| `RoleDrawer` | `components/settings/role-drawer.tsx` (replaces `role-dialog.tsx`) | 3 | `Sheet` side right, `sm:max-w-xl`, full screen below `sm`. |

### 2.3 Width and breakpoint rules

- **Board cap: keep `max-w-7xl` (1280 px)**, `mx-auto`, as set by the owner this morning. Justification from §1.1: the
  cap does not bind at any test size; 1400 px (`max-w-[87.5rem]`) would first make a difference above a ~2065 px
  window with the assistant docked, would add the only arbitrary max width in the app, and would make Settings differ
  from Connections, Library, Photoshoot and Reels (all `max-w-7xl`, DESIGN_SYSTEM §4 "dashboards `max-w-7xl`"). If the
  owner wants 1400 it is one class (Q2).
- **Tables and lists** take the full width of the tab (no inner cap).
- **Forms**: field blocks cap at `max-w-xl` (576 px; a single select or email field never stretches across 1000 px);
  inline forms (email + role + button) lay out in one row from `@2xl/settings` and stack below; prose `max-w-prose`.
- **Container**: one named container on each tab root, `@container/settings`. Steps used:
  - `@md` (448): two-up chips/fields; below it everything is one column (390 phone = 358 px board).
  - `@2xl` (672): tables of ≤ 3 columns instead of cards; inline forms (email + role + button) in one row.
  - `@3xl` (768): tables of 4+ columns (Members, Invitations) instead of cards. The container is the tab root (= the
    board width): 840 at 1440, 976 at 1024 and 1058 at 1722 show the table with ≥ 70 px margin; 1280 (680) and 768
    (720) show cards. A 672 step would put the Members table at 1280 with 8 px to spare, which is no rule.
  - `@4xl` (896): side-by-side panes (Roles list + summary).
- **Time & scheduling** keeps `@container/time` and its `xl:` gate (owner 2026-12-07). Two `@container/<name>` classes
  on one element don't combine (one name wins), so the nesting is fixed: `@container/settings` on the tab root
  (`SettingsTab`), `@container/time` on the Time tab's own inner div that holds the grid, as now. Both are as wide as
  the tab, so the `@4xl/time` rule reads the same width as before.
- **Tab strip**: one row, scrolls sideways with a fade on the overflowing edge; the chosen tab scrolls into view on load
  and on change. A phone gets the same strip (Q3).

### 2.4 Cross-cutting behaviour

- **Save/Cancel/Saved**: a section with editable fields uses `useSingleSave` + `SaveRow` + `useUnsavedGuard(label, save,
  discard)`. Cancel appears only when dirty. "Saved." note is `role="status"`, failures `role="alert"`. Immediate actions
  (role select in a row, remove, revoke) don't go through the guard: they act at once with a toast (Undo where it exists).
- **Disabled buttons explain why**: visible muted `text-xs` reason linked by `aria-describedby` (DESIGN_SYSTEM §4), never
  `title` alone. Read-only roles see values as text, not disabled controls, plus one "Ask … to change these" line.
- **Permission-aware**: tab visibility stays in `TABS[].needs`; each action reads `can`; the server check is unchanged.
- **Confirmations**: `ConfirmDialog` only; title is a question naming the thing ("Remove Marc Leroy from this
  project?"), description states the effect, confirm label is the verb; destructive tone for loss of access/data.
- **No whole-board refetch**: each tab reloads only its own `useLoad`; the board's `roles` load reloads only when a tab
  changed role membership (as today). Phase 2–4 writes update the one row from the response where the response carries it.

---

## 3. Phase 1: the shared frame (build detail)

Goal: all seven tabs on the frame, **no behaviour change** (same requests, same permissions, same actions, same copy
except where a heading or layout moves). Visual changes are allowed and listed per tab.

### Task 1.1 `SettingsTabs` (extract, then improve)

Files: new `web/components/settings/settings-tabs.tsx`; `settings-board.tsx` (use it).
- Move the strip + panel JSX and `onTabKey`/`focusNext` into `SettingsTabs({ tabs, current, onPick, children })`.
  The URL/`okToDiscard` effect stays in the board (it owns `?tab=`).
- Keep ids, roles, `aria-controls`, `aria-labelledby`, `tabIndex` exactly.
- Add: `useLayoutEffect` → `tabRefs[current].scrollIntoView({ block: "nearest", inline: "nearest" })` (no smooth
  scroll under reduced motion); an edge fade via `mask-image` toggled by a `scroll` listener + `ResizeObserver` (state
  `fadeLeft/fadeRight`). No new dependency.
- Verify: unit (static render: ids, `aria-selected`, one `tabIndex=0`); e2e: at 390 the chosen "Invitations" tab is
  fully visible after load.

### Task 1.2 `settings-frame.tsx`: `SettingsTab`, `LoadedSection`, `SettingsNotice`, `Field`

- `SettingsTab({ intro?, notice?, className?, children })`.
- `LoadedSection<T>({ id, title, description?, actions?, state, onRetry, loadingLabel, empty?: { when(data), icon,
  title, description, action? }, forbidden: { icon, title, description }, children(data) })`.
  - loading → `PageSection` + `ListSkeleton` inside; ready (non-empty) → `PageSection` + `children(data)` with the
    `pb-0` list inset; forbidden/error/empty → header-only `PageSection` + the box below it.
  - The ready branch is the only one that calls `children`, so tabs stop writing `state.kind === "ready" ? …`.
- `SettingsNotice({ tone: "ok" | "error", onDismiss?, children })`: the Connections banner markup moved here.
- `Field({ label, hint?, error?, children })` with generated ids wired to the child via `aria-describedby`.
- Verify: `tests/settings-frame.test.ts` (static render with `renderToStaticMarkup`, the house pattern of
  `unsaved-bar.test.ts`): each `Load` kind renders the right structure; empty/error are **not** inside the `section`;
  section id `<id>-h` present in every branch; notice roles; field `aria-describedby`.

### Task 1.3 `ConfirmDialog` tone (additive)

`components/settings/shared.tsx`: `tone?: "destructive" | "default"`, default `"destructive"`. No caller changes except
Members' hand-over (Task 1.6). Verify: existing tests still pass; one static-render case per tone.

### Task 1.4 `ResponsiveTable` (move + additive props)

- `git mv components/admin/table.tsx components/ui/responsive-table.tsx`; new `components/admin/table.tsx` =
  `export { Table } from "@/components/ui/responsive-table";` (admin imports unchanged).
- Add optional `bare`, `at` ("@md" | "@2xl" | "@3xl" | "@4xl", literal class lookup so Tailwind sees them; default = today's
  rule), `columnClass?: string[]`, `rowKey?: (i) => string`, `rowLabel?: (i) => string` (the card's `aria-label`).
- Admin output must be byte-identical with no new props: a snapshot test renders the admin `Table` before/after.
- Verify: `tests/responsive-table.test.ts` (default classes unchanged; `bare` drops border/radius; `at` picks the pair).

### Task 1.5 Migrate the tabs (one commit each, no behaviour change)

For each tab: wrap in `SettingsTab`, replace the `inCard` block with `LoadedSection`, replace local status lines with
`SettingsNotice`, label+control pairs with `Field`. Keep every request, handler, permission read and string.

| Tab | File | Visual change only |
|---|---|---|
| Project access | `project-access-tab.tsx` | Invite form in one row from `@2xl/settings`, stacked below (was viewport `sm:`); inline form row capped at `max-w-3xl` (three controls side by side). Status line → `SettingsNotice` (link input kept). |
| Members | `members-tab.tsx` | `ResponsiveTable bare at="@3xl"` replaces the hand-written table + `md:` card list; actions column `w-24` with the two icon buttons in one row; role column `w-44`. Hand-over confirm gets `tone="default"`. Row order unchanged in Phase 1 (primary-owner-first is Phase 2). |
| Roles | `roles-tab.tsx` | `LoadedSection` only. Chips stay until Phase 3 (no half-redesign). |
| Invitations | `invitations-tab.tsx` | `LoadedSection`; the Invite button sits on the title line (the action no longer wraps under the description: description moves into the body like the Time cards, DESIGN_SYSTEM §4). |
| Connections | `connections-tab.tsx` | `LoadedSection` + `SettingsNotice` for the banner (same text and roles). Row layout switches at `@xl/settings` instead of viewport `sm:`. Also renders on `/connections` (`app/(shell)/connections/page.tsx`): that page wraps it in `SettingsTab` too, nothing else changes there. |
| Languages | `languages-tab.tsx` | Its own `<section>` becomes `PageSection id="languages"` (heading weight now matches every other card); fields in a `max-w-xl` block; loading/error via the frame. No guard/Cancel yet (Phase 5). |
| Time & scheduling | `time-zone-tab.tsx` | Intro line moves to `SettingsTab intro`; `@container/time` and the `xl:@4xl/time` grid kept exactly; `e2e/time-layout.spec.ts` must pass unchanged. |

### Task 1.6 Board

`settings-board.tsx`: use `SettingsTabs`; keep `max-w-7xl`; keep `TABS`, `needs`, the brand-only list, `?tab=` and the
`okToDiscard` effect untouched. Root forbidden/loading/error through the same frame components.

### Task 1.7 Docs

`docs/DESIGN_SYSTEM.md` §4 (settings board, frame, width rules), §7 (new rows: `SettingsTabs`, `SettingsTab`,
`LoadedSection`, `SettingsNotice`, `Field`, `ResponsiveTable`), and a `HANDOVER.md` entry.

### Phase 1 tests

- Unit (vitest, node env, static render): `settings-frame.test.ts`, `responsive-table.test.ts`, `settings-tabs.test.ts`,
  `confirm-dialog-tone.test.ts`; extend `uiux-b3-settings.test.ts` with source checks: no tab file contains the
  `inCard` pattern; `languages-tab.tsx` has no `font-semibold` heading; every tab file renders inside `SettingsTab`.
- Existing that must stay green: `uiux-b3-settings`, `role-undo`, `settings-format-date`, `posting-slots`,
  `zone-section`, `unsaved`, `unsaved-bar`, `connect-return`, `shared-helpers`, `pagination`-dependent tests, and
  `e2e/time-layout.spec.ts` + `e2e/time-scheduling.spec.ts`. Those two skip unless the web app is on **port 3900**, so
  they run on their own throwaway stack (web 3900 / server 3901, fresh DB, `-c playwright.t2.config.ts`,
  `E2E_ROLES=owner,viewer`, `E2E_TIME_BASE` set), and the run must report **zero skipped**; a skip is not a pass.
- `npm run typecheck`, `npm run lint`, `npm test` in web. No `next build` while a dev server runs.

### Phase 1 browser check (throwaway stack)

Same recipe as §1.1: web 3920 / server 3921, fresh `sma_settings_<date>` DB on `sma-testdb:55432` with the same fixture
(`backups/sma-settings/scripts/fixture.ts`, guarded to that DB name), mock AI, egress guard, `devIndicators:false` for
the run only. New read-only spec `e2e/settings-layout.spec.ts` (port-3920 skip guard like `time-layout.spec.ts`):

- Fixture addition for the read-only check: a user with a known throwaway password, holding a **custom workspace role**
  "Read only" with `members.read`, `roles.read`, `brand.read` and `inbox.read` (one `CONNECTIONS_READ` key) and nothing
  else. (The built-in `member` role holds no permissions, so a Member sees none of these tabs; the fixture's other users
  have no password.)
- Sizes: 1722×900, 1440×900, 1280×800, 1024×768, 768×1024, 390×844 — all seven tabs, owner; Members, Roles,
  Connections, Project access, Languages and Time also as "Read only" (no edit controls, the ask-line shown).
- Assertions per size and tab: no sideways overflow; the chosen tab fully inside the strip; every `PageSection` within
  the board; Members is a table at ≥ 768 px tab width and cards below; empty/error boxes are not inside a `section`;
  `#settings-panel-<tab>` and each `<id>-h` exist; Time's two-column rule unchanged (two columns only at 1722).
- AFTER screenshots `after-<tab>-<w>x<h>.png` beside the BEFORE ones; side-by-side review before merge.
- Keyboard pass at 1440: Tab/arrow through the strip, open and close each dialog, focus returns (`rememberFocus`).

---

## 4. Phases 2–6 (outline)

Each phase: plan revision → four-lens review → build on its own branch from main after the previous merge → tests →
throwaway-stack browser check at the six sizes → review → merge. Server changes are additive (new optional fields,
new endpoints, new optional request fields); no new permission names; mobile untouched.

### Phase 2: Project access, Members, Invitations

Web:
- **Project access**: compact invite form (email + role + Add, one row from `@2xl`); one list in three labelled groups —
  "Invited to this project" (grants), "Pending invitations", "Through the workspace" (owners/admins, read-only, "every
  project"); `SearchField` + role `FilterSelect` over the loaded list; role change in place; remove/revoke with
  `ConfirmDialog`. A short explainer block (three lines): project access vs workspace membership vs owners.
- **Members**: directory via `ResponsiveTable`: `Avatar` initials, name + email, status, role, joined, actions. Primary
  owner first, marked "Primary owner" (badge + crown, text not colour), no role select or remove on that row; hand-over
  only for the primary owner (rules unchanged). Search (name/email) + role and status filters, client-side.
- **Invitations**: management table: email, scope ("Workspace" or the project name), role, invited by, sent, expires
  (only for Pending; Accepted/Revoked/Expired show the date it happened where known, else "—"), status. A `FilterSelect`
  status filter (All · Pending · Accepted · Expired · Revoked, counts in the labels; five pills with counts do not fit 358 px); search; actions per status: Pending → Resend, Revoke;
  Expired → Resend; others none. Copy link: in the create and resend result only (the link is not stored, by design).
  Empty state per filter ("No expired invitations").

Server (additive):
- `POST /api/v1/workspaces/:w/invitations/:id/resend` (`invitations.manage`): in one transaction revoke the old row and
  create a new one with the same email/role/brand, fresh token and 7-day expiry; send the email through the outbox;
  return `{ invitation, inviteUrl, emailDelivery }` (the shape `POST invitations` returns). Refuse (409) when the
  invitation is accepted, or when `assertCanGive` fails for the current user (same rule as creating). Same for project
  invitations under `/brands/:b/invitations/:id/resend` with `project.members.manage`.
- `GET invitations`: add `acceptedAt`, `revokedAt` (nullable) so the table can show "Accepted 28 Nov"; replace the
  per-row `.find` with a `Map` (O(n)). Keep `take: 200` and add `truncated: boolean` so the UI can say "Showing the
  latest 200".
- `GET brands/:b/members`: add `grantedAt` (= `BrandMember.createdAt`) to `people[]` for managers only.
- Optional perf: `PATCH member` returns the one member without re-listing (`listMembers` filtered by id).

Ceilings (documented in code where the shortcut lives): client-side search/filter is fine to a few hundred rows
(members and grants are unbounded but small in practice; invitations are capped at 200). Upgrade path: `?q=&status=`
server params + `Pagination`.

Owner questions: Q6 (last active), Q7 (resend replaces the link), Q8 (who may resend).

### Phase 3: Roles (biggest change)

Web:
- **Role cards** in two groups, "Workspace roles" and "Project roles"; each card: name, System/Custom tag, purpose
  (description), member count split ("2 in the workspace · 3 on projects"), and a permission **summary** per module:
  "Content: create, approve, download · Publishing: none · …" — modules with all keys say "All", none say nothing; Owner
  says "Everything, always" and has no edit. No chip wall.
- Expand a card → `PermissionGroups` read mode: modules with key description, collapsible (`<details>` or a disclosure
  button with `aria-expanded`), and "Show permission keys" toggle for admins who want the raw key (mono, `text-xs`).
- **Edit drawer** (`RoleDrawer`, `Sheet` right, `sm:max-w-xl`): name, description, scope (new roles only), permission
  search, modules with a module-level "all/none" checkbox (tri-state, `aria-checked="mixed"`), count selected; keys a
  project role can't hold are not shown; keys the editor can't give are shown disabled with the reason ("You don't have
  this permission yourself") — the server's `assertCanGive` rule made visible.
- **Before saving**: "Who is affected" — N people in the workspace and M project grants, with names (from the holders
  endpoint), and a diff (added / removed permissions by module). Save stays in the drawer; `useUnsavedGuard` while dirty.
- **Concurrent edits**: the drawer sends the `updatedAt` it opened with; a 409 `role.stale` shows "Someone changed this
  role while you were editing" with the current permissions, and "Review their version" / "Overwrite with mine".
- Module labels and order: a web map keyed by the catalogue's `category` (`members` → "People", `content` → "Content",
  …) with a unit test that every category in `@/shared` permissions has a label (so a new key can't land unlabelled).

Server (additive):
- `GET roles`: add `updatedAt`, `workspaceMemberCount`, `projectMemberCount` (keep `memberCount`).
- `PATCH roles/:id`: optional `expectedUpdatedAt` (ISO). When present, the update is `updateMany({ where: { id,
  updatedAt: expected } })`; zero rows → 409 problem `code: "role.stale"` with the current role DTO. Absent (mobile,
  old web) → today's behaviour.
- `GET roles/:id/holders` (`roles.read` **and** `members.read`, both existing keys): `{ workspace: [{ memberId, name,
  email }], project: [{ grantId, brandId, brandName, name, email }], total }`, `take: 50` per group. Emails follow the
  members list rule (callers with `members.read` already see them there).
- Optional: PATCH returns the role DTO (with `rolePermissions`) instead of the raw row; a **new** field set, keep the
  raw fields for compatibility.

Owner questions: Q9 (permission dependencies), Q10 (built-in role editing), Q11 (stale-edit default).

### Phase 4: Connections

Web:
- Group by category (only providers the server lists, `META_ADS` only with the `ads` flag, as today): **Publishing**
  (Instagram, Facebook Pages, Threads, Pinterest, YouTube), **Community** (Reddit), **Reviews & local** (Google Business
  Profile), **Insights & ads** (Google Analytics/Search Console, Meta Ads), **Store** (Shopify). Map lives in web next to
  `PURPOSE` (one place).
- Compact row per account: provider icon, account name, capability line (from `PURPOSE`), status (`StatusBadge`
  + icon), "Connected 18 Oct" or "Login expires 12 Feb" (from `tokenExpiresAt`) or "Products synced 2 h ago" (Shopify),
  actions Connect / Reconnect / Disconnect. Providers not set up on the server collapse into one muted line per group
  ("Not available on this platform: Threads, YouTube") instead of a full row each.
- Tokens never shown (unchanged); add a server test that the DTO keys are exactly the whitelist.
- `/connections` page uses the same component (as today).

Server (additive):
- `GET connections`: add `updatedAt` (status-change time) and, for SHOPIFY rows, `lastSyncAt` from
  `BrandProfile.catalogSync` (one extra read per request, not per row).
- No `lastUsedAt` column in this work (Q12).

### Phase 5: Languages and Time & scheduling

- **Languages**: `useSingleSave` + `SaveRow` ("Save languages", Cancel when dirty, why-off line) + `useUnsavedGuard`
  ("the languages"). Keep `LanguageSelects` (shared with the first-run dialog). **No searchable selector**: the list is
  two languages (`CONTENT_LANGUAGES = ["fr","en"]`); revisit at ~10 (Q13). Also fix today's quirk: an unset language
  shows English/French and Save is enabled before any change — show "Not chosen" and keep Save off until a pick.
- **Time & scheduling**: only align: `SettingsTab intro`, `Field`, the shared notice. Layout rules from today stay.
- No server change.

### Phase 6: Consistency, accessibility, responsive testing

- `e2e/settings-layout.spec.ts` extended to every tab state at 1722, 1440, 1280, 1024, 768, 390 (owner + read-only role),
  plus 200% zoom at 1280 and reduced motion.
- Keyboard and screen-reader pass: strip, tables (`scope="col"`), drawers (focus trap, Esc, return focus), live regions
  (one per tab), disabled reasons linked.
- Copy pass: headings, confirm titles, empty states in one voice.
- DESIGN_SYSTEM.md and HANDOVER.md final update.

---

## 5. Risks and failure modes

| # | Risk | What happens | Handling |
|---|---|---|---|
| R1 | `settings/shared.tsx` is imported by 66 files outside Settings | A signature change breaks unrelated pages | Additive only (new optional props, new exports in a new file); typecheck is the gate. |
| R2 | RBAC: UI shows an action the server refuses | A button that 403s or 409s | UI reads `can` from `my-permissions` (workspace ∪ brand); the server check is untouched; refusals show the server's message in the notice. Read-only role in the e2e. |
| R3 | RBAC: role editor hides a refusal reason | Owner can't tell why a key won't save | Phase 3 shows `assertCanGive` and "can't edit a role you hold" as visible reasons before Save. |
| R4 | Deep links `?tab=` | Old links (`?tab=connections` from OAuth, sidebar agent links) stop working | Keys unchanged; unknown/hidden key → first visible tab (today's rule); OAuth `connected`/`connectError` params still read by the page; test the callback path. |
| R5 | Unsaved guard | A tab switch or link loses a draft; or the guard fires twice | Board's `okToDiscard` effect unchanged; every editor registers `useUnsavedGuard` once; Phase 3 drawer registers while open. Tested: switch tab with a dirty Time zone and a dirty role drawer. |
| R6 | Container names (Time) | Two names on one element: one wins, `@4xl/time` stops matching | `settings` on the tab root, `time` on the inner div (§2.3); `time-layout.spec.ts` run on its 3900 stack with zero skips. |
| R7 | `ResponsiveTable` renders rows twice (table + cards) | Duplicate interactive controls in the DOM | One form is `display:none` (out of the a11y tree), as in admin today; ids inside rows must not be static (`useId` per row). |
| R8 | Concurrent role edits (Phase 3) | Last write wins silently today | `expectedUpdatedAt` + 409; old clients unaffected. A role deleted while open → 404 → "This role was deleted". |
| R9 | Resend (Phase 2) | Old link dies; double click sends two emails; partial failure leaves no valid invite | One transaction (revoke + create); button busy while in flight (`useSingleSave` pattern); email via outbox after commit; refused for accepted invites. |
| R10 | Client-side search over capped lists | Invitations past 200 are invisible to search | `truncated` flag shown as text; server params are the upgrade path (§4 Phase 2). |
| R11 | Holders endpoint leaks emails | A `roles.read`-only user sees emails | Requires `roles.read` and `members.read`; project-grant emails follow `project.members.manage` masking. |
| R12 | Connections shared with `/connections` | A Settings-only change breaks the page | Same component; e2e covers both routes. |
| R13 | Phone (web) | Strip unreadable; tables overflow | Container-query cards below `@3xl` (4+ columns) or `@2xl` (≤ 3); strip scroll-into-view + fade; 390 in every check. Mobile app untouched. |
| R14 | Brand-scoped tabs with no brand open | Tabs vanish | Unchanged rule (project, connections, languages, time need a brand). |
| R15 | Owner/Admin roles are code-defined | Edit UI suggests they can change | No edit affordance; "Everything, always" summary. |
| R16 | Performance | Whole board refetches after each action | Tab-local reloads; Phase 2–4 update one row from write responses; roles reload only when membership changed (today). |

---

## 6. Owner questions (each with the default the build uses if unanswered)

- **Q1 Purple accents.** The brief says "restrained purple accents"; DESIGN_SYSTEM §2 records the owner's choice of
  ink, no purple. *Default: keep the built tokens (no purple).*
- **Q2 Board width.** `max-w-7xl` (1280) or ~1400. *Default: `max-w-7xl`* — measured, it never binds below a ~1945 px
  window; 1400 differs only above ~2065 px (§2.3).
- **Q3 Phone tab navigation.** Keep the scrolling strip (with scroll-into-view and fade) or a select on phones. *Default:
  keep the strip.*
- **Q4 Phase 1 visual changes.** Phase 1 changes layout only (Members table by tab width, Invite button placement,
  Languages heading). OK to ship those before the per-tab phases? *Default: yes.*
- **Q5 Unsaved bar width.** The shell's bar is `max-w-5xl` while Settings is `max-w-7xl`. *Default: leave it (shell-wide,
  outside this work); note for a later shell pass.*
- **Q6 Last active.** Not stored anywhere. Add a `lastSeenAt` (migration + write on session use)? *Default: no; Members
  shows Joined only.*
- **Q7 Resend.** Resending replaces the old link (the old one stops working). *Default: yes, and the dialog says so.*
- **Q8 Who may resend/revoke project invitations from the Invitations tab.** *Default: `invitations.manage` (workspace
  list) or `project.members.manage` (Project access), same as revoke today.*
- **Q9 Permission dependencies.** Should ticking `members.manage` tick `members.read` (and similar)? The server has no
  such rule. *Default: no automatic ticking; show a hint "usually with members.read".*
- **Q10 Built-in roles.** Owners can already change built-in non-owner/admin roles. Keep that in the new drawer?
  *Default: yes, with a "Built-in" note and a "Reset to default" only if asked later.*
- **Q11 Stale role edit.** On 409, default action. *Default: show their version; overwrite only by an explicit click.*
- **Q12 Connection "last sync".** Only Shopify has one. Add `lastUsedAt` to `IntegrationConnection` (migration, written
  by publish/insight jobs)? *Default: no; show connected date, login expiry, and Shopify's last sync.*
- **Q13 Languages selector.** Two languages today. *Default: keep the two selects; a searchable picker when the list
  reaches ~10.*
- **Q14 Members sort.** *Default: primary owner first, then Owners, Admins, others; by name within.*

---

## 7. BEFORE screenshots

`C:\Users\INTEL\Desktop\Social Media Agent\backups\sma-settings\screens\before-<tab>-<w>x<h>.png`, tabs `project`,
`members`, `roles`, `invitations`, `connections`, `languages`, `timezone` at 1722×900, 1440×900, 1024×768 and 390×844
(28 files, full page). The fixture and shot scripts are kept in `backups/sma-settings/scripts/` for the AFTER run.
