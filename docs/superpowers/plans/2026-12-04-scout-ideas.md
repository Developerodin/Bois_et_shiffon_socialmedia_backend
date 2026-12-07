# Scout ideas: from an endless list to an idea pipeline (2026-12-04)

Branch `scout-ideas` in server and web. Owner's brief: the Scout drawer (Outputs) shows every idea as a tall card,
chronological-ish, stale ideas pile up, little dedup. Success = ideas that become planned and published posts.

## What exists today (inspected on main 3fb8035 / cb40d4b)

- `Opportunity` (schema.prisma): title, summary, angle, channels[], decision RECOMMEND|HOLD|REJECT (Scout's advice),
  reason, score 0-100 (Scout's own rank, never shown), timing (free text: "before mid-December", "evergreen"),
  sources Json [{url,title}], status NEW|SHORTLISTED|DISMISSED|PLANNED, productIds[] + productReasons (only set when
  Scout runs inside a content workflow), workflowId (the workflow holding it), agentRunId, createdAt, updatedAt.
  `@@unique([brandId, dedupeKey])` (dedupeKey = slugged title), `@@index([workspaceId, brandId, status, score])`.
  No campaign link, no snooze/expiry dates, no who/when of a decision except AuditEvent rows.
- Scout (`server/agents/definitions/scout.ts`): title-slug dedupe; a found-again NEW idea is rewritten (score, timing,
  text, `updatedAt`); a found-again SHORTLISTED/DISMISSED/PLANNED idea is left alone (dismissal already acts as
  negative feedback for that exact title, nothing more).
- GET `opportunities` (`server/content/opportunity-list.ts`): legacy (best 100 of every status, no paging) or paged
  (`status=open|all|shortlisted`, `platforms`, `unassigned`, cursor on (score, createdAt, id), `limit` ≤100, facets).
  The workspace Ideas panel uses the paged form (`web/components/workspace/use-ideas-pages.ts`,
  `web/lib/ideas-filter.ts`).
- PATCH `opportunities/[id]`: status NEW|SHORTLISTED|DISMISSED, `content.create`, refuses PLANNED, writes an
  AuditEvent `opportunity.<status>`.
- Planner (`planner.ts:299`) marks the ideas it planned PLANNED; posts link back by `ContentItem.opportunityId`.
  Workflows hold ideas by `Opportunity.workflowId` (`workflow-ideas.ts`: notHeldIdeas/releaseIdeas/reopenIdeas,
  status filters NEW|SHORTLISTED). The workflow wizard (`plan-with-agents.tsx`, campaign picker + preferred days
  merged today) takes `ideaIds` or the free shortlisted ones, capped at MAX_WORKFLOW_IDEAS, and waits for a plan
  review before any post exists.
- The Scout drawer (`web/components/agents/drawer/scout-outputs.tsx`) reads the LEGACY list: it shows at most 100 of
  B&C's ~130 ideas and its counts are over those 100 ("Scout's latest ideas"). Filters To review / Shortlisted /
  Dismissed / All, client-side. Card: decision badge, status, timing, title, 2-line summary, channel chips, a
  "Why" disclosure (reason, angle, ≤5 sources via safeHttpUrl), actions, a More menu (Translate).
- Other readers of the idea statuses: workspace Ideas panel, ScoutOverview, reels `ideas-dialog.tsx`, stories,
  first-ideas, the mobile app (out of scope; see Phase 2 compatibility).

## Decisions (apply to every phase)

- No numbers that look like AI judgement. `score` stays an internal sort key only. Signals are labels computed from
  stored facts, each with a one-line "because" in the expanded card:
  - **Strong product fit**: the idea names ≥1 product that is in the catalogue now (not archived, same brand).
  - **Timely**: Phase 2 only (from `validUntil`/window). In Phase 1 the free-text timing is shown as written, with no
    chip: text like "late November" can't be checked against today, so a chip would call a passed window timely.
  - **Evergreen**: timing says evergreen (`EVERGREEN_WORDS` in `shared/idea-signals.ts`, for the chip and the filter alike).
  - **Needs verification**: Scout advised hold. (Not "no source link": the daily run often has none, so it would
    fire on most cards and mean nothing.)
  - **Campaign relevance**: later (no campaign link on an idea yet; lifecycle didn't add one: ask when Phase 3 needs it). **Underused theme**: Phase 3 (needs coverage data).
  - Scout's own advice (Recommended / hold / skip) stays as today's badge text, not a signal.
- Server-side filtering and paging only; the drawer moves off the legacy list onto the paged GET (keeps the legacy
  form for other callers).
- Tenant scope: every query starts `{ workspaceId, brandId }` from `authorizeBrandRoute`; product lookups use the same
  scope, so another brand's product id in `productIds` never resolves.
- Permissions (role matrix only, no role names): read `brand.read`; shortlist/snooze/dismiss/restore (single or bulk)
  `content.create`; select-to-plan and Plan `agents.run` (unchanged); Translate `agents.read` (unchanged).
- Times: windows, validUntil, snooze-until and "found" dates are shown in the brand's zone first, "your time" beside it
  when the zones differ (`useBrandTimes`). "Tomorrow" / "next week" snoozes are computed in the brand zone (09:00
  brand time), stored as UTC instants.
- Web only (mobile out of scope), but the server must not break the mobile app's existing reads (see Phase 2).

## Ownership (binding, coordinator 2026-12-04)

One owner per file. Merge order: `scout-lifecycle` → `scout-ideas` → `scout-smart`; each later branch rebases on the
earlier ones. After each server merge: `npm run sync:shared` and commit the web copy. HANDOVER links to "Contract" below.

| Branch | Owns |
|---|---|
| `scout-lifecycle` (Phase 2) | `prisma/schema.prisma` + migrations, `server/content/opportunity-list.ts`, `server/content/idea-lifecycle.ts`, the opportunities GET/PATCH/bulk routes, `shared/ideas.ts` (incl. `IDEA_STATUSES`, `IDEA_TABS`, `IDEA_PLANNABLE`, like `shared/content-status.ts`), `workflow.ts`/`workflow-ideas.ts` idea filters, the sweep |
| `scout-ideas` (Phase 1) | web only: `components/agents/drawer/*` (IdeaCard, the idea list, tabs, filters, sort, bulk bar, keyboard, paging UI), the IdeasPanel card in `content-panels.tsx` (not ContentView ~1348+, another agent edits it), `lib/ideas-filter.ts` additions, `components/products/thumb.tsx`; server: `shared/idea-signals.ts` only |
| `scout-smart` (Phase 3) | `server/agents/definitions/scout.ts`, Scout's prompt, `server/content/idea-similarity.ts`, coverage queries, run summary |

`scout-ideas` commit 5bd4fa5 predates this table and edits `opportunity-list.ts` (adds `products` and `signals` to
each row in one `decorate()` and limits the legacy list to the four original statuses). Lifecycle owns that file now:
it either takes `decorate()` into its branch (preferred, it is additive) or `scout-ideas` drops 5bd4fa5's
opportunity-list hunk at rebase and lifecycle adds the same fields. List changes `scout-ideas` still needs are listed
under "Needed from lifecycle".

## Contract (authoritative; `scout-lifecycle`'s built code wins over any older text here)

Data (`Opportunity`, additive migration, existing ideas keep their status; evidence date starts from their last write):
- `OpportunityStatus`: NEW, SHORTLISTED, DISMISSED, PLANNED, SNOOZED, EXPIRED, NEEDS_REFRESH (Archived: owner question 2).
- `statusAt`, `statusByUserId` (null = system), `snoozedUntil` (brand-local day start), `dismissReason` (≤300, control
  characters stripped), `windowStartsAt`, `windowEndsAt`, `validUntil` (null = evergreen; brand-local day end),
  `timingWhy`, `evidenceAt` (default now; drives freshness, the `recent` sort and NEEDS_REFRESH).
- Every change: one AuditEvent per idea in the same transaction, metadata `{ from, to, reason?, until? }`.

API:
- `GET opportunities` (`brand.read`): legacy form unchanged (four original statuses only). Paged form: `status` = the
  tabs `review | shortlisted | snoozed | planned | history | refresh` (+ `open`, `all` unchanged), `platforms`,
  `unassigned`, `cursor`, `limit` (default `IDEAS_PAGE_SIZE`, set to 20 once for both lists), `facets`. First page
  facets gain `tabs: Record<tab, number>` (whatever the filters). Due snoozes/expiries settle on read and in the daily
  sweep.
- `PATCH opportunities/:id` (`content.create`): `{ status, until?, reason? }` (legacy `{ status }` still accepted).
- `POST opportunities/bulk` (`content.create`): `{ ids: 1..100, action: "shortlist" | "restore" | "dismiss" | "snooze",
  reason?, until? }`, snooze `until` = `tomorrow | next_week | YYYY-MM-DD`, computed in the brand zone on the server.
  All or none: `{ ok, changed }`, or 404/409 naming the ids that stopped it (nothing changed).
- `GET opportunities/:id` returns the posts it became.

Needed from lifecycle for Phase 1 web (not built on `scout-ideas`; request via the coordinator):
- Per row: `products: { id, title, sku, imageUrl, reason }[]` (brand-scoped, not archived) and `signals` from
  `shared/idea-signals.ts` (5bd4fa5's `decorate()`), from an explicit select (security I-2).
- Params: `q` (title, case-insensitive, parameterised), `product=<id>`, `format=post,carousel,reel,story,pin,video`,
  `fresh=new|recent|stale` (by `evidenceAt`: ≤7 d, 8-30 d, >30 d), `timing=evergreen` (`EVERGREEN_WORDS` as OR of
  case-insensitive contains; no `timely` filter in Phase 1), `sort=best|recent|overlooked` (overlooked, defined once: NEW ideas by `evidenceAt`, oldest first) with the sort in the cursor
  (mismatch → 400); facets `stale` (NEW with evidenceAt older than 30 d).
- The bulk response's `changed` with each id's previous status, so the web's Undo restores it (security M-3).

## Data model / API contract (superseded)

The earlier draft's field names (`decidedAt`, `windowStart`, `lastFoundAt`, bulk PATCH with `skipped`, facets
`byStatus`) are replaced by "Contract" above. Phase 3 asks lifecycle for any column it needs (`theme`,
`differentiation`, similarity data).

## Phase 1: the drawer as a review queue (UX, existing statuses)

Slices, each its own commit, smallest valuable first.

### 1a. Compact card + product identity + signals (web + small server addition)
- Server (lifecycle's file now; see Contract "Needed from lifecycle"): each row in the paged answer gains `products: { id, title, sku, imageUrl }[]` (one
  `product.findMany({ where: { workspaceId, brandId, id: { in: allIdsOnPage }, archivedAt: null } })` per page, so a
  page costs one extra query, not one per idea) and `signals: IdeaSignal[]` computed by a pure
  `shared/idea-signals.ts` (pure, no Prisma, synced to web so web tests run without a server). Ids that don't resolve are dropped silently (never shown as a product).
- Web `scout-outputs.tsx`: collapsed card = first signal chip (max 2) + timing/age ("found 3 d ago", brand zone) +
  title + 3-line summary + product thumbnail and name (SKU when set; first product, "+n" for more) + platform chips +
  Shortlist / Snooze (Phase 2, hidden in Phase 1) / Dismiss. Everything today's card does stays: Back to review,
  "Waiting in a workflow", Open post for planned ideas, the More menu's Translate / Show original, selection.
  Thumbnails reuse the workflow product picker's `Thumb` (Shopify CDN resized to 64 px; other hosts as is, http(s) only,
  no referrer: see security I-3), moved to `components/products/thumb.tsx`. The card lives in its own file (`components/agents/drawer/idea-card.tsx`). Expanded (one button, `aria-expanded`) = full summary,
  angle, why (reason), each product with Scout's per-product reason, sources (safeHttpUrl, hostname, ≤5), timing,
  Scout's advice. One card expanded at a time is NOT enforced (simpler, keeps keyboard order).
- Card padding and type from the existing design system (white cards on the neutral drawer, `Button` sizes; touch
  targets ≥44px on coarse pointers via the existing `pointer-coarse:` button sizing).

### 1b. Tabs, counts, sorting (web; list changes are lifecycle's, see Contract)
- Tabs from lifecycle's `tabs` facets: To review, Shortlisted, Snoozed, History (Planned, Dismissed, Expired; and
  Needs refresh as its own tab or inside History: owner question 9). Header `n to review · n shortlisted · n stale`
  (`stale` from Contract "Needed"); history never in the active counts; each tab count uses the same `where` as its list.
- Sort select: Best (default), Recently discovered, Previously overlooked (Contract). Time-sensitive (validUntil asc,
  nulls last), Evergreen and Most relevant once lifecycle exposes them; nothing sorted in memory.
- The Plan bar and ScoutOverview read facets (`shortlistedFree`, `tabs`), never the loaded rows.

### 1c. Filters and search (web; params in Contract "Needed from lifecycle")
- `q`, `product`, `format`, `fresh` (by `evidenceAt`), `timing=evergreen` only (no `timely` in Phase 1). Platforms as today.
- Product filter options come from the brand-scoped products endpoint or the rows' resolved `products`, never raw
  `productIds` (security M-7).
- Web: one compact filter row (search field + a "Filters (n)" popover for product, format, freshness, timing;
  platform chips stay). Search debounced 300 ms; filter state per brand in the existing ideas-filter store pattern
  but a separate key (the drawer and the Ideas panel keep separate filters).

### 1d. Bulk actions + keyboard (server + web)
- Server: `POST opportunities/bulk` (Contract), all or none; on a 404/409 the bar names the ideas that stopped it and
  nothing changed. No single-PATCH fallback.
- Gates split (today selection is gated on `agents.run`, `scout-outputs.tsx`): select + bulk Shortlist / Snooze /
  Dismiss need `content.create`; Plan keeps `agents.run`.
- Undo toast after a bulk action restores each id's previous status from the response (not NEW). A confirmation when
  the selection includes ideas not visible under the current tab/filters.
- Web: checkbox per card (44px hit area), "Select visible", sticky bottom bar when ≥1 selected: count, Shortlist,
  Dismiss, Clear; "Plan shortlisted (n)" disabled at 0. Plan opens the existing wizard with the ids; the wizard's plan
  review (posts per idea × channels, dates) is the post-count preview; nothing is planned without that review. The bar
  shows "n ideas → up to n × channels posts" only from real channel counts (owner question 4).
- Keyboard: list is a roving-focus listbox-like list (each card focusable); ArrowUp/Down move, S shortlist, D dismiss,
  Z snooze (Phase 2), Enter expand, x toggles selection. Ignored when the event target is an input/textarea/select/
  contenteditable or a modifier key is held, or when a dialog/popover is open. Shown in a "Shortcuts" hint.
  Bound with `onKeyDown` on the list container and acting on the focused card only, never on `document`; ignores
  `e.isComposing`, inputs, textareas, selects and contenteditable editors.

### 1e. Pagination + list states (web)
- Page size `IDEAS_PAGE_SIZE` (20 once, both lists), "Showing X of Y", Load next, loading skeleton, empty per tab, error with Retry. After an
  action the acted-on card leaves the tab in place (optimistic remove, then refetch the loaded pages with
  `tailAction`), focus moves to the next card, scroll position kept. Header + tabs + filters sticky inside the drawer
  scroll container.
- Reuse `useIdeasPages`/`mergeIdeaPages` by generalising `IdeasFilter` (add optional sort/q/product/format/fresh/
  timing; the Ideas panel passes none). If that hook's assumptions (status set names) don't fit, a thin drawer hook
  over the same `useJob` + `tailAction`, not a second paging engine.

### Phase 1 tests
- Server unit: `idea-signals` (each signal, catalogue miss, archived product, no sources, hold); `parseIdeasQuery`
  (new params, bad values → 400 text, cursor/sort mismatch); order/cursor helpers per sort.
- Server DB (local Docker `sma-testdb:55432`, fresh `sma_test_scout`, dropped after): paging each sort without
  dupes/gaps over 130 ideas; filters combine (AND) and never leak another brand's ideas or products; bulk PATCH
  (planned skipped, held skipped for shortlist, audit rows, other brand's ids ignored); the `tabs` and `stale` facets.
- Web unit: card helpers (age text, product line, signal chips), keyboard guard (typing target ignored), bulk label.
- tsc, lint, check-shared both repos; browser at 320/375/430/1280 with ~130 seeded ideas (local stack only).

## Phase 2: lifecycle (statuses with dates, who and why)

### Data model and behaviour
Built by `scout-lifecycle`: see "Contract" at the top and `server/content/idea-lifecycle.ts` (its header holds the
transition table). Points the web relies on: snooze presets `tomorrow | next_week | YYYY-MM-DD` resolved on the server
to 09:00 brand time; due snoozes and expiries settle on read and in the daily sweep; PLANNED is never changed by the
sweep; dismissed ideas are history and negative feedback, never a product blacklist; the legacy list keeps the four
original statuses; workflow readers use an allow-list. Web (scout-ideas, after the rebase): Snoozed tab, Snooze menu
(Tomorrow / Next week / Pick a date) with the result shown in the brand zone and "your time" beside, dismiss reason
chips, Restore, History sub-filter.

### Phase 2 tests
Migration on a copy of seeded data (130 ideas incl. every status): counts per status unchanged; sweep idempotence
(two runs, same result); snooze wake by read and by sweep; expiry never touches PLANNED; legacy GET hides new statuses;
workflow hold/release ignore SNOOZED.

## Phase 3: a smarter Scout

- Before saving, compare each candidate against: NEW/SHORTLISTED/SNOOZED ideas, DISMISSED ideas (90 d), PLANNED and
  published ContentItems (90 d), active campaigns. Stage 1 (cheap, deterministic): normalised token overlap on
  title+angle+summary, same products, same channel family, same theme. Stage 2 (owner question 6): embeddings via the
  existing AI provider (mock in tests), stored per idea as `Float[]`, cosine in app code over the brand's ≤500 open
  ideas (no pgvector). Above threshold → suppressed (counted, logged); near → saved with `differentiation` text ("new
  angle: care routine vs last month's styling post") required from the model, else suppressed.
- Diversity: `theme` from a fixed list (education, buying guidance, styling, comparison, care, seasonal, room
  planning, storytelling, customer questions, demos). The prompt gets real coverage counts (published ContentItems by
  pillar/theme, product, channel, format over 90 d, and analytics only where the brand has synced data; none
  invented) and is asked to fill gaps; "Underused theme" signal = theme with no published post in 60 d.
- Run summary stored on the AgentRun output: new, updated, duplicates suppressed (with the idea they matched),
  needs verification. Shown at the top of the drawer after a run.
- Rerun with constraints: products, channels, campaign, themes, period → the existing Scout input (workflow input
  shape), `agents.run`.
- Coverage view: a small table in the drawer's Overview tab (theme × last post date, product × last post date).

## Phase 4: scale

- Virtualise the list only if a tab renders >200 cards (measure first; paging at 20 makes it unlikely).
- Selection persists across pages and tab switches in sessionStorage keyed by brand; cleared after a bulk action.
- Queries: EXPLAIN each sort + filter on 5,000 ideas/brand; add `pg_trgm` index for `q` only if a page exceeds 20 ms.

## Owner questions

1. Stale threshold: NEW ideas found more than 30 days ago (Phase 1 by found date)? 
2. "Archived" in History (lifecycle didn't build it): a person's "not now, not never" bucket distinct from Dismissed, or drop it and keep Dismissed only?
3. Evergreen re-check: after 90 days without Scout finding it again?
4. Pre-plan preview: is "n ideas → up to n × channels posts, you review the plan before anything is created" enough, or do you want the per-date preview from the wizard shown in the drawer?
5. An expired idea Scout finds again with a new window: back to To review (proposed) or stay expired?
6. Embedding similarity in Phase 3 costs one small AI call per new idea; OK, or deterministic matching only?
7. Bulk dismiss with one shared reason, or no reason for bulk?
8. Products are only linked to ideas Scout found inside a create-with-agents workflow; ideas from the daily run have
   none, so most of today's 130 cards show no product and no "Strong product fit". Should the daily Scout run also be
   offered the catalogue and link products (Phase 3 prompt change, more tokens per run)?
9. Needs refresh: its own tab, or inside History?

## Plan review: security (independent review, 2026-12-04) and the changes made

- I-1 (lifecycle): bulk is one transaction, rows read `FOR UPDATE`, the full predicate (brand, status allowed, not held
  for shortlist) repeated in `updateMany`, audit with `from` in the same transaction; ids outside the brand →
  not_found; the single PATCH gets the same workflow-hold check. Contract updated.
- I-2 (lifecycle): rows from an explicit select; `dismissReason`, `statusByUserId` and `score` only for
  `content.create` holders (a client reviewer has `brand.read` only).
- I-3 (scout-ideas, fixed in web): the claim that thumbnails go through a proxy was false: `thumbUrl` returns non-Shopify
  URLs unchanged. `Thumb` now renders only http(s) URLs (`safeHttpUrl`) with `referrerPolicy="no-referrer"`. ponytail:
  the browser still fetches feed images from their host; a real image proxy is the upgrade if that matters.
- M-3 (scout-ideas): Undo restores the previous status per id; confirmation for selections outside the visible list;
  keyboard on the list container, focused card only, never while composing or typing. Folded into 1d.
- Gates (scout-ideas): select/bulk decide = `content.create`, Plan = `agents.run`. Folded into 1d.
- M-7 (scout-ideas): product filter options only from brand-scoped products. Folded into 1c.
- M-1/M-2 (smart): dismissal reasons and past outputs enter Scout's prompt as quoted data, never instructions;
  campaign/product ids brand-scoped before use.

## Plan review: correctness (independent review, 2026-12-04) and the changes made

- I7 (scout-ideas): a workflow takes at most `MAX_WORKFLOW_IDEAS` = 5 (`shared/contract/content-workflow.ts:19`), and
  `presetIdeaIds` silently keeps the first 5. "Plan shortlisted (n)" / "Plan selected (n)" is disabled above 5 with
  the reason shown ("A plan takes up to 5 ideas: unselect 2"), never dropped silently.
- Snooze presets: the web sends `tomorrow | next_week | YYYY-MM-DD`; the server (lifecycle) resolves each to 09:00
  brand time. The web shows the result in the brand zone, "your time" beside.
- M1/M2/M7: no `timely` filter in Phase 1. The age on a card is `evidenceAt` once lifecycle lands; until then the
  card uses `createdAt` labelled "found" (when Scout first found it; `updatedAt` also moves on a person's decision). "Overlooked" is defined once (Contract).
- Undo sends the prior status with `expect` (lifecycle: 409 if the idea changed since); on 409 the web says "Someone
  changed this idea" and refetches.
- After a Scout run the drawer de-duplicates and restarts paging (scores, the best sort's key, are rewritten by the
  run), as `useIdeasPages` already does for the Ideas panel.
- Lifecycle records in its module: the full transition table (from × action → to, with who may do it), the
  migration's down-script (drop the columns; enum values can't be dropped in Postgres, so the down path maps them back
  to NEW/DISMISSED first), and that each tab count uses the same `where` as that tab's list.

## Plan review: performance (independent review, 2026-12-04) and the changes made

- I2 (scout-ideas, Phase 1e): `use-ideas-pages.ts` `refresh()` after each action re-fetches page 1, every loaded page
  one by one, the facets (twice) and the legacy lists: 10+ requests per Shortlist/Dismiss/keypress. Change the shared
  hook (the Ideas panel benefits too): a trailing debounce of ~600 ms per burst of actions; a client-side "pending
  removed ids" set that hides acted-on cards until the post-action response arrives; the loaded tail fetched as one
  request (`limit` = loaded count, ≤100); the facets once per burst.
- I3 (scout-ideas, after lifecycle's `postIds`): drop the drawer's `useBrandData(base, "content", pickPostByIdea)`
  poll; Open post uses the row's `postIds`.
- I1 (done in web): thumbnails `loading="lazy" decoding="async"`, fixed 32×32. Non-Shopify feed images arrive full
  size: a recorded ceiling (a resize route on our side later), not solved.
- M5/M6 (scout-ideas, 1e): `React.memo(IdeaCard)` with a cheap compare (id, updatedAt/status, selected, busy,
  translation), which needs stable callbacks (`useCallback` taking the id); drawer list poll 20–30 s (Scout runs are
  already watched; actions refresh on their own).
- M4: no single-PATCH fallback (bulk route only) and no in-memory sorting: every sort is the server's.

## Plan review: maintainability (independent review, 2026-12-04) and the coordinator's binding decisions

1. Lifecycle's built contract wins (bulk action route, server snooze presets, `statusAt`/`statusByUserId`/
   `windowStartsAt`/`windowEndsAt`/`evidenceAt`, facets `tabs`); "Contract" above rewritten to it; no single-PATCH
   fallback.
2. One owner per file (table above); list changes go through the coordinator. Merge order lifecycle → ideas → smart.
3. One idea card: `IdeaCard` is used by Scout's drawer and the workspace Ideas panel (done in web cbc9847).
4. The redesign is behind `WEB_FEATURES=scout-ideas` (client context `components/shell/features.tsx`, read with
   `useFeatureOn`); flag off = `LegacyIdeaCard`, the card as before. ponytail: delete the legacy card with the flag.
5. Phase 1 filters: no `timing=timely`; evergreen = `EVERGREEN_WORDS`; freshness and the recent/overlooked sorts by
   `evidenceAt`; page size `IDEAS_PAGE_SIZE` = 20 for both lists.
6. After each server merge `npm run sync:shared` and commit the web copy; HANDOVER links to "Contract".
Known debt: `idea-card.tsx` and `content-panels.tsx` import each other (render-time only, so safe); moving `Opportunity`
and `CHANNEL_LABEL` out of content-panels breaks the cycle.
