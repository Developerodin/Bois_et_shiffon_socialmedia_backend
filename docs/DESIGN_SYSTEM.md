# Design System — Multi-Brand AI CMO Platform

Neutral platform chrome; **per-brand** accent may come from brand photography and optional `BrandProfile` theme tokens later. **shadcn/ui** + Tailwind CSS. Do not copy Okara or Scalio branding. B&C seed uses warm editorial tokens below as **one brand’s** preview—not global product skin.

---

## 1. Principles

- **Editorial hierarchy:** Content and imagery lead; chrome stays quiet
- **Restraint:** Neutral surfaces, one accent, generous whitespace
- **Status clarity:** Workflow states (draft, in review, approved, published, failed) always visible
- **Accessibility:** WCAG 2.2 AA contrast for text; focus rings; keyboard paths for dialogs and tables

---

## 2. Color tokens (CSS variables)

Source of truth: `apps/web/app/globals.css` (hex, light mode only). The values below are as built.

| Token | Value | Usage |
|-------|-------|--------|
| `--background` | `#f7f6f4` | Page background behind panels (warm off-white) |
| `--foreground` | `#1c1917` | Primary text (ink) |
| `--card` / `--popover` | `#ffffff` | Cards, panels, sidebar, top bar, menus and popovers |
| `--muted` / `--secondary` | `#f1efec` | Secondary surfaces, loading placeholders, disabled buttons |
| `--muted-foreground` | `#5f5a54` | Meta text |
| `--border` / `--input` | `#e0dcd6` | Card outlines, dividers, input borders |
| `--control` | `#8a857e` | The outline that marks a chosen tab, nav item or chip (3.6:1) |
| `--disabled` | `#67625c` | Disabled control text |
| `--primary` / `--primary-strong` | `#1c1917` | Actions, active nav: ink, the one accent is the darkest neutral, no purple (owner) |
| `--primary-foreground` | `#ffffff` | Text on primary buttons |
| `--accent` / `--accent-foreground` | `#ebe8e3` / `#1c1917` | Selected rows, chosen tabs and chips (with the `--control` outline), icon tiles |
| `--ring` | `#1c1917` | Focus rings |
| `--destructive` | `#b42318` | Errors, reject |
| `--success` | `#1a7f4b` | Approved, healthy |
| `--warning` | `#9a5b00` | Warnings |
| `--success-ink` | `#146b3e` | Status text on tints (success badges); passes 4.5:1 on the tint |
| `--warning-ink` | `#8a5100` | Status text on tints (warning badges); passes 4.5:1 on the tint |
| `--status-info` | `#4f5f76` | The info status hue (awaiting approval, scheduled): a dot, a card edge, or a tinted pill's text |

**Brand note:** In brand-scoped views, product/hero imagery carries color; platform chrome stays neutral so any onboarded brand’s assets dominate.

---

## 3. Typography

| Role | Font stack | Size / line |
|------|------------|-------------|
| Display (`.font-display`) | `Inter` | `text-2xl` page greetings, `text-lg` panel titles |
| Page title (`PageHeader`) | `Inter` | `text-3xl font-medium` |
| UI / body | `Inter`, system-ui | `text-sm` base, `leading-relaxed` |
| Mono / data | `JetBrains Mono` | SKUs, ids, metrics |

Loaded via `next/font` in `app/layout.tsx`.

**Text floor:** `text-xs` (12 px) is the smallest visible text; no `text-[11px]` or smaller.

---

## 4. Spacing & layout

- Base unit: 4px (`space-1`); radius token `--radius: 1rem` (`rounded-2xl` for cards and controls)
- Shell: sidebar `232px` docked from `xl` (below that it opens in a sheet from the top bar's Menu button, which closes itself if the window grows past `xl`), top bar `72px` (`h-18`), assistant panel docked on the right from `xl` (see §10)
- **Languages** (`components/languages/languages.tsx`): `LanguageSelects` (team working language + post language, used by Settings → Languages and the run dialog), `LanguageDialog` (asked once before a first run; mounted in the shell next to the paywall dialog), `TranslateToggle` (ghost "Translate" button; while shown, "Machine translation" + "Show original").
- **Assistant panel** (`components/shell/assistant-panel.tsx`): a card (`rounded-2xl border bg-card shadow-sm`) set `12px` off the edges; docked it sits under the top bar, which spans the page and the panel, so its controls reach the right edge. Docked column: `xl:w-80 2xl:w-96` (`COLUMN_W`, applied only when docked and not expanded). Below `xl`, and on pages that don't dock it (`undocksAssistant`), it is a drawer opened from the top bar: full screen below `sm` (no inset, no card border or radius), `w-96` from `sm`. Expanded: `w-[min(56rem,100vw)]` over the scrim, conversation in a `max-w-3xl` column; a spacer with `COLUMN_W` keeps the docked column's place. As an overlay (drawer, phone sheet or expanded) Tab and Shift+Tab cycle inside it; Escape closes it and focus returns to the toggle. Its title truncates with a `title` tooltip rather than wrapping; header buttons are `size-9`, `pointer-coarse:size-11`.
- Non-Overview pages: `p-4 sm:p-6` inside the main area (top bar `sm:px-6` to match), `gap-5` between page blocks, document cards `p-5 sm:p-6`
- **`PageSection`** (`components/ui/page-section.tsx`) is the section card on those pages: `rounded-2xl border border-border bg-card shadow-sm`, `px-5` inset, `text-lg` title, optional description and actions; lists inside run edge to edge. A header-only section (no children) sits above an `EmptyState` or error shown outside the card, never a card in a card. The admin console alone uses its own flat (no card) `Section` (`components/admin/ui.tsx`).
- **Overview panels** (`components/workspace/panel-layout.tsx`): each panel is a card (`rounded-2xl border bg-card shadow-sm`) on `--background`, `12px` (`gap-3` / `p-3`) between cards. The gap between columns is the resize handle; its line shows only on hover or focus. A column whose panels are all collapsed shrinks to `15rem`.
- **Inside a panel:** one inset for everything, `px-5`. Sections are separated by spacing (`py-4`), not divider lines; list rows that need edge-to-edge hover use `-mx-2 px-2`.
- Icon tiles: agent and task icons sit on `bg-accent` tiles (`size-8 rounded-lg` in rows, `size-12 rounded-xl` in the agent grid).
- **Touch size:** controls reach 44 px on touch screens through `Button` itself (`size="sm"` gets `pointer-coarse:h-11`, `size="icon"` gets `pointer-coarse:size-11`); do not add per-site `pointer-coarse:` classes to a `Button`. Raw `<button>`/`<select>` elements add their own `pointer-coarse:` size. Menu items (`DropdownMenuItem`, checkbox and radio items) get `pointer-coarse:min-h-11` in `components/ui/dropdown-menu.tsx`. Sidebar rows are shorter with a mouse (`h-10` nav, `h-11` agents) and keep `pointer-coarse:h-12` / `h-[52px]`. `rounded-xl` (12 px) is for boxes inside `rounded-2xl` cards.
- **Disabled buttons:** a disabled button never shows its tooltip, so give the reason as visible text (a muted `text-xs` line) and link it with `aria-describedby`; never `title` alone.
- Max content width for reading: `max-w-3xl` (brief editor); dashboards `max-w-7xl`
- **Settings board** (`components/settings/settings-board.tsx`): `mx-auto max-w-7xl`, so every tab fills the space beside the docked assistant up to 1280 px. **Time & scheduling** (`time-zone-tab.tsx`): the tab is a named container (`@container/time`); its two cards sit side by side only at `xl:@4xl/time:grid-cols-2` (tab ≥ 896 px AND an `xl` viewport, where the assistant docks), else they stack (1024×768 stacks). Inside the zone card the search and preview split at `@3xl`; the schedule's days and time share one wrapping row. Card descriptions sit in the body (`pt-1`, `mb-3`) so the title and status badge keep one line; long text gets `max-w-prose`.

---

## 5. Elevation & borders

- Cards: `border border-border shadow-sm` (no heavy shadows)
- Modals: `shadow-lg`
- Focus: `ring-2 ring-primary ring-offset-2`

---

## 6. shadcn/ui components (install order)

1. `button`, `input`, `label`, `textarea`
2. `dialog`, `dropdown-menu`, `select`
3. `table`, `badge`, `tabs`
4. `calendar` (date picker for Screen 7)
5. `toast` / sonner for feedback
6. `sheet` for mobile nav

Customize via CSS variables above in `components.json`.

### Toast (built: `web/components/ui/toast.tsx`, not shadcn/sonner)

A small own component for "something finished while you were elsewhere", mounted once in the shell. Used by the agent watcher and the Overview peek.

- **Placement:** stacked bottom-right, `max-w-sm`, full width on a phone, above the home bar (`env(safe-area-inset-bottom)`), `z-[70]`. The newest three stay.
- **Timing:** dismissed after 10 s; the timer pauses while the pointer is over it or focus is inside; the close button (`Dismiss`, 36 px target) always works.
- **Motion:** the same short `rise-in` as other page parts (280 ms); off under `prefers-reduced-motion`.
- **Tone:** `success` (border `success/50`) for a finished run, `warning` (border `warning/60`) for one that needs a look. Card surface, `rounded-2xl`, a bold title and one muted detail line. Plain text only.
- **Link:** an optional `href`, accepted only for in-app paths: "/" then a letter, digit, "?" or "#"; "//host", "/\host" and any control character (a tab or newline browsers drop from a URL) are rejected; the whole body is then a button that dismisses and navigates.
- **Brand switch:** toasts clear (they belong to the brand the watcher was watching).
- **Announcing:** the stack is `role="status"` with `aria-live="polite"`.
- **Copy:** "<Agent> finished" or "<Agent> needs a look", the failure reason in the detail line. Runs with nothing to do stay silent.

### Toast: action and duration

`ToastInput` also takes `action: { label, onAction }` and `ms`. The action is a text button beside the body (`text-primary`, `hover:bg-muted`, focus ring); pressing it dismisses the toast and then runs the callback. `ms` overrides the 10 s default (`toastMs`); the hover and focus pause still applies. Used for "Closed X" / Reopen (6 s). **Undo pattern:** a reversible action (closing a panel, starting a new conversation) shows a `success`-tone toast with an `Undo` action and `ms: 8000`; there is no separate neutral tone. Toasts with an action are cleared when the Overview unmounts (`clearActionToasts`), because their callback would act on a page that is gone.

### Peek (built: `web/components/workspace/peek.tsx`, `use-peek.ts`)

The Overview's side peek for a post, document, agent or competitor. Not `Sheet`: that is a modal dialog fixed to the viewport with a focus trap and a click-eating scrim; the peek sits inside the Overview and leaves the board usable.

- **Placement:** `absolute inset-y-0 right-0` over the right of the Overview's own wrapper, `z-20`, `border-l`, `shadow-xl`, scrolls on its own. Beside the assistant panel, not over it. A scrim `bg-foreground/5` covers the board and is `pointer-events-none`.
- **Width:** full width below `lg`; from `lg`, `min(560px, 100%)`. One peek at a time (two side by side was deferred).
- **Header:** sticky; muted crumb ("Calendar › Post", "Context › Document", "Agents", "Competitors"), the title as `h2` (the item's name, else its kind), "Open full page" only where a page exists (studio reels), and a Close button (32 px, Sheet's icon and focus ring). The views' own back bars are gone.
- **Motion:** slides in and out in 200 ms (`ease-out`), off under `prefers-reduced-motion`. On close the last item stays mounted until `transitionend` (300 ms fallback) so the slide shows content; during that time the unsaved guard is off for it.
- **Focus:** opening moves focus to the title (`data-peek-title`, `tabIndex -1`; the aside itself is not focusable). It is an `aside role="region"` named by the title. Closing returns focus to what opened it, else that panel's header button (`panel-head-<id>`), else Layout; if focus already moved elsewhere on purpose (a sidebar link) it stays. Opening another item from inside keeps the first opener.
- **Esc:** handled on the aside's `onKeyDown`, so a menu or dialog inside that used Esc first wins. It is then `preventDefault`ed so the assistant's document-level Esc does not also act. The story zoom listens on `window` in the capture phase and stops Esc itself.
- **Mobile:** same component, full width and covering the panel tabs' content; reveals switch the tab (`setMobilePanel`) instead of scrolling.
- **Loading:** an agent not yet in the list, or documents not loaded, shows a `ListSkeleton` under the header; the agent view mounts only for a known agent. Before the title is known the agent title reads "Competitors agent" (key with hyphens as spaces), a post "Post", a document "Document". A role without `agents.read` sees "Your role doesn't include documents" / not-for-role text.
- **Unsaved guard:** per editor (`useUnsavedGuard(dirty)` in `components/context/unsaved.ts`). Each dirty editor registers its own symbol and clears only its own on unmount, so two dirty editors (a post's caption and its release form) ask once. One shared `beforeunload` and capture-phase link listener is attached while any editor is dirty. `okToDiscard()` asks before closing, switching items or documents, and switching brand or workspace. `UnsavedGuardOff` turns the hook off inside a peek that is sliding out.
- **Bottom bars:** a sticky or fixed bar at the bottom publishes its height as a CSS variable, so what floats above it ends above it: `--unsaved-bar-h` on `:root` (`UnsavedHost`, `components/shell/unsaved-bar.tsx`; the shell, the page peek and the toasts end above the unsaved bar) and `--ideas-bar-h` on Scout's drawer list (the bulk bar; Jump to top sits above it). Both use one hook, `useBarHeightVar(name, bar, shown, target?)` (`components/shell/use-bar-height-var.ts`; no target: `:root`): a `ResizeObserver` on the bar (`offsetHeight` on every resize) and are `0px` while the bar is hidden and on unmount. They don't stack: the peek already ends above `--unsaved-bar-h`, so inside the drawer only `--ideas-bar-h` applies.

- **On Performance (Ads tab):** the same component with `placement="page"` opens a campaign's days. Its key is
  `?campaign=PLATFORM.account.campaign` (each part checked; a bad value is replaced away), so a link opens it and
  Back closes it (pushState on the first open, replace after). An opened campaign is not written to Recent.
  `usePeek(item, keyOf)` takes a key function for items that aren't Overview views.

### Reveal flash

A button that points at a panel (`revealPanel` in `workspace.tsx`, `revealPlan` / `withPanel` in `panel-layout.tsx`) closes an open peek first (asking about unsaved work), then: panel shown, scrolls its header into view (`block: nearest`, smooth) and outlines the panel (`outline-2 outline-primary outline-offset-2`) for 1.2 s, one at a time; collapsed or absent, it is expanded or added first (saved), then scrolled to and flashed. Reduced motion: scroll jumps and there is no outline. Sidebar `?panel=` still inserts into the saved board.

### Recent menu (built: `web/components/workspace/recent-menu.tsx`, `lib/recent.ts`)

A `History` tool button "Recent" (label hidden below `sm`) beside Layout, in the top bar slot. A `DropdownMenu` (`w-72`, end-aligned) headed "Recently opened"; each row is the title (truncated) over "Kind · 3 min ago" (`text-xs` muted), or "No longer available" and disabled. Empty: "Nothing opened yet." Up to 8 items, newest first. Storage and titles load only when it opens. R (outside inputs, menus and dialogs, no modifier, not repeating) reopens the last closed item while nothing is open. Storage rules are in the handover.

---

## 7. Application components (feature-level)

| Component | Responsibility |
|-----------|----------------|
| `AppShell` | Sidebar + header + workspace selector + **brand switcher** |
| `BrandSwitcher` | Lists accessible brands; shows `displayName` + status; blocks navigation actions when none selected (REQ-PLAT-002) |
| `BrandLabel` | Chip in header: active brand name; portfolio mode shows “Portfolio” badge |
| `PageHeader` | Title (`h1`, `text-3xl`), description, primary action (`components/ui/page-header.tsx`) |
| `PageSection` | Titled section card with `px-5` inset (`components/ui/page-section.tsx`) |
| `StatusBadge` | Maps workflow enums to a tone and label (`components/ui/status-badge.tsx`; the one status-to-tone map is `lib/status.ts`, text on tints uses the `-ink` tokens) |
| `JobProgress` | Step list and progress bar for a long job, with slow and failed notices (`components/ui/job-progress.tsx`; used by the photoshoot, which keeps it mounted after the job ends so the end is announced; the reel's Video step unmounts it at the end instead, and the page's live region announces the end) |
| `CreditsChip` | Top-bar balance chip with a popover (`components/shell/credits-chip.tsx`); paid buttons show their price from the server, unlimited workspaces show none. Hidden below `xl` (`className`), where the top bar's More menu opens the same popover (`CREDITS_POPOVER_ID`, `tabIndex -1`) and focuses it, returning focus to More when it closes |
| `PaywallDialog` | Opens on a recognisable 402 (`components/shell/paywall-dialog.tsx`, state in `lib/paywall.ts`) |
| `LibraryPicker` | Photo chooser for features that start from the library: `onUse(photo: LibraryPhoto)`, `children` for feature-specific text (`components/library/library-picker.tsx`; used by the photoshoot's source and garment rows) |
| `PhotoGrid` / `SourceSwitch` | Library photo grid with keyboard selection, and the switch between uploads and generated photos (`components/library/photo-grid.tsx`, `library-board.tsx`); `SourceSwitch` is a thin wrapper over `SegmentedRadios`. In pick mode the chosen tile has a primary border and a check badge; keyboard focus is a separate `ring-2 ring-ring` |
| `SegmentedRadios` | Pill radio group in a fieldset with a screen-reader legend: `label`, `name`, `value`, `onChange`, `options` (`value`, `label`, optional `count`), `size` (`"sm"`: 32 px for a toolbar, 44 px on coarse pointers). Native radios, so arrows and space work; the chosen pill is filled and keyboard focus draws an offset ring (`components/ui/segmented-radios.tsx`). The admin `Segmented` (`components/admin/ui.tsx`) is the link version for page-level tabs and is separate |
| `ChoiceCards` | Radio group shown as cards: visible `legend`, `columns` 2, 3 or 4, options with `title`, `description`, `meta`. The chosen card has a primary border, a tint and a check icon; keyboard focus is a separate `ring-2 ring-ring` so the two never share a colour (`components/ui/choice-cards.tsx`). `PhotoGrid`'s pick tiles mark the chosen photo the same way (a primary border and a check badge, focus as a separate ring) but share no code with the cards: the tiles show photos, without the tint; a change to one should be checked against the other |
| `StepsRail` | The steps of a flow as links: `label`, `steps` (`id`, `label`, `state`, `href`), `current`. The current step has `aria-current="step"` and each state is shown as text. Below `md` it is a "Step N of M: label" button that opens the same list in a sheet, mounted only when opened (`components/ui/steps-rail.tsx`; used by the one-reel page) |
| `ChecksList` | A quality check's results: `results` (`check`, `status` `pass` / `warn` / `blocker`, `note`). Each status is an icon with an `aria-label`; used by the Overview's Quality check section and the reel Review step (`components/ui/checks-list.tsx`) |
| `PreviewFrame` | 9:16 frame for a reel: `photoUrl`, `videoUrl`, `alt`, `onScreenText` (real text over the photo), `children`, `captionsUrl` (a WebVTT link: adds a captions track, on by default), `captionsLang`, `noDownload` (hides the player's own download item; cosmetic). Below `md` at most 60vh tall, with the width narrowed to keep 9:16; a `<video>` only when `videoUrl` is set, with native controls and no autoplay (`components/ui/preview-frame.tsx`) |
| `AudioRecorder` | One microphone take: `maxSeconds`, `minSeconds`, `disabled`, `notice`, `onTake(blob, seconds)`, `onStart`, `onBusyChange`, `label`. Start recording / Stop recording, a device select, a timer, and an announced "Recording started". Stops by itself at `maxSeconds`. The mic is on only while recording and is released on stop, on a device change, on a failed start and on unmount; a closed recorder sends nothing (`components/ui/audio-recorder.tsx`; used by the scene record dialog and the clone dialog) |
| `VoiceRow` | One voice: `name`, `prefix`, `detail`, `sampleUrl`, `playing`, `onToggle`, `action` slot. Shows a "Play sample, name" / "Stop sample" toggle (`aria-pressed`) only when there is a sample (`components/reels/voice-row.tsx`; used by the Voices sheet and the Script step) |
| `ZoneCombobox` | Time zone search for Settings → Time & scheduling (`components/settings/zone-combobox.tsx`): an inline ARIA 1.2 combobox over a listbox, up to 8 rows (city, then country · IANA id · offset now), "N more, keep typing", suggestions when blank (the browser's zone first). Search and index in `lib/zone-options.ts`; countries from `lib/zone-countries.ts` (generated from IANA zone.tab) |
| Day chips | Seven `ToggleChip`s (`components/ui/toggle-chip.tsx`), Mon to Sun, `min-w-12`, wrapping (`components/settings/posting-slots.tsx`). The Creative tone chip: a native checkbox in a `rounded-2xl` label, `min-h-11`; ticked, `has-[:checked]:border-2 border-primary`, `bg-accent`, `text-primary-strong` and a `Check` icon. The same component as the Creative tone chips (`components/library/brand-look.tsx`): change it once |
| `EmptyState` | Illustration-free: icon tile, title, one line on what goes here (`components/ui/empty-state.tsx`; root marked `data-slot="empty-state"`). `action` puts the one next step under the description when the page has no other place for it (Blog's topic field); when the page header already holds the action, the empty state doesn't repeat it and its line can point at it (Quotes: the header keeps New quote). `variant="card"` is a solid card instead of the dashed outline, for an empty pane beside other cards (the detail pane of `ListDetail`). `size="hero"` and `headingLevel="h1"` when it is the whole page; `eyebrow` adds a small line above the title; `hideIcon` drops the tile when the page shows its own artwork; `headingId` gives the heading an id for focus to land on |
| `ListDetail` | A list card beside the open item (`components/ui/list-detail.tsx`; Quotes, Blog): `ListCard` (a `PageSection` whose `ListRow` rows run edge to edge; the open row is `bg-accent` and `aria-current`; `top` holds a small block above the rows, such as Blog's topic form), the item's own card, and a `variant="card"` `EmptyState` while nothing is open. Two panes (`18rem` list) from a `48rem` page column (`@3xl`), stacked below it; the split follows the column, not the window. `useListSelection` owns which item is open: `open(id)` scrolls to and focuses the item's heading only when it is out of sight, `open(id, "always")` when the control that held focus is gone, and `closed()` after a delete moves focus to the list heading, or the empty state's once nothing is left |
| `Table` | The admin and Performance table: a table where its own (unnamed) container has room, stacked cards where it hasn't (`components/admin/table.tsx`; moves to `components/ui/responsive-table.tsx` as `ResponsiveTable` in Settings redesign Phase 2) |
| `PictureStage` | One picture at a time from a list (`components/workspace/picture-stage.tsx`; the drawer's MediaStage and the Post Preview's Instagram, Facebook and Pinterest posts): `pictures` (`key`, `url`), `at`/`onAt`, `failed`/`onFailed`, `frame`/`frameStyle`, `controls` `"row"` (‹ › under it) or `"overlay"` (dots and arrows on it), `label`, `overlay`, `onLoad`. Swipe (a drag that changes picture doesn't also open the zoom), arrow keys, a placeholder for a picture that couldn't be shown, a zoom dialog. The picture is keyed on its media key, so a new signed link for the same picture on a poll keeps the held one (`useStableSignedUrl`); `nonce` remounts it, for a caller that re-signed on purpose (the Post Preview, once per view after a failed load). |
| `StoryFrameStrip` | A story's frames as a row of 9:16 thumbnails with "Frame N" and "not made yet" for an unrendered frame (`components/workspace/content-panels.tsx`; the drawer's StoryFrames and the Post Preview's Story): `frames` (`n`, `url`, `kind`), `onZoom`, `className`. |
| Post Preview registry | `components/workspace/post-preview/registry.ts`: `PREVIEWS` maps a channel to `{ mock, vertical }`; each mock (`instagram.tsx`, `facebook.tsx`, `pinterest.tsx`) takes `MockProps` (`view`, `item`, `name`, `device`, `failed`, `onFailed`, `nonce`) and draws the platform's post in ink only, platform fonts, an initial avatar. Notices about the post (older version, unsaved, publishing blocked) sit outside the simulated post. A channel without an entry says the preview isn't ready for it. Add a platform by adding a mock and a registry entry. |
| `OpportunityCard` | Score, rationale, product chip |
| `ContentPreview` | IG caption truncation preview (125 chars) — mirrors `caption.py` UX |
| `ApprovalBanner` | Version id, approver, blocking checks |
| `IntegrationHealthPill` | Connected / degraded / error |
| `ListSkeleton` | List placeholder rows with `role="status"` and `aria-busy` (`components/settings/shared.tsx`): `label` (screen-reader text), `rows`, `rowClass` (each row's height, default `h-16`; pass the real rows' height so nothing jumps when they arrive) |
| `PillTabs` | The one pill-tab strip (Settings, Performance, CRM; `components/ui/pill-tabs.tsx`): `tabs` (`key`, `label`), `current`, `onPick`, `idPrefix` (ids `<prefix>-tab-<key>`, `aria-controls` `<prefix>-panel-<key>`; the page renders the panel), `label`. Roving `tabIndex`, Arrow/Home/End; a key calls `onPick` and focuses the tab once `current` equals it (Settings holds the switch while unsaved work asks). On a narrow screen it scrolls sideways: the chosen tab is brought in by setting the strip's own `scrollLeft` (never `scrollIntoView`), and an edge fades (a `mask-image` gradient) only where more tabs lie past it, read from two 1 px sentinels by one `IntersectionObserver` |
| `SettingsTab` | A Settings tab's root (`components/settings/settings-frame.tsx`): the `@container/settings` container, `flex min-w-0 flex-col gap-5`, optional `intro` (`max-w-prose text-sm text-muted-foreground`). Each tab renders its own, so `/connections` (which renders the Connections tab) needs nothing and nothing nests |
| `LoadedSection` | A Settings card around one `useLoad` (`components/settings/shared.tsx`): `PageSection` props plus `state`, `onRetry`, `loadingLabel`, `loadingRows`, `rowClass`, `intro`, `empty`, `forbidden`, `children(data)`. Loading: the skeleton in the card. Ready: `children(data)` in the card. `className` (e.g. `pb-0` for an inset list) applies when loading and ready, so the padding doesn't jump; `inset` gives the skeleton the inset list's shape (no gap, `-mx-5`). `empty` applies to array data only. Empty list, forbidden or failed: the card keeps its header and `intro`, and the `EmptyState` or `LoadError` sits below it (never a card in a card). `intro` shows in every state (the Invitations description). The section id and `<id>-h` exist in every state |
| `useLoad` tab cache | `useLoad(fetcher, { cacheKey })` inside a `LoadCacheContext` (the Settings board provides one `Map` while it is mounted): a cached answer shows at once and the fetch runs as a quiet refresh (a failure keeps the data, a 403 still replaces it); every ready answer is cached. A save calls `set(data)` with its answer (shown and cached at once; an older read still in flight is dropped), or rereads. Keys name the load, workspace and business (`invitations:<w>:-`, `languages:<w>:<b>`), so a switch never shows another's data. Without a provider or a key, nothing changes |
| `ConfirmDialog` | In-app confirm (`components/settings/shared.tsx`). `confirmVariant`: `"destructive"` (default, red) for a loss of access or data, `"default"` (ink) for a step that loses nothing (handing over ownership) |
| `useLoadOnScroll` | Load on scroll (`components/workspace/use-load-on-scroll.ts`): `useLoadOnScroll(on, load)` returns the sentinel's callback ref (a sentinel that mounts again is followed) and calls `load` when the sentinel comes within 600 px of the bottom of the drawer's scroller (`[data-peek-body]`), one page at a time (nothing more until `load` settles), and checks the sentinel's rect again whenever `on` turns true (the observer fires on crossing only; a load never re-checks itself, so a load that changes nothing can't loop). A sentinel with no layout box never loads; no `IntersectionObserver`: nothing happens. Rules for a list that uses it: the Load more button stays (the keyboard and screen-reader path); focus never moves on an auto load; off while a page loads or failed, while a new filter's page 1 loads, and while an action settles (`settling`: from `hide()` through its `refresh()` re-read, while the loaded pages are stale, and while they are fetched again); a cap (Scout's drawer: `AUTO_LOAD_MAX` 200 loaded ideas, `lib/ideas-filter.ts`) past which only the button loads, said beside it |
| `JumpToTop` | "Top · 40 of 151" (`components/agents/drawer/jump-to-top.tsx`; Scout's drawer list): rendered once the drawer's scroller is past 1.5 of its own heights (a rAF-throttled passive scroll listener), sticky at the bottom right of the list column above `--ideas-bar-h`, a row of its own at the list's end (it never covers the Load more row). A click scrolls to the top (`behavior: "auto"` under reduced motion) and focuses the first card, which becomes the tab stop (the search field when there is none), with `preventScroll`. `size="sm"`: 44 px tall on coarse pointers |
| `PlatformQuickChips` | Logo filter chips (`components/filters/platform-filter.tsx`; Scout's drawer, in their own row under the toolbar): `options` (the same `platformOptions(facets, selected)` as `PlatformFilter`), `selected`, `onChange` (called with `toggleValue(selected, value)`, so the chips and the menu never disagree). One `aria-pressed` toggle per option, named "Instagram, 34 ideas": the logo and the count; Unassigned is a text chip and appears only when some ideas have no platform (or it is chosen). Pressed: the `--control` outline chosen tabs use. 32 px, 44 px on coarse pointers; the row scrolls sideways, never wraps. The pressed chips show the selection, so the drawer has no "Active filters" row (`PlatformChips`); the Ideas panel keeps it |
| `IdeaCard` `compact` | Lines in Scout's drawer (Cards / Lines, a `SegmentedRadios size="sm"` in the toolbar, remembered per browser in `scout-ideas.view.v1`): one line in the same `<li data-idea-id data-idea-actions tabIndex>`, so the list's keys work; Z opens the full card with its Snooze menu. The checkbox, the network marks (`compactMarks`: one per logo, up to 4 then "+n", named in words), the title (truncated), the dates (`compactDate`: "found 3 d ago", "until 14 Dec" for an idea with a window, "back 10 Dec" on Snoozed), then Shortlist and Dismiss as 32 px icon buttons named "Shortlist <title>" (44 px on coarse pointers); planned and held ideas say "Planned" / "Waiting in a workflow" instead. No product picture. The rest of the line is the Details button, named title first (then the dates and platforms; no `aria-controls` while closed): it opens the full card with focus on Less, and Less goes back with focus on the line. Focus moves only after those buttons, never on a mount, a new page, an auto load or the Lines switch. The cards wait for the saved view (one frame), so a reopened drawer never flashes Cards. Under 28rem of the drawer body's `@container` (a 400 px drawer, a phone): 2 marks, the dates on a second line |
| `useStoredChoice` | A choice remembered per browser in localStorage (`components/shell/use-stored-choice.ts`): `useStoredChoice(key, parse, initial, { serialize?, sync? })` returns `{ value, set, pick, loaded }`. Starts at `initial` and reads the saved value after mount, so server and client render the same first; `loaded` turns true then. `parse` gets the stored string (null: nothing saved) and does its own checks; blocked storage or a throwing `parse` keeps `initial`. `pick` sets and saves (`serialize`, String by default); `set` changes it for this visit only (a drag, a linked view). `sync`: an event name, so instances re-read on another's `pick` and on `storage` (the sidebar's two instances). Used by every remembered choice: `cal.view.v1`, `tasks.view.v1`, `agent-strip.collapsed.v1`, `peek.width.v1`, `ws.layout.v1` (and its `.hint`), `nav.agentOrder.v1`, `scout-ideas.view.v1`, `ws.logsOpen`. A new one uses it, never an inline copy |
| `Notice` | One bordered notice for the app (`components/ui/notice.tsx`): `tone` `info` / `warning` (role `note`), `ok` (`status`), `error` (`alert`), each with its icon so colour is never the only cue; optional `title` (bold line, `children` muted under it; without one `children` is the message), `action`, `onDismiss` (a Dismiss button), `announce={false}` (no role, when something else announces its words). A result line that comes and goes is a `LiveNotice` (same file): two always-mounted sr-only live regions (`status` for ok, `alert` for an error) hold only its text, and a role-less `Notice` with Dismiss shows under them, so a live region never sits inside another and extra content (a share link) is shown but not read out. The line is replaced by the next result or dismissed, never cleared before the request (no layout jump). `AnalyticsDataNotice` is a wrapper over it with unchanged markup. Used by Members, Project access and Connections |

---

### Photoshoot data rules (web)

- `useJob` (`components/workspace/use-job.ts`) takes an optional `stopOn` list of HTTP statuses (the photoshoot passes
  403 and 404 so a missing shoot is not polled) and returns `status`, the last error's HTTP status or `null`.
- Signed image links expire after an hour. `SIGNED_LINK_STALE_MS` (50 minutes) and `stale(fetchedAt)` in `lib/signed-links.ts`
  (a plain module, so pure helpers and server pages can import it without the client-only `use-job.ts`) are the one rule: nothing renders an image from an answer older than that, and the list and shoot page re-read before then.
- A paid button shows its price from the server: `shootPrice(sub, tier)` in `lib/plan-credits.ts` (no price for
  unlimited workspaces), and `shootPriceBlocker` holds the press until the plan has been read.

---

### Charts (built: `web/components/data/day-bars.tsx`, `day-pair.tsx`)

`DayBars` is the pattern for a value per day: `--chart-1` columns at most 24 px wide with a 4 px rounded top and a
2 px gap, solid 1 px gridlines in `--border`, axis text in `--muted-foreground`, a crosshair and readout on pointer
and keyboard, and a table as the chart's table view. One y-axis per plot, never two scales on one.

`DayPair` (Ads tab, campaign peek) stacks two plots on one day axis: spend columns on top, ROAS (a 2 px line, broken
where a day has no ROAS; lone points 8 px with a 2 px surface ring, the focus dot 10 px) below, one shared
crosshair and readout. Focus the chart, then ←/→ move a day (the first press lands on the last day with data),
Home/End jump, Esc clears; the readout is also `aria-live`. Only the peak spend and the last ROAS are labelled, the
last ROAS in the right margin past its point, never on the line; both step aside while a day is read.

Tooltip rules:
- It never covers the hovered column, the y-ticks or the axis labels. On desktop it floats beside the crosshair
  (right of it in the plot's left 55 %, else left of it), starting below the "Spend" label and clamped to the plot's
  left edge.
- Where the plot is too narrow for its 12rem card on either side of the crosshair (a phone), it doesn't float: a
  fixed one-line readout (`h-5`, `text-xs`, always reserved, so nothing moves on a tap) sits above the plot, e.g.
  "Sun 6 Dec · €76.58 · 2.21× · No Google Ads" (owner).
- It leads with the values (semibold), then the series with its key: a small column for spend, a short line for
  ROAS ("ROAS (Meta Ads only)" on a partial day). Days carry the weekday, as the table does ("Sun 22 Nov").
- On touch, a tap shows that day and it stays until the next tap.

Spend ticks are whole currency, compact from 10,000; ROAS reads "2.40×" (ticks "2.5×"). Date ticks carry the year
when the points span two calendar years ("Dec 2025" for weeks); from 720 px a daily chart ticks each Monday. A
partial day (a platform not synced), or a week the range cuts, is a 60 % column and a 60 % line (3.34:1 on the card,
above WCAG's 3:1 for graphics; other full days dim to 85 % while hovering), keyed in the caption and named in the
readout; an unsynced day has no mark, never a zero, and a synced day with no spend has a 1 px baseline tick. Past 92
days the points are Monday weeks and the caption says so, and "Synced from <day>" when the range starts before the
history. One canvas, measured to its box's width (`ResizeObserver`), so the axis text is 12 px at every width.

The Days table under it: synced days newest first (Monday weeks when the chart draws weeks; the export stays
daily), Day pinned on the left (`min-w-[11rem]`) and the header sticky in its own scroll (max 28rem), rows `py-2.5`,
numbers right-aligned and tabular, columns Spend, ROAS, CTR, CPC, CPM, then the rest (the export uses the same
order). A partial row carries a "Partial" tag (`text-xs`, sentence case) and a short reason on one line ("No Google
Ads", "3 days"). Purchases show one decimal on every row once any is fractional. The caption names the currency
(and the year when all rows share it); the currency switch sits in the Days header row, left of "Export days to
Excel" and "Export days to CSV". Wide tables (Days, Campaigns) scroll sideways inside a named, focusable region
(`ScrollTable`) with a right-edge fade while there is more, and the pinned column gets a shadow once scrolled.

## 8. Imagery

- Product thumbnails: fixed aspect `aspect-[4/5]` in grids
- Hero previews: `aspect-video` for Reel
- Use `next/image` with explicit sizes; lazy load below fold
- Placeholder when asset rights `PENDING` — never show unlicensed competitor media

---

## 9. Motion

- Subtle: `transition-colors duration-150`
- Avoid gratuitous animation; respect `prefers-reduced-motion`
- **Accordion (the content workflow card, `agent-workflow-strip.tsx`):**
  - **Mechanics:** the body stays mounted and animates `grid-template-rows` from 0fr to 1fr, with the inner element at `min-h-0 overflow-clip`.
  - **Timing:** open 240ms ease-out; close 200ms ease-in. The content fades with a 6px rise, and the chevron rotates 180° in 180ms.
  - **The collapsed "Next" line** takes its space at once and fades its text in after the close (the delay equals the close duration).
  - **Behaviour:**
    - Reduced motion: instant.
    - The closed body is `inert`.
    - Transitions start only after the stored open/closed state is applied, so nothing animates on load.
    - Only the panel animates; content below reflows and is not animated.
  - **Focus:** the trigger uses the inset `ring-ring` focus ring.

---

## 10. Responsive breakpoints

| Breakpoint | Behavior |
|------------|----------|
| `< sm` (below 640 px) | Breadcrumb for screen readers only (pages have their own heading); top-bar tools are icons; the assistant is a full-screen sheet; connection rows stack (description, then action) |
| `sm`–`xl` | Assistant drawer `w-96` from the top bar |
| `< md` (below 768 px) | Stack filters; breadcrumb still screen-reader only |
| `md+` | Page title in the breadcrumb |
| `< lg` (below 1024 px) | Menu and assistant buttons are icon-only |
| `lg+` | Two-column studio (editor + preview); Menu and assistant labels; the Overview's Layout menu |
| `< xl` (below 1280 px) | No docked sidebar: it opens in a sheet from the Menu button; Credits and Logs sit in the top bar's More menu; the assistant is a drawer |
| `xl+` | Sidebar docked; business name in the breadcrumb; Credits and Logs in the top bar; assistant docked at `w-80` on pages that dock it |
| `2xl+` | Docked assistant `w-96` |

### Container queries

Some layouts follow their own container's width, not the window's, because the window misleads there: with the sidebar
and assistant docked (`xl`), a 1280 px window leaves a narrower page (Settings: 680 px) than a 1024 px one (976 px).

| Container | Where | Steps used |
|-----------|-------|------------|
| `settings` | Each Settings tab's root (`SettingsTab`) | `@xl/settings` (576): a Connections provider row side by side (name and purpose left, actions right). `@2xl/settings` (672): rows such as an invitation's or a Project access person's (name left, role and action right), and Project access's add form in one row; later also tables of up to 3 columns. `@3xl/settings` (768): the Members table (cards below it: 1280 with the assistant docked, 768, phones). Planned, not used yet: `@md/settings` (448 px, Phase 2): two-up fields and chips; `@4xl/settings` (896, Phase 3): side-by-side panes |
| `time` | Time & scheduling, the child of its `SettingsTab` (two names on one element don't combine) | `xl:@4xl/time:grid-cols-2`: the two cards side by side only when the tab is ≥ 896 px **and** the window is `xl` (assistant docked) |
| `empty` | `AnalyticsEmpty` (`components/social/analytics/analytics-states.tsx`) | `@min-[44rem]/empty`: the aside beside the main text |

Inside Settings, use **named literals only** (`@3xl/settings:block`), never an unnamed `@3xl:` or a window prefix
(`sm:`, `md:`) for layout: an unnamed step reads the nearest unnamed container, which may be a component's own wrapper
(the admin `Table` wraps itself in one). Dialogs are the exception: they render in a portal outside the tab, where only
the window can drive layout. `tests/uiux-b3-settings.test.ts` checks the tabs moved onto the frame.

Top-bar budget: on a phone the Overview's row (Menu, Search, New, bell, workflows, Recent, More, assistant) is eight 40 px controls, 44 px tall, with 16 px padding a side. They fit with 4 px between them from 380 px (8 × 40 + 32 + 7 × 4). Below 380 px Recent's button hides (`max-[380px]:hidden`) and its rows move into More as a "Recently opened" group (`RecentMenu` variant `sub`, handed to the top bar through `components/shell/top-bar-more.ts`); a peek opened from there gives focus back to More (`data-top-more`). Adding a top-bar tool means checking 360, 375, 390, 414, 640, 1024 and 1280 again (`components/shell/top-bar.tsx`).

---

## 11. Content-specific patterns

### Opportunity feed

- Left: source + timestamp + provenance link
- Center: title + AI summary (labeled)
- Right: score + actions (shortlist / reject)

### Scout's ideas list (drawer, flag `scout-ideas`)

- **Load on scroll:** the next page loads as the end of the list comes near, up to 200 loaded ideas (`AUTO_LOAD_MAX`); then "Scroll loading stops at 200 ideas: load more by hand, or narrow the filters." beside Load more. The button is always there while more remain; its name says "Load more ideas, showing 40 of 151".
- **Count:** "Showing 40 of 151" only while more remain (`countText`); hidden once every match is loaded. The polite status still announces the new count after each page; the list is `aria-busy` while a page loads.
- **Jump to top:** see `JumpToTop` (section 7).
- **Cards / Lines and the logo chips:** see `IdeaCard` `compact` and `PlatformQuickChips` (section 7).
- **Sort:** "Best first" is the default (`sort=fit`): Scout's advice first (Recommend, Hold, Reject), and inside each, ideas featuring one of the brand's live catalogue products first, then Scout's score. "Scout's ranking" (`sort=best`, the score alone), "Recently found" and "Previously overlooked" (To review only) follow. A server that refuses `fit` (a 400 whose detail starts `sort:` or `cursor:`, i.e. one older than the web) switches the drawer to Scout's ranking once (`sortRefused`, `lib/ideas-filter.ts`).
- **Filters menu additions:** "Strong product fit only" (`signal=product_fit`, the same rule as the card's chip) on every tab; on History only, "Show: All / Window passed" (`kind=expired`: expired ideas and open ones past their window, not those held in a workflow). Leaving History drops Window passed. Both count in "Filters (n)".
- **Ceiling:** every action burst and every poll that moves page 1 fetches the whole loaded tail again (100 a request: 2 at 200), and the DOM holds every loaded card. Past 200 the upgrade is virtualisation (a dependency that needs the owner's OK).

### Studio

- Split pane: editor | live preview (platform toggle)
- Version timeline vertical rail

### Calendar

- Month grid + list toggle; overdue in `--warning`
- Filter row above the list (Phase 0): Channel, Status, Campaign (only when posts belong to campaigns), Owner (Anyone,
  Mine, Unassigned), Needs action. Filters run in the browser over the loaded window.
- No-matches state: "No posts match these filters" with a Clear filters button; the filter row stays visible.
- Owner label on each card: small muted text, the owner's name, "A team member" when the server sent none, or "Unassigned". Setting it is a select in the post's
  detail view (people from `GET content/owners`).
- New post dialog: opens from a product; one column (`grid-cols-[minmax(0,1fr)]`) so long names never scroll it sideways.
- Day popover (flag `posteditor`): each post with a draft has an eye link after its row, "Preview <title>", to the Post
  Preview; it sits outside the row's button so the row still opens the post.

---

## 12. Accessibility checklist (per screen)

- [ ] All icons with `aria-hidden` + text label or `aria-label`
- [ ] Form errors linked with `aria-describedby`
- [ ] Table headers `scope="col"`
- [ ] Dialog focus trap and Esc close
- [ ] Color not sole indicator of status (icon + text)

---

## 13. Authorization & data honesty (Phase 0.5)

### Permission-denied states

- Destructive or privileged actions hidden **and** server-enforced; when user lacks capability, show inline **“You don’t have permission”** with request-access hint — never a no-op button.
- OWNER separation override (`content.approve.self`): confirm dialog + audit notice in `ApprovalBanner`.

### Stale commercial data

- Product stock past freshness TTL: `--warning` badge **“Stock unverified”** with last-checked timestamp; publish CTA disabled at UI level (server still authoritative).
- Expired offer linked to draft: banner **“Offer ended”** with link to commercial settings.

### Unavailable metrics (REQ-BRIEF-019)

- Use em dash or **“Unavailable”** label — never `0` for missing platform metrics.
- `delayed` metrics: subtle **“Updating…”** with `observedAt` when known.
- Comparison charts: footnote when metrics are not cross-platform comparable (GA4 vs Meta).

### Integration health

- `IntegrationHealthPill`: `healthy` | `degraded` | `error` | `disconnected` with reconnect CTA on `error`.

---

## 14. Files to create (Screen 1)

- `app/globals.css` — tokens
- `tailwind.config.ts` — extend fontFamily, colors
- `components/ui/*` — shadcn
- `components/layout/app-shell.tsx`
- `components/layout/brand-switcher.tsx`

### Brand switcher UX (REQ-PLAT-002)

- Placement: header, adjacent to workspace selector
- No primary CTA (create brief, approve, publish, connect integration) without `activeBrandId` — show inline prompt “Select a brand”
- Archived brands: visible to admins in switcher with “Archived” badge; read-only history routes only
- Portfolio view: separate nav entry; distinct from brand context (DEC-022)
- `lib/design-tokens.ts` — export status color map for badges
