# Ads checklist: roadmap for what is left

Written 2026-12-07. Revised the same day on branch `ads-plan-rev` (from server main bca64cb) with the four-lens review
(correctness, security, performance, maintainability; reports in `backups/reviews-1207/ads-plan-*.md`), then with the
owner's binding answers of the same evening (see "Owner answers" at the end; the body follows them). Plan only:
every item below still gets its own detailed plan and a four-lens review by four separate agents before work starts.
Web + server only; no mobile.

Platform field and endpoint names below (Meta `effective_status`, `promoted_object.product_set_id`, `customaudiences`;
Google `campaign.primary_status`, campaign start and end fields, `campaign_criterion`, `shopping_performance_view`;
Shopify `customerJourneySummary`; the Business Profile Performance API) are from memory and **unverified**. Points the
reviewers marked PLAUSIBLE are written as **Verify** lines: check them against the current API docs before building.

Sizes: **S** about a day, **M** 2–4 days, **L** a week or more (one agent, including tests and review fixes).

## Already done

- **Meta Ads connection and daily sync.** Login or system token, account picker, 180-day backfill, 7-day re-read,
  `AdDay`, alerts, budgets, digest, chat tools.
- **Shopify orders connection and daily sync.** Token path and AskCart, `ShopOrder` and `ShopOrderLine`, history,
  ex-VAT revenue.
- **Date range picker** on the performance tabs.
- **Google Ads connection and daily sync (correction: merged, not planned).** On main (server a6e4cce, web a0c7943):
  `server/data/google-ads.ts`, `server/data/google-ads-sync.ts` (`registerSync("GOOGLE_ADS", …)`),
  `server/integrations/google-ads.ts`, `integrations/google-ads-api.ts`. It is behind `GOOGLE_ADS_ENABLED`, which is
  off until EC2 runs the new code, so the Google halves of A, D and F can't be checked live before that deploy.
  - Google building blocks to reuse (never write a second Google client): `googleAdsCall`, `classify`,
    `GoogleAdsStop`, `RETRY_WAITS_MS`, the private `search()` in `server/data/google-ads.ts` (export it), and the
    fixtures in `tests/fixtures/google-ads/`.
  - The API version is pinned: `GOOGLE_ADS_VERSION = "v26"` (`integrations/google-ads-api.ts:12`).

## Phases at a glance

| Phase | Items | Why this order |
|---|---|---|
| 1 | Daily spend and analytics views (B); campaign list with status (A) | Cheap. Uses what is stored. Makes the Ads tab complete for both platforms. |
| 2 | Google Business Profile daily sync (C); campaign targeting details (D) | Stored data the later steps read. D is read-only and live. |
| 3 | ROAS and attributed sales per day (E) | Needs Shopify order fields (approved, owner answer 1), AskCart, and Phase 1. |
| 4 | Campaign → products, Google Shopping/PMax first (F); suggested review replies, drafts only (G) | Biggest. G needs C. |

## Branches, merges and migrations

Rules:
- **At most one branch with a Prisma migration open at a time.** Rebase it on main before generating its migration,
  so `schema.prisma` and migration timestamps don't collide when agents run in parallel.
- Branches without a migration (B, D) can run beside a migration branch.
- **C's first `GOOGLE_BUSINESS` row is written only after EC2 runs the code that knows the new enum value,** behind an
  off-by-default switch (like `GOOGLE_ADS_ENABLED`; the name is set in C's detailed plan). See C.
- Each branch is reviewed with the four lenses before merge, merged serially, and records its Done / Still left
  checklist in HANDOVER.

| # | Branch | Item | Repos | Migration | Depends on | Merge after |
|---|---|---|---|---|---|---|
| 1 | `ads-days-view` | B | server + web | no | — | — |
| 2 | `ads-campaign-status-meta` | A (Meta) | server + web | **yes** (`AdCampaign`) | open question 28 (budgets) | 1 |
| 3 | `ads-campaign-status-google` | A (Google) | server + web | no (table from 2) | 2; live check needs `GOOGLE_ADS_ENABLED` on EC2 | 2 |
| 4 | `ads-alert-objective` | A follow-up (`NO_PURCHASES`, answer 25) | server | no | 2 | 2 |
| 5 | `google-business-sync` | C (server) | server | **yes** (enum `GOOGLE_BUSINESS`, `GoogleReview`, `BusinessDay`) | open question 29 (locations) | 3 (one migration open at a time) |
| 6 | `web-reviews` | C (web) | web (+ server read route) | no | 5 | 5 |
| 7 | `ads-targeting` | D | server + web | no | 1 (panel) | 1 |
| 8 | `order-landing-source` | E step 1 | server (+ AskCart contract) | **yes** (`ShopOrder` columns) | 2 (campaign ids to match); AskCart | 5 |
| 9 | `attributed-sales` | E step 2 | server + web | no (computed on read) | 8; open question 30 | 8 |
| 10 | `campaign-products` | F (Google Shopping/PMax first; Meta URL matching later) | server + web | **yes** (`AdCampaignProduct`) | 1, 2, 3; open question 31 | 8 |
| 11 | `review-replies` | G (drafts only) | server + web | depends on the queue decision (`ReviewReply` table or a content item type) | 5, 6; open questions 13 (limit figure), 32, 33 | 10 |

Deploy: the first row of a new `DataSourceKind` is the risky step, not the migration. The `GOOGLE_ADS` rows have the
same problem: check that `GOOGLE_ADS_ENABLED` stays off on EC2 until it runs the code that knows `GOOGLE_ADS`.

## Cross-cutting requirements

Written once here; each item points back.

- **Schema shape for every new table** (`AdCampaign`, `GoogleReview`, `BusinessDay`, `AdCampaignProduct`,
  `ReviewReply` if built, `AttributedDay` if ever built):
  - `workspaceId` plus the composite brand relation
    `brand Brand @relation(fields: [brandId, workspaceId], references: [id, workspaceId], onDelete: Cascade)`, as
    `AdDay` does (`schema.prisma` around 2198–2219).
  - Unique and index keys start with `brandId`.
  - Every read filters on both ids from the authorized scope, never from the request body.
  - The column lists in A–G are shorthand; the detailed plans must not lose this.
- **Google Ads operation budget (one project-wide counter).**
  - Today `PICKER_CALLS_PER_DAY = 2000` is counted per brand (`server/integrations/google-ads.ts:27,40`) and the
    sync's calls (3 a day per account) are not counted at all. Explorer allows 2,880 operations a day for all
    brands together, so two busy pickers stop every brand's sync with `rate_limited`.
  - Add one global daily counter (for example `hitRateLimit("google-ads:ops-day", …, by = calls)`) that every Google
    call path charges: sync, picker, A, D, F. Owner answer 11: about 1,500 a day reserved for the nightly syncs; the
    picker drops to about 300 per brand a day; the targeting (D) and product (F) views are refused first.
  - Each detailed plan states its calls per account per day against that counter. Today 3; after A and F about 5 if
    F is one account-level query.
  - Fix the stale header of `google-ads-sync.ts` ("at most 500 a day per brand", "roughly 900 accounts").
  - Business Profile (C) and the Meta Marketing API (A, D, F) also add calls; each plan names them.
- **Google Ads is read-only only in our code.** Meta's connection is read-only by OAuth
  (`META_ADS_SCOPES = ["ads_read"]`, `providers.ts:249`). Google's only Ads scope,
  `https://www.googleapis.com/auth/adwords` (`providers.ts:127,143`), already allows changes. Every Google Ads call
  goes through one helper that allows only `googleAds:search` / `searchStream` (no `:mutate`), with a test that
  enforces it.
- **One call stack per platform.**
  - Meta: every new read in A, D and F goes through `server/data/meta-ads.ts`'s `graph()` + `classify()` and its
    `usagePct` / `USAGE_STOP_PCT` stop. Pull the `after`-cursor loop out of `readChunk` into one exported pager
    there (additive; `fetchAdWindow` keeps its behaviour). Don't copy `metaAdAccounts` from `providers.ts`; that
    would add a third Meta paging loop that doesn't slow down when Meta reports high usage.
  - Google: export `search()` from `server/data/google-ads.ts`; no new GAQL caller.
- **Platform text is data.** Campaign, ad set, audience and product names come from accounts that an agency or another
  user can edit. Pass them through `cleanTitle` wherever they are shown, including the chat tool output. Wrap
  platform-sourced strings as data in the chat prompt (the `<customer>` pattern in `server/customers/drafts.ts`).
- **Exports** in B, C and E reuse `toCsv` (`shared/csv.ts`, formula-safe) and `toXlsx` (`server/api/xlsx.ts`).
- **Rate limits for live reads** (D, F) are per brand and per user: reuse `adsPickerLimit` with key
  `…:${brandId}:${userId}`, plus the global Google counter.
- **Tests:** every DB test on the local Docker `sma-testdb:55432`, never Neon. Mocks: new Google responses (campaign,
  criteria, `shopping_performance_view`) go into `tests/fixtures/google-ads/`; add `tests/fixtures/meta-ads/` once and
  use it for A, D and F (today the Meta mocks are inline in `ad-alerts`, `chat-ads-tools` and others); Shopify uses
  `tests/fixtures/shopify-fake.ts`.
- **Docs:** every item has a Docs line. Every branch updates HANDOVER with its Done / Still left checklist.

### Permission key per route

Existing keys are confirmed from the route files. Rows marked *proposed* are the security review's recommendation,
not decided; open owner question 33 covers the G edit / discard row. No hard-coded roles; everything goes through the role matrix.

| Route | Key | Note |
|---|---|---|
| `ads/campaigns`, `ads/summary`, `ads/export`, GET `ads/budgets` | `ads.read` (existing) | A's `?status=` stays `ads.read` |
| `ads/days` (B) | `ads.read` | |
| D targeting (for example `ads/campaigns/<id>/targeting`) | *proposed* `ads.read` + the ownership check (see D) | not named in the original plan |
| F products (for example `ads/campaigns/<id>/products`) | *proposed* `ads.read`; "units sold" from E also `crm.read` | not named in the original plan |
| E attributed views | `ads.read` + `crm.read` | like `shopRevenueOverSpend` |
| GET `google/reviews`, `google` | `inbox.read` (existing) | C's web screen |
| PUT `google/reviews/<id>/reply` | `publish.execute` (existing) | |
| `customers/draft` | `content.create` (existing) | the original G text said `inbox.read`: wrong. Auto-drafts run as the system |
| G: list suggested replies | `inbox.read` | |
| G: edit / discard a suggested reply | *proposed* `publish.execute` (at least `content.create`) | it shapes a public post |
| G: approve, send | `publish.execute` | |
| G: stop a scheduled auto-send | not built | drafts only (owner answer 3) |
| G: auto-reply rules | not built; draft settings (signature, language, banned phrases) *proposed* `integrations.manage` | drafts only (owner answer 3) |
| C: sync settings | *proposed* `integrations.manage` | |

## A. List all ongoing campaigns per platform

- **Now:**
  - `adsCampaigns` (`server/data/ads-read.ts`) lists only campaigns with an `AdDay` row in the range, so with spend
    or delivery.
  - No status is read: Meta's insights call doesn't ask for it, and `AdDay` has no column for it.
  - A campaign that is on but didn't spend is invisible. A paused one that spent last week looks the same as a live
    one.
- **Gap:** status per campaign, and ongoing campaigns with no spend.
- **Approach:**
  - New table `AdCampaign` (brandId, workspaceId, platform, accountId, campaignId, name, status, objective / channel
    type, budget fields, start and end, `readAt`). Unique on (brandId, platform, accountId, campaignId). One row per
    campaign, overwritten. Schema shape per Cross-cutting.
  - **When it is read:** in the daily or manual sync run only, through the `afterRun` hook, which already fires only
    after a complete daily or manual run (`server/data/sources.ts:111,420`).
    - Never in backfill windows (`ctx.window` set): `adSyncRunner` (`server/data/ad-sync.ts`) is the same function for
      daily runs, Sync now and each backfill window, so "one extra call in the same run" would otherwise add up to 26
      Meta and 6 Google calls per backfill.
    - Only when the source's `AdCampaign.readAt` is older than about 6 hours (Sync now presses don't re-read).
    - Skip it when the insights read already stopped `rate_limited` or `permission`.
  - **Calls:**
    - **Meta:** `GET act_<id>/campaigns?fields=id,name,effective_status,objective,daily_budget,lifetime_budget,start_time,stop_time&limit=500`,
      through `meta-ads.ts`'s pager (Cross-cutting), not `metaAdAccounts`.
    - **Google:** a GAQL query on `campaign` with `campaign.status != 'REMOVED'`, through the exported `search()`.
  - **Failure rules:**
    - A failed or partial campaign read (usage over `USAGE_STOP_PCT`, the `MAX_MS` cap, the cursor walk ending early,
      a Google stop) writes nothing, keeps the old rows, and never changes the days' outcome (`syncedThrough`,
      `lastResult`, alerts). It is logged.
    - **REMOVED is marked only after a complete read of every page,** and only within (brandId, platform, accountId)
      of the account chosen now. A campaign missing from a complete answer is marked `REMOVED`, never deleted (its
      days still point at it). Comment the rule where it lives: it differs from `replaceDays` in `sources.ts` ("a row
      the provider dropped for a day is gone") because days reference the campaign.
  - **Writes:** one transaction: one `INSERT … ON CONFLICT` over all rows (or `createMany` + `updateMany`), then one
    `updateMany … status = 'REMOVED' WHERE campaignId NOT IN (…)`. No per-campaign upsert round trips.
  - **Status mapping per platform** is written into A's detailed plan:
    - Meta campaign `effective_status` is ACTIVE, PAUSED, DELETED, ARCHIVED, IN_PROCESS or WITH_ISSUES. There is no
      "ended": derive it from `stop_time < now`. There is no "in review": PENDING_REVIEW is on ads, not campaigns.
    - An ACTIVE Meta campaign whose ad sets are all paused or finished doesn't deliver. "Delivering now" would need ad
      set statuses (more calls), so it is not used.
    - Google gives delivery through `campaign.primary_status`.
    - **"Ongoing" (owner answer 6):** switched on and not past its end date, on both platforms. Google's delivery
      status is shown where it costs nothing (it comes in the same query). No extra Meta ad set calls.
  - **Joining with spend:** the campaigns route gets `?status=active|all`. It is `AdCampaign LEFT JOIN` the range sums
    from `AdDay`, keyed on (platform, accountId, campaignId), so a live campaign with no spend shows with zeros.
    - Filter `AdCampaign` to the live accounts (`liveAdBranches`), or an old account's campaigns show as ongoing after
      the brand switches accounts.
    - A zero-spend campaign has no currency row: take the account currency from the source settings.
    - Keep the `platform IN (…)` predicate the `ads-read.ts` header requires, or the read scans the table.
    - `?status=active` filters `AdCampaign` first. No pagination needed at hundreds of campaigns; note the ceiling in
      a comment, with the page cap (500 per page × N pages per account).
  - **One source for the name:** after A, `AdCampaign.name` is used wherever a row exists (campaign table,
    `adsExportRows`, chat, alerts), with `AdDay.campaignName` as the fallback for campaigns not yet read. Say so in the
    `ads-read.ts` header.
  - **Budgets** (if shown, owner question 28):
    - Meta `daily_budget` / `lifetime_budget` are strings in the currency's minor units, and are null when the budget
      sits on the ad sets: show "set per ad set".
    - Google `campaign_budget.amount_micros` is in micros. A shared budget appears on every campaign that uses it:
      never add budgets up across campaigns. Total budgets use `total_amount_micros` with `period`.
  - **Not part of A:** using `objective` to change the `NO_PURCHASES` alert (`server/ads/alerts.ts:26`) changes what
    current users are alerted on. Owner answer 25: the alert fires only for sales-objective campaigns, as its own
    small follow-up branch after A (`ads-alert-objective`), announced in the handover.
- **Verify against current API docs before building:**
  - The Google field names on v26. Recent versions replaced `campaign.start_date` / `campaign.end_date` with
    `campaign.start_date_time` / `campaign.end_date_time`; GAQL rejects an unknown field and the whole list fails.
    Check every field, and add one test that runs the query against the mock with v26 names.
  - The Meta status values above, and whether the `/campaigns` edge leaves out ARCHIVED and DELETED by default. Either
    ask for them through `effective_status` and label them "archived or removed", or filter them out so old accounts
    don't page through thousands of dead campaigns. Decide in the detailed plan.
  - The Meta and Google budget field shapes above.
- **Reuse:** `adSyncRunner` (`server/data/ad-sync.ts`), `meta-ads.ts` (`graph`, `classify`, the new pager),
  `google-ads.ts` (`search`, `classify`, `GoogleAdsStop`), `adsCampaigns` and `liveAdBranches` (`ads-read.ts`), the
  `afterRun` hook (`sources.ts`).
- **Size:** M (both platforms).
- **Depends on:** nothing for Meta. The Google half is built on the merged connection; its live check waits for
  `GOOGLE_ADS_ENABLED` on EC2.
- **Docs:** DATA_MODEL (`AdCampaign`), API_CONTRACTS (`?status=`), INTEGRATIONS (campaign calls and their quota),
  HANDOVER.
- **Owner answers:** 6, 25, 11 (quota). **Still open:** 28 (show budgets).

## B. Daily spend and detailed analytics views

- **Now:**
  - The daily rows exist and are summed per currency and day by `adsDays` (`server/data/ads-read.ts`). The chat tool
    `adsSummary` uses it, and `server/ads/budgets.ts` mentions it: check all callers before extending the signature.
  - `adsDays(scope, range, live)` already filters by platform through `live` (`ads-read.ts:112`). Only the campaign
    filter is new.
  - The web Ads tab (`apps/web/components/performance/ads-tab.tsx`) shows totals against the previous period, the
    campaign table and budgets. There is no chart and no per-day table. There is no chart anywhere in the web app yet
    and no chart dependency.
  - Impressions and clicks are stored but not shown as CTR or CPC on the tab.
  - **Two rules for "which ad rows count":** `adsDays` and the chat use `live` (`liveAdBranches`: connected accounts
    only, each clipped to its `syncedThrough`; `tools.ts:664`). The tab's `ads/campaigns/route.ts` calls
    `adsCampaigns(scope, range)` without `live`, and `adsSummary` / totals use `shownAdPlatforms()` only, which include
    disconnected accounts' history and are not clipped. A new chart built on `adsDays` could disagree with the totals
    and table above it.
- **Gap:** a daily view (spend, purchases, ROAS per day), per campaign drill-down by day, and the efficiency figures
  (CTR, CPC, CPM, cost per purchase) on screen.
- **Approach:**
  - **One rule for the whole tab** (owner answer 23): summary, campaigns, days and export count only the ad accounts
    connected now, each up to its last synced day, as the chat does. Additive: pass `live` from the routes, since the
    functions already accept it. No third filter. Write the rule in the `ads-read.ts` header. This changes today's
    totals and export for brands with a disconnected account: say so in the handover.
  - New route `GET ads/days?from&to[&platform&accountId&campaignId]` (`ads.read`, `ADS_MAX_DAYS`). It calls `adsDays`
    with `liveAds` (no separate platform filter) plus an optional campaign filter of **platform + accountId +
    campaignId** together, so the read uses the `@@unique([brandId, platform, accountId, campaignId, day])` prefix. The
    campaign DTO already carries all three. One row per day and currency, never summed across currencies.
  - The chat's `foldAds` CTR and CPC maths (`server/chat/tools.ts`) moves into `ads-read.ts` as an export next to
    `totalsOf`, and the chat imports it, so no copy is left behind.
  - **Web:**
    - A daily chart above the campaign table: **spend bars and a ROAS line** (owner answer 9), **drawn in plain SVG,
      no chart library** (owner answer 24). One currency at a time, with a currency switch when there are several.
      The switch is client-side, with no refetch. Read the dataviz rules first. The chart is written once in
      DESIGN_SYSTEM so later charts (C metrics, E) reuse it.
    - A "Days" table under it, exportable (the existing export already has campaign days).
    - Clicking a campaign row opens that campaign's days in **a side panel reusing the Overview's Peek**
      (`components/workspace/peek.tsx`, owner answer 26), generalised additively so it mounts outside the Overview.
      No third panel component. The same panel later holds F and D.
    - The panel loads its days on open only, never from the page poll (`performance-tabs.tsx` polls only
      `data-sources`, which is correct). The tab's existing reloads on focus and after a sync stay as they are.
- **Reuse:** `adsDays`, `liveAds`, `totalsOf` (`server/data/ads-read.ts`), `foldAds` (`server/chat/tools.ts`),
  `ExportCsvButton`, `toCsv` / `toXlsx`, the range picker, Peek.
- **Size:** M (route S, web M).
- **Depends on:** nothing. It gets better with A (campaign status in the panel).
- **Docs:** DESIGN_SYSTEM (chart section, campaign panel), API_CONTRACTS (`ads/days`), HANDOVER.
- **Owner answers:** 9, 23, 24, 26. Nothing open.

### B: detailed task list (2026-12-08, branch `ads-days-view`), revised

First written at be35062, then revised the same day. The revision folds in:
- the four-lens review (`backups/reviews-1208/ads-b-plan-review.md`): every High (M1, C1, M2), every Medium (C2–C7,
  M3, M4, S1) and the Lows S2, P1, C8 and M5;
- the owner's binding answers B1–B6 and N1–N5 (`backups/reviews-1208/ads-b-owner-answers.md`).

**Decided (owner):**
- **B1:** two stacked charts on one day axis: spend bars on top, a ROAS line below, one shared hover. Plain SVG.
- **B2:** daily bars up to 92 days. Beyond that, bars per Monday week. The Days table stays daily (superseded 2026-12-08 by the owner: the table shows weeks too; the export stays daily).
- **B3:** CTR, CPC and CPM go in the Days table and the panel's totals. The campaign table gains CTR and CPC. The top
  totals keep their 5 figures.
- **B4:** a Days export, in CSV and in Excel, properly formatted.
- **B5:** the open campaign is in the URL as `?campaign=`, and Back closes the panel.
- **B6:** the weekly digest counts connected accounts only, like the tab.
- **N1:** the Days chart and table add Meta and Google into one figure per day, within a currency.
- **N2:** Excel money cells are `#,##0.00`, with the currency in its own Currency column. The existing campaign-day export
  gets the same formats.
- **N3:** a day that only some platforms have synced is still shown, marked "partial", naming the missing platform.
- **N4:** an opened campaign is not written to Recent.
- **N5:** the digest says "through <day>" for a platform that isn't synced to the end of the week.

**Builder choices (not product questions; listed so review can push back):**
- The chart's currency defaults to the one with the most spend in the range.
- CSV writes CTR as a ratio (0.0123). The same column is formatted `0.00%` in Excel.
- ~~A connected platform still in its first sync counts as "missing" on every day.~~ Superseded by the owner
  (2026-12-08): a first-sync platform is not "missing", so its days aren't partial. When no platform has synced any
  day, the tab says it is reading the history instead of drawing anything.

**Task 1 (server, TDD, DB tests on sma-testdb). One rule everywhere: connected accounts only (answer 23, B6).**
- `live` becomes a REQUIRED parameter of `adsSummary` (in `opts`), `adsCampaigns` and `adsExportRows` (M4).
  - `totals()` uses `liveAdBranches(live, true)` as `adsDays` does: the platform `IN`, the `OR` branches, and nothing
    when there is no branch.
  - The `live`-less code and `shownIn()` are removed, since this change orphans them.
- `adsSummary` forwards `live` to `shopRevenueOverSpend` (C5). `convertedSpend` gains an optional `clip` argument, used
  only from `shopRevenueOverSpend`, so the ratio's spend stops at each platform's `syncedThrough` like the totals beside
  it. Pacing doesn't pass it, so pacing is unchanged.
- The routes `ads/summary`, `ads/campaigns`, `ads/export` and `ads/days` each read `liveAds(scope)` once and pass it on.
- The rule is written in the `ads-read.ts` header.
- **Tests:**
  - The route tests in `tests/db/ad-day.db.test.ts` and `budgets.db.test.ts` seed `AdDay` rows without a source. They
    now seed a live `META_ADS` source with `syncedThrough` past the seeded days. This is expected, not a regression (C2).
  - Reader tests:
    - a switched-off account is left out;
    - days past `syncedThrough` are clipped;
    - a platform in its first sync gives nothing;
    - an empty `live` gives nothing.
  - One "agree" test: the summary totals, the campaign rows, the days, the export and the ratio's spend sum to the
    same figure (C5).
  - Route-level tests check that the routes pass `live` (C2).
- **Callers to update:** `tests/db/ads-platforms.db.test.ts` and `budgets.db.test.ts:186` (M4).

**Task 2 (server, TDD). Efficiency maths in one place; campaign DTO (B3, S2).**
- Move `foldAds` out of `server/chat/tools.ts` into `ads-read.ts` as `foldAdsDays(rows)`, exported next to `totalsOf`.
  The chat imports it and its output is unchanged.
- New `efficiencyOf(spend: Decimal, impressions: number, clicks: number)` returns
  `{ ctr: number | null; cpc: string | null; cpm: string | null }` (C4):
  - `ctr` is a ratio, 4 places, as the chat has it;
  - `cpc` and `cpm` are money strings, 2 places;
  - each is null on a zero divisor.
- `AdsCampaignDto` gains `ctr` and `cpc`. `campaignName` is cleaned once with `cleanTitle` in `adsCampaigns`'s mapping (S2).
- The chat's `adCampaigns` columns stay as they are.
- `shared/data-sources.ts` changes the same way in both repos.
- No mock change is needed in `tests/chat-ads-tools.test.ts`: its factory already spreads the real module (C8).

**Task 3 (server). `GET ads/days?from&to[&platform&accountId&campaignId]`.**
- `ads.read`, `ADS_MAX_DAYS`, `Cache-Control: private, no-store`.
- **Campaign filter (C6):**
  - zod: `platform` is one of `AD_BUDGET_PLATFORMS`; `accountId` and `campaignId` match `^[A-Za-z0-9_-]{1,64}$`;
  - all three ids or none, else 400;
  - a platform without a live branch, or an account not among its live `externalIds`, gives the empty answer without a
    query;
  - otherwise `adsDays(scope, range, live, campaign?)` ANDs `{ platform, accountId, campaignId }` with the live
    branches, so the clip still applies;
  - record an EXPLAIN on sma-testdb in the `ads-read.ts` header.
- **Response `AdsDaysDto`:**
  - `days: AdsDayDto[]`: one row per day and currency, platforms added (N1). Only days that have rows.
  - `AdsDayDto = AdsTotals & { day; impressions; clicks; ctr; cpc; cpm }` (M5).
  - `totals`: the same fields per currency over the range. The campaign panel's totals use them.
  - `synced: Partial<Record<AdBudgetPlatform, { from: string; through: string } | null>>` (C1):
    - one entry per live platform (only the filtered platform when there is a campaign filter);
    - null while the platform hasn't finished its first sync;
    - `through` is its `syncedThrough`;
    - `from` is, per live source, the earlier of its saved `settings.backfill.start` and its first `AdDay` day (a gap
      refill overwrites the plan start, and the first row covers that). The latest of those across the platform's
      sources is used.
- **The day grid (one pure helper in `shared/ads-days.ts`, in both repos, server-tested).**
  - `adsDayGrid(range, days, synced, currency)` gives every day in the range with one of three states:
    - **covered by every platform:** missing rows are 0;
    - **partial:** covered by some platforms, so the row is shown and `missing` names the others;
    - **unsynced:** covered by none, so there is no value: no bar, no zero.
  - `adsWeeks(grid)` gives Monday weeks for ranges over 92 days. ROAS and CPC are computed from the sums, never by
    averaging the days. A week is partial if any of its days is partial or unsynced, and the first and last weeks are
    marked when they are cut short (P1, B2).
  - The web chart, the Days table and the Days export all use these helpers, so they can't disagree.
- **Tests:**
  - 403 without `ads.read`; a bad range; a partial filter; a bad platform; an id that is too long;
  - another brand's campaign gives `[]`; a disconnected account gives `[]`;
  - the `Cache-Control` header;
  - a lagging second platform; a range longer than the backfill; a campaign on the lagging platform.
- **Ceiling:** each tab load now makes a third scan of the same rows (P1). That is fine at about 37k rows a year per
  platform. Say so next to the route.

**Task 4 (server). Days export (B4, N2).**
- `ads/export?format=xlsx|csv&view=days` on the existing route reuses `ads.read`, `exportAllowed`, the audit event
  (`metadata.view`) and the filename rule (`ads-days-<from>-<to>`).
- One row per day and currency, from the grid of Task 3. Partial days carry a Note ("Partial: Google Ads not synced");
  unsynced days are left out.
- Columns: Day, Currency, Spend, Impressions, Clicks, CTR, CPC, CPM, Purchases, Purchase value, ROAS, Cost per purchase,
  Note.
- **`toXlsx`** gains an optional `format` per column (`date` written as an Excel serial day with `yyyy-mm-dd`, `money`
  `#,##0.00`, `int` `#,##0`, `ratio` `0.00`, `percent` `0.00%`, `decimal` `#,##0.##`). Columns without one are written as
  today. Its other caller, `audit-reports/export`, is unchanged.
- The campaign-day export gets the same formats (N2). The values don't change.
- CSV: ISO dates, plain numbers with a dot, a Currency column, through `toCsv`.
- Tests: the `numFmt` and serial date in the sheet XML, `audit-reports`' sheet byte-identical, the CSV header and rows.

**Task 5 (server). Digest (B6, N5).**
- `adsSection` reads `liveAds` once and passes it to `adsSummary`. The digest's own `adsSynced` is removed.
  - `has`: a platform with live accounts.
  - Each platform's block is null ("no data yet") until it has a `syncedThrough`.
- New `through?: Partial<Record<"META" | "GOOGLE", string>>` when a platform's `syncedThrough` is before the week's end.
- The email line reads "Meta Ads (through 6 Dec): …". The web digest view shows the same.
- `shared/digest.ts` changes in both repos. `tests/digest-build.test.ts` mocks `liveAds`.

**Task 6 (web). Peek, generalised additively (M3, B5).**
- `usePeek` gets overloads:
  - `usePeek(item: PeekItem | null)` behaves as today;
  - `usePeek<I extends PeekBase>(item: I | null, keyOf: (i: I) => string)` is new.
- The four callers are untouched.
- `?campaign=` is read with `useSearchParams` on the Performance page; `useGuardedPeekParam` is not used:
  - the panel is read-only, so there is no unsaved guard;
  - it isn't written to Recent (N4);
  - `View` stays the Overview's.
- **Encoding (S1):** `?campaign=<PLATFORM>.<accountId>.<campaignId>`. Each part is checked as in Task 3. A malformed
  value is dropped with `replaceState`.
- **Opening** pushes a history entry (`history.pushState`, as the page's own tab and range use native history). Back
  pops it and the panel closes. Close calls `history.back()` when we pushed the entry; on a shared link it uses
  `replaceState` without the param.
- A range change keeps `?campaign=`. Switching to another tab drops it.

**Task 7 (web). Chart, Days table, campaign table, panel.**
- **`components/data/day-pair.tsx`** (client): the B1 chart, reusing `niceMax`, `column`, `compact` and `dayLabel` from
  `day-bars.tsx`. Their margins become an export there; `DayBars` and its callers are unchanged (M1).
  - One x scale for both plots: the same `W`, margins and band.
  - Spend bars use `--chart-1`. Partial bars are drawn at reduced opacity with a dashed outline, and unsynced days are
    empty.
  - The ROAS line is 2 px with gaps where ROAS is null.
  - A shared crosshair and a readout line ("12 Nov: spend €120.00 · ROAS 2.40 · partial: Google Ads not synced").
  - The pointer and the arrow keys move the focused day, with an `aria-live` readout.
  - Wide and narrow canvases, as `DayBars` does.
  - Weeks when the range is over 92 days.
- **Ads tab:**
  - `ads/days` is loaded in the tab's existing `Promise.all` (P1).
  - A currency switch (`SegmentedRadios`) appears when there are several currencies (M5).
  - The chart sits above the campaign table. The Days table follows, newest first, with these columns: Day, Spend,
    Impressions, Clicks, CTR, CPC, CPM, Purchases, Purchase value, ROAS, Cost per purchase. Partial rows carry their
    note.
  - The Days export buttons are Excel and CSV.
  - The campaign table gains CTR and CPC (B3). A campaign's name is a button that opens the panel.
- **States (C3):**
  - A live source still reading its history: "Reading the ad account's history: through <day>" instead of "No ad spend".
  - A range that ends after a platform's `syncedThrough`: "<platform> synced through <day>".
- **Panel (C7):**
  - `Peek placement="page"`, mounted beside the tab's body, so the tab's loading, 403 and error returns can't unmount it.
  - Crumb "Ads › Campaign". The title comes from the loaded campaign list (cleaned), else "Campaign", never from the URL.
  - Days are loaded with `useLoad`, its fetcher keyed on the ids and the range, so a range change refetches and a late
    answer is dropped. The data goes when the panel unmounts after its slide-out, not on close.
  - The panel's totals come from the response's `totals` and add CTR, CPC and CPM. It has the same currency switch
    (every currency of the campaign), the same chart and the same Days table.
  - A campaign that isn't live or isn't found shows "No days for this campaign in these dates."

**Task 8. Verify, screenshot, document.**
- Typecheck, lint and unit tests in both repos. DB tests on sma-testdb.
- A test stack on 3980/3981 with `GOOGLE_ADS_ENABLED=true` and seeded `AdDay`:
  - Meta: 120 days, two currencies on one campaign;
  - Google: lagging 3 days behind Meta;
  - a switched-off Meta account with spend, to show it is left out;
  - the cases above: lagging, a first sync, a range longer than the backfill.
- Screenshots at 1440, 1024 and 390 in `backups/sma-ads-b/screens`: the tab (30 days and 180 days, which gives weeks),
  the panel, a partial day's readout and the first-sync state.
- Docs:
  - DESIGN_SYSTEM: a chart section (`DayBars` as the pattern, the stacked pair and its shared hover), and the Peek on
    Performance with `?campaign=`.
  - API_CONTRACTS: `ads/days`, `view=days`, and the DTO fields.
  - HANDOVER: totals, export and digest now count connected accounts only, and a platform in its first sync shows
    nothing yet.

## C. Sync the Google Business Profile daily

- **Now:**
  - `server/google/business.ts` reads the profile, reviews (newest 50) and posts live from Google on each open,
    with a 45-second cache (`READ_TTL_MS`). Nothing is stored except the connection.
  - It serves the mobile Google screens. **The web has no reviews or profile screen** (only the Connections card).
    Since work is web-only now, the web screen is part of the gap.
  - The location picker is "the first connected location" (a ponytail in the file).
- **Gap:**
  - Stored reviews, so the app can show history beyond 50, count new reviews per day, alert on a bad review, and
    feed G.
  - The location's performance numbers (calls, direction requests, website clicks, searches) per day, stored daily
    (owner answer 8).
  - A web screen.
- **Approach:**
  - New `DataSourceKind` `GOOGLE_BUSINESS` (own migration).
  - **Deploy (High):** the enum value is additive, but the first row is not. Old EC2 code reads `DataSource` without a
    kind allow-list (`enqueueDailyDataSyncs`, `server/data/sources.ts:271`, uses `kind: { notIn: switchedOffKinds() }`;
    `listSources` and other readers do the same). An old Prisma client that reads a `GOOGLE_BUSINESS` row is expected
    to throw on the unknown enum value and take down the daily sweep for every brand. The shared Job table also lets
    the old EC2 worker pick a `data.sync` job for a kind it has no runner for. So: an off-by-default switch, kept off
    until EC2 runs the new code, and no `GOOGLE_BUSINESS` row written before then.
  - **A job-side reader, not the screen helpers.** `google/business.ts` functions take a `Scope` with a `userId`;
    `limit()` charges the per-brand `google:read:<brandId>` budget (30 a minute) that people use when they open the
    screen; and `google()` turns every failure into a `PublishingError`, which the job queue retries (maxAttempts 3)
    instead of stopping. A backfill paging 50 at a time would use the budget in seconds and give the screen 429s.
    - The sync gets its own thin client that returns `SyncStop` reasons (`rate_limited`, `reconnect`, …) the way
      `meta-ads.ts` and `google-ads.ts` do, with its own rate key or none (the job spread is enough).
    - Reuse only `google()`'s request part, `originalReviewText` and the location id.
    - Tokens come only through the existing connection helper (decrypt and refresh, `connections.ts:43-67`). Never
      copy a token into the `DataSource` row, `cursor` or job payload.
  - A `registerSync` runner reads, per location:
    1. **Reviews, updated since the cursor,** paged by `nextPageToken`, `orderBy=updateTime desc`, stopping at the
       cursor. Upserted into a new `GoogleReview` table: brandId, workspaceId, locationId, reviewId, rating, comment
       (original text via `originalReviewText`), author display name or null, createTime, updateTime, reply text,
       reply updateTime, `deletedAt`. Schema shape per Cross-cutting.
    2. **Daily metrics** from the Business Profile Performance API into a `BusinessDay` table: one call per
       location per day for all metrics, re-reading about the last 7 days (the figures arrive late).
  - **First backfill:** capped pages per run, paced, within the 240 s `DEADLINE_MS`, walking across chained jobs with a
    `nextPageToken` cursor saved in settings, like the ads backfill chain. Not everything in one run. Audit it once as
    `google.reviews.backfilled` (count only).
  - **Daily run** uses the cursor. **Weekly full pass** catches deleted reviews, spread over the week by source id
    (`spreadSecs` style), not all on one sweep (owner answer 15: a week's lag is fine).
  - **Deleted reviews** (owner answer 15): when a deletion is found, blank `comment`, author and reply text in the same
    write and keep the ids and rating for counts.
  - **Disconnect and location change** (owner answer 16): rows for a location that is no longer the connected one,
    and all rows on disconnect, are hidden at once and deleted after 30 days, so an accidental disconnect can be
    undone. Reads filter on `locationId = conn.externalAccountId`.
  - **Retention** (owner answer 4): reviews are stored while the profile is connected, and the CRM retention rule
    applies: add `GoogleReview` to `server/crm/retention.ts` with that rule's age.
  - **Live path** (owner answer 27): `businessReviews` reads the table once the source has completed a full sync,
    and live reads stop then. The live path stays only for a brand that hasn't synced yet; a comment says so. The
    response DTO stays the same (additive fields only), because mobile also calls this route.
  - **Bad-review alert:** not `recordEpisode` (`server/alerts/episode.ts` accepts only the `AdAlert` and `SeoAlert`
    tables and joins day episodes). A new 1–2 star review is a one-off event: write a notification deduplicated on
    (brandId, reviewId), with no episode.
  - **Indexes and paging:** keyset pagination on the web list (`updateTime desc, id`), `@@index([brandId, locationId,
    updateTime])`, and an index for `createTime` reads (new reviews per day, the alert), or one combined index. No
    offset paging, no "load all".
  - **Web:** a "Reviews" section (`inbox.read`) under Customers, with the reply box and the existing draft button
    (`server/customers/drafts.ts`, kind `review`; the draft route needs `content.create`).
  - **Personal data:** reviewer names and texts are public on Google, but storing them is new.
- **Verify against current API docs before building:** the Performance API method name
  (`locations/*:fetchMultiDailyMetricsTimeSeries`) and its quota; that it uses the same `business.manage` scope
  (`providers.ts:427`), so no new OAuth scope; that an old Prisma client throws on an unknown enum value; the Business
  Profile shared project quota (about 300 a minute per the comment in `business.ts`).
- **Reuse:** `registerSync`, the sources job, `businessConnection`, `google()`, `originalReviewText`, the connection
  helper, `server/crm/retention.ts`, the notification code.
- **Size:** L (sync M, web screen M, metrics S–M).
- **Depends on:** nothing technical. The EC2 deploy before the switch goes on.
- **Docs:** DATA_MODEL (`GoogleReview`, `BusinessDay`, `GOOGLE_BUSINESS`), INTEGRATIONS (new `DataSourceKind`, calls
  and quota), API_CONTRACTS (stored reviews route, sync settings), DESIGN_SYSTEM (Reviews section), HANDOVER (the
  switch and deploy order).
- **Owner answers:** 4, 8, 15, 16, 27. **Still open:** 29 (several locations per brand).

## D. Targeting and audience details per campaign

- **Now:** nothing. We read only campaign-level numbers.
- **Gap:** who each campaign is shown to. **Basics only (owner answer 7): locations, age, gender.** Interests,
  custom and lookalike audiences, placements, languages, keywords, devices and schedule are out of scope.
  - **Meta:** ad set targeting (locations, age, gender).
  - **Google:** campaign and ad group criteria for locations, age and gender.
- **Approach:**
  - **Read live when the campaign panel (B) opens.** Don't store it: targeting changes rarely, is only looked at, and
    is large. That keeps the sync cost flat.
  - **Ownership check first (High).** One Meta login or system token can see up to 50 ad accounts (`MAX_AD_ACCOUNTS`,
    `providers.ts:221-229`), and a Google manager login reaches many customers (`loginCustomerId: account.viaManager`).
    Passing the requested campaign id to the platform would let a user with `ads.read` on brand X read another client's
    targeting through the shared credential.
    - The route first looks up `AdCampaign` (or, before A exists, an `AdDay` row) where (workspaceId, brandId,
      platform, accountId, campaignId) match, and returns 404 when there is none.
    - Calls use only the stored `accountId` and `campaignId`, never the request's. Google also sends `customer_id`
      from the brand's chosen account.
    - Test: a campaign id from another brand returns 404 and makes no platform call.
  - **One account-level read per platform, cached** 15 minutes per (brandId, platform, accountId), so cost stays flat
    however many panels are opened; the route returns only the owned campaign's part.
    - **Meta:** `act_<id>/adsets?fields=campaign_id,name,targeting,status` filtered to active, paged, through
      `meta-ads.ts`. Only the location, age and gender parts of `targeting` are read; no `customaudiences` call.
    - **Google:** all campaigns' location, age-range and gender criteria (`campaign_criterion`,
      `ad_group_criterion`) in one `searchStream`. `geo_target_constant` names are global, not per brand: cache them
      by id for about 7 days.
    - `cachedRead` (`server/db/read-cache.ts`) has no single-flight, so two people opening at once both call. Accept
      it at today's scale and note it in a comment.
    - Charge the Google calls to the global counter, and limit per brand and per user (Cross-cutting).
  - **Advantage+ audience:** with `targeting_automation.advantage_audience = 1`, Meta's age and gender are
    suggestions, not limits. Detect it and print "Advantage+ audience (suggested: …)", never "Women 25–44" as fact.
  - **Performance Max** has no ad groups or `ad_group_criterion`; its signals are in `asset_group_signal`. Add a PMax
    branch, or show "targeting set by Google".
  - Shown as plain lines in the panel: "Women 25–44 · France, Belgium". Never raw JSON. Names through `cleanTitle`.
  - **Read-only (owner answer 7):** no targeting changes from the app. Meta is read-only by OAuth (`ads_read`).
    Google's `adwords` scope already allows changes, so Google's read-only boundary is the search-only helper that
    refuses `:mutate` (Cross-cutting), not the scope.
- **Verify against current API docs before building:** the Meta targeting fields for locations, age and gender, and
  `advantage_audience`; how PMax exposes (or doesn't) location targeting; the Google location, age-range and gender
  criteria field names on v26.
- **Reuse:** `meta-ads.ts` (`graph`, `classify`, pager), `google-ads.ts` (`search`, `classify`), `cachedRead`,
  `adsPickerLimit`, `hitRateLimit`.
- **Size:** S per platform (basics only).
- **Depends on:** B (the panel). The Google half's live check waits for `GOOGLE_ADS_ENABLED` on EC2.
- **Docs:** INTEGRATIONS (calls, quota, the read-only helper), API_CONTRACTS (targeting route), DESIGN_SYSTEM (panel
  lines), HANDOVER.
- **Owner answers:** 7, 11 (D is refused first when the Google budget runs low). Nothing open.

## E. ROAS and attributed sales per day

- **Now:**
  - The platforms report ROAS per campaign (`purchaseValue ÷ spend` from `AdDay`, the platform's own attribution):
    Meta uses each ad set's own attribution setting (`use_account_attribution_setting=true`, `meta-ads.ts:35`), not a
    fixed 7-day click / 1-day view; Google counts Purchase-category conversions (`google-ads.ts:261`), not per
    conversion action. The on-screen text says so.
  - The tab also shows a blended ratio, `shopRevenueOverSpend`: Shopify net sales without VAT ÷ all ad spend
    converted through ECB rates.
  - Nothing links an order to a campaign.
  - `ShopOrder` stores totals, `sourceName`, and (AskCart only) statuses and discount codes. `ShopOrderLine` stores
    line items with product ids (AskCart only).
  - `ORDER_FIELDS` (`server/data/shopify-orders.ts`) is a deliberate allow-list with no customer data. Adding a field
    is a privacy decision.
  - Nothing in `server/` deletes `ShopOrder` rows; `crm/retention.ts` covers messages, customers, deals and quotes
    only.
- **Gap:** for each day, the orders and revenue we can tie to each platform (and ideally campaign) from our own
  data, and ROAS from that next to the platform's.
- **Approach, in two steps:**
  1. **Capture the order's landing data** (owner answer 1: yes, landing source and matched campaign id only):
     - Shopify Admin GraphQL `customerJourneySummary` on `Order`.
     - **Last click reads `lastVisit`:** derive the fields from `lastVisit`, falling back to `firstVisit` only when
       `lastVisit` is null, and store which visit it came from. Ask only for `lastVisit` (+ `firstVisit` if the
       fallback is kept) to keep the query cost down.
     - The landing URL carries `gclid` / `gbraid` / `wbraid` for Google and `fbclid` for Meta, plus our UTMs.
     - Store only derived, non-personal fields on `ShopOrder`:
       - `landingSource` (google_ads / meta / other / unknown), from click id presence and then `utm_source`;
       - the campaign: only the matched campaign id, when `utm_campaign` matches a known `AdCampaign` for the brand
         (owner answer 20). The raw `utm_campaign` text is never stored; an unmatched value counts as `other`. Failure
         mode for the detailed plan: a campaign that isn't in `AdCampaign` yet when the order is captured (new
         campaign, sync not run) would stay `other` for good; match against `AdDay` campaign ids too, or re-match
         recent `other` orders after the campaign read;
       - the visit time and which visit (`firstVisitAt` is renamed to match).
     - **No visit data (null) counts as `unknown`, not `other`.** Orders the old EC2 worker syncs after the migration
       get null too. The raw SQL upsert names its columns (`shopify-orders-sync.ts:59-105`), so old code won't clear
       the new columns.
     - **The raw payload is never logged or kept:** one pure function in the fetch layer derives the fields and drops
       `customerJourneySummary` before anything else touches the object. Error paths (`console.warn`, Zod messages,
       job `lastError`) log only the order id and the error class. Test: no stored or logged string contains `http`.
     - Never the full URLs (they can hold emails in query strings) and never the click ids themselves.
     - **Query cost on the token path:** `ORDER_NODE_COST = 56` gives `ORDERS_PAGE = 14`; the journey adds about 5–9
       points an order, which would go over `MAX_QUERY_COST` (Shopify refuses over 1,000). Re-estimate, lower
       `ORDERS_PAGE` (about 12–13), and log `requestedQueryCost` as that file's TODO says.
     - **Late journeys:** `customerJourneySummary.ready` can be false for fresh orders, and the daily read goes by
       `UPDATED_AT`, which doesn't change when the journey fills. A separate re-read of journeys for orders from the
       last N days where `landingSource IS NULL`.
     - **Past orders** (owner answer 22): no history re-read. Data starts from the capture date, and the screen says
       so.
     - **AskCart must send it too.** The owner asks AskCart for the journey fields. The AskCart contract says AskCart
       sends only the derived fields, or we discard the rest on receipt. Until then those orders stay `unknown`.
     - Audit the setting change that turns journey capture on.
     - **Retention:** the new fields are not personal (no raw text) and live as long as the order row.
  2. **Attributed sales, computed on read (no rollup table).**
     - A `GROUP BY landingSource, campaign` variant built from the existing `brandBounds` / `countedOrders` /
       `NET_EX_VAT` fragments in `server/data/sales-read.ts`, keeping the `exVatMissing` caveat. Don't write a second
       net-ex-VAT formula: `exVat` is a whole-range aggregate with the `SHIPPING_TAXES_SINCE` caveat and can't be
       applied per order.
     - Bound the read by `processedAt` in UTC (`ShopOrder` has `@@index([brandId, processedAt])`), then group by day.
     - **Which day** (owner answer 12): orders are bucketed by **the ad account's day** for that platform
       (`settings.reportsIn`, Meta `timezone_name` / Google `customer.time_zone`), the same day `AdDay.day` uses, so
       attributed sales and spend cover the same 24 hours. The Sales tab keeps the brand's zone (`brandZone`,
       `server/brand-zone.ts`); a note on screen says the two days can differ.
     - **Campaign match:** the platform's campaign id. The owner adds `utm_campaign={{campaign.id}}` to Meta URL
       parameters and `{campaignid}` to Google through the **Final URL suffix**
       (`utm_source=google&utm_medium=cpc&utm_campaign={campaignid}`; not the tracking template, which must contain
       `{lpurl}`) (owner answer 2). Everything unmatched goes into one `other` key per platform.
     - Attributed ROAS = attributed net sales ÷ that platform's (or campaign's) spend, converted with `rateTable`. It
       sits beside the platform ROAS, not instead.
     - **Show the share of orders with `unknown` source next to the ratio.** Journey data is often missing (POS, draft
       and app orders; EU visitors who decline cookies; B&C is French), so attributed ROAS reads low.
     - Label it "from landing data, unverified": anyone can open the shop with `?fbclid=x` and buy. It is information
       only and never feeds budget actions (owner answers 2 and 17).
     - Ceiling note (`ponytail`): computing on read is fine to about 100k orders in a range; the upgrade path is an
       `AttributedDay` rollup. If that is ever built: one keyed job per brand per day (for example
       `attrib:<brandId>:<day>`, duplicates merge), queued only after a run that wrote orders in the last 30 days,
       never after history windows; the 30 days replaced in one transaction as `replaceAdDays` does; size about
       (campaigns + 1) × platforms × 365 rows a year; schema shape per Cross-cutting.
- **Model choice:** last click by landing source on the order's last visit is the honest first version. A
  multi-touch model needs visit history we don't have. Say so on screen.
- **Verify against current API docs before building:** `customerJourneySummary` field names and its scope (believed
  to be `read_orders`, already held; check whether it needs protected-customer-data approval); whether it is filled
  for every channel; `ready`; the per-order cost; the Google Final URL suffix and tracking template rules.
- **Reuse:** `brandBounds`, `countedOrders`, `NET_EX_VAT`, `exVatMissing` (`server/data/sales-read.ts`),
  `convertedSpend` (`server/ads/budgets.ts`), `rateTable`, the Shopify sync's cursor and history windows, `brandZone`
  (`server/brand-zone.ts`), the `shopRevenueOverSpend` "why" pattern, `cleanTitle` for any campaign text shown or
  given to the model.
- **Size:** L (capture M incl. AskCart coordination, attributed read M, screen S–M).
- **Depends on:** A (campaign ids to match); AskCart sending the journey fields (the owner asks); the owner adding
  the UTMs.
- **Docs:** DATA_MODEL (`ShopOrder` columns), INTEGRATIONS (journey field, AskCart contract), API_CONTRACTS
  (attributed views), DESIGN_SYSTEM (the ratio and its caveats on screen), HANDOVER.
- **Owner answers:** 1, 2, 12, 17, 20, 22. **Still open:** 30 (last click as the first model).

## F. Click a campaign to see its catalogue of products

- **Now:**
  - Nothing maps ads to products.
  - We hold the brand's catalogue (products imported from Shopify, `server/catalog/*`) and AskCart order lines with
    product ids (`ShopOrderLine`).
- **Gap:** for a campaign, the products it advertises (and, with E, the products it sold).
- **Approach, in the owner's order (owner answer 5):**
  1. **First: Google Shopping and Performance Max, from Shopping data.** `shopping_performance_view` (product item
     id, title, cost, clicks, conversions per campaign). One account-level query: `WHERE campaign.id IN (<active>)`,
     `segments.date DURING LAST_30_DAYS` (and a 7-day read), no date segment in the output (a products × 30 days
     answer can pass the client's 15 s per-call timeout). Item ids are Merchant Center offer ids;
     `segments.product_item_id` comes back lowercased (`shopify_fr_123_456`): match without regard to case.
  2. **Later: Meta, by URL matching.** Match each ad's destination URL against product URLs in the catalogue, by
     handle. One account-level `act_<id>/ads?fields=campaign_id,creative{…}` read filtered to active ads (no
     per-campaign walk), through `meta-ads.ts`'s pager and usage-header stop.
  - **Not built:** Meta catalogue mapping through `promoted_object.product_set_id`. **Never ask for
    `catalog_management`** (owner answer 18): it can create, edit and delete catalogues. The Meta ads connection
    keeps only `ads_read`, and the Facebook Page connection's token (`business_management`, `providers.ts:307`) is
    never borrowed.
  - Google campaigns that aren't Shopping or Performance Max (URL matching through `ad_group_ad.ad.final_urls`):
    open, owner question 31.
  - A new table `AdCampaignProduct` (brandId, workspaceId, platform, accountId, campaignId, productId, source:
    shopping|url). Schema shape per Cross-cutting. Refreshed daily for active campaigns (A) only.
    - **No per-day product rows** (owner answer 21; one Performance Max campaign over 2,000 products would be up to
      730k rows a year): the mapping plus rolling 7- and 30-day totals per campaign × product, top 200 products by
      cost per campaign.
  - Google calls charge the global counter; the product view is refused first when it runs low (owner answer 11).
  - The campaign panel (B) lists the products with their pictures from the catalogue. With E, it adds units sold
    from orders that landed from that campaign (needs `crm.read` as well).
- **Verify against current API docs before building:** `shopping_performance_view` fields on v26; the Shopify Google
  channel id format (`shopify_<country>_<product>_<variant>`); for the later Meta step, the creative URL fields
  (`link_url` / `object_story_spec`).
- **Reuse:** the catalogue tables and product pictures, `ShopOrderLine` product ids, the panel from B, A's campaign
  list (to limit the work to active campaigns), `meta-ads.ts` and `google-ads.ts` callers.
- **Size:** L (Google Shopping/PMax M first; Meta URL matching M later).
- **Depends on:** A and B; for "products sold", E. The Google half's live check waits for `GOOGLE_ADS_ENABLED` on EC2.
- **Docs:** DATA_MODEL (`AdCampaignProduct`), INTEGRATIONS (calls, quota), API_CONTRACTS (products route),
  DESIGN_SYSTEM (product list in the panel), HANDOVER.
- **Owner answers:** 5, 11, 18, 21. **Still open:** 31 (URL matching for other Google campaigns).

## G. Suggested replies to Google Business Profile reviews (drafts only)

- **Now:**
  - Manual reply: `PUT google/reviews/<id>/reply` (`publish.execute`), audited with its text. Google's call
    (`business.ts:160-168`) creates the reply or **replaces** an existing one.
  - AI drafting: `server/customers/drafts.ts` (kind `review`), route `customers/draft` (`content.create`),
    rate-capped per user (`drafts:user:${scope.userId}`, `drafts.ts:43`) and 60 an hour per brand, never sends.
  - Reading reviews needs `inbox.read`. Only mobile has a screen (see C).
  - No queue, no automatic drafts.
- **Gap:** automatic drafts for new reviews, an approval step, and a web place to see it.
- **Decided (owner answers 3, 10, 14):** **drafts only.** A person approves every reply; nothing is ever sent
  automatically. AI drafts only for reviews that arrive after the sync is switched on. No public AI label.
- **Approach:**
  - **Needs C** (stored reviews and a cursor): the job reacts to new reviews from the daily sync, not to live reads.
  - **Only new reviews:** draft only reviews whose `createTime` is after the source's first complete sync (store
    `settings.reviewsSince`), so C's backfill doesn't queue thousands of drafts.
  - **Draft settings per brand:** a signature, the language rule (review's language), banned phrases, and which star
    ratings get an AI draft.
  - **Flow:**
    - New review → draft with `drafts.ts` (kind review, plus brand context) → stored as a reply row (DRAFT) →
      notification to people with `publish.execute`, through the existing bell. No new polling loop.
    - A person edits if needed and approves; approving sends via `replyToReview` as that person.
  - **System path for automatic drafting** (drafting today assumes a person):
    - Automatic drafts have **their own hourly limit**, separate from people's drafts (owner answer 13; the figure
      is open, see the open list). Beyond it, no draft is made and the review waits for a person.
    - The draft row records that it was drafted automatically. The send is audited as today, with the approving
      person as the actor.
  - **Send safety** (a person's send can still race or overwrite):
    - At send time, read the review live. Refuse if it already has a reply (for example one a person posted from
      mobile or Google itself) and show it to the approver, or if the review changed since drafting.
    - "Changed since drafting" compares a hash of the review's comment text and rating taken at draft time, not
      `updateTime`: Google's review `updateTime` also changes when *our* reply changes.
    - Move the row to SENDING with one conditional `updateMany` (`where status = DRAFT`); only the winner calls
      Google, so two people approving at once send once. Discard is the same compare-and-set. One row per
      (brandId, reviewId), with a unique key.
  - **Not built (owner answer 3):** auto-send, its delay and stop, rating rules for sending, the keyword and model
    safety checks, and rules that enable sending. If auto-send is ever asked for, the security review's H2 and H3
    fixes (`backups/reviews-1207/ads-plan-security.md`) apply in full.
  - **Re-use the approval pattern, carefully:** check how content approvals work (`content.approve`, the workflow
    notifications in `server/notifications/workflow.ts`) before building a queue. A review reply may fit as a small
    content item type instead of a new table; decide in the detailed plan after reading that code. Either way,
    `content.approve` (held by Approver and `CLIENT_REVIEWER`, which "approves, but never publishes",
    `permissions.catalog.ts:24`) may only mark a reply approved; **sending always needs `publish.execute` from the
    person whose action triggers it**.
  - **Permissions:** see the route table. Changes to the draft settings are audited with before and after.
  - **Web:** the Reviews section from C gets a "Suggested replies" tab with approve, edit, discard.
- **Verify before building:** the `PUT …/reviews/{id}/reply` replace behaviour; that the EU AI Act check agrees no
  public label is needed when a person approves every reply.
- **Reuse:** `drafts.ts`, `replyToReview`, the notification and bell code, the audit events, `hitRateLimit`, the
  role matrix.
- **Size:** M–L (smaller without auto-send).
- **Depends on:** C.
- **Docs:** DATA_MODEL (reply row or content item type), API_CONTRACTS (suggested replies, draft settings),
  DESIGN_SYSTEM (Suggested replies tab), HANDOVER.
- **Owner answers:** 3, 10, 13, 14, 19 (moot: nothing auto-sends). **Still open:** 13 (the hourly figure), 32, 33.

## Row growth per brand per year (ceilings for comments)

- `AdDay`: campaigns × 365 per platform (100 campaigns gives 36.5k rows a platform), plus the Google 30-day rewrite
  churn `google-ads-sync.ts` already names.
- `AdCampaign`: one row per campaign ever seen, hundreds.
- `GoogleReview`: the location's review count, plus edits in place.
- `BusinessDay`: 365 × locations.
- `AdCampaignProduct`: campaigns × top N products, no per-day rows (see F).
- None needs partitioning.


## Owner questions

Questions 1–10 are the original ones (ordered by what blocks the most). 11–27 come from the four-lens review,
deduplicated. 28–33 are questions from the items that were not in the original list. The recommendations are the
ones put to the owner; the binding answers are in the next section.

1. May we store each Shopify order's landing source and matched campaign (no URLs, no click ids), and will you ask
   AskCart to send the order's customer journey fields (only the derived fields)?
   *Recommended:* no recommendation; a privacy decision for you.
2. Will you add `utm_campaign={{campaign.id}}` to Meta ad URL parameters, and the Final URL suffix
   `utm_source=google&utm_medium=cpc&utm_campaign={campaignid}` to Google, so orders can be matched to campaigns?
   *Recommended:* yes, with Google's Final URL suffix rather than the tracking template (a tracking template must
   contain `{lpurl}`).
3. Should any Google review reply be sent without a person approving it, and if so for which star ratings?
   *Recommended:* none; drafts only.
4. May we store Google reviews (reviewer name and text), and for how long?
   *Recommended:* no recommendation; a retention decision for you (the CRM rule today is 24 months).
5. Do you run Meta catalogue ads, Google Shopping or Performance Max today, and which matters first for the product
   view?
   *Recommended:* no recommendation; a fact about your accounts.
6. What counts as an "ongoing" campaign? For Meta: "campaign switched on" (one call), or "actually delivering" (also
   reads ad sets, more calls)? Google gives delivery status without extra calls.
   *Recommended:* switched on and not past its end date; show Google's delivery status where it is free.
7. Which targeting details matter: basics (locations, age, gender) or also interests and audiences? Is read-only
   enough, or will you want to change targeting from here later? (Meta's connection is read-only by permission. The
   Google connection's permission already allows changes; read-only there is enforced by our code, and changing
   targeting would be a much bigger step of building and checking, not a new permission.)
   *Recommended:* no recommendation; the first version can do the basics in about a day per platform.
8. Do you want the Business Profile's daily numbers (calls, direction requests, website clicks) stored too?
   *Recommended:* no recommendation.
9. Which two figures should the daily ads chart show first: spend and ROAS, or spend and purchases?
   *Recommended:* no recommendation.
10. Should replies drafted by AI say so publicly?
    *Recommended:* no recommendation; G waits for the EU AI Act check.
11. Google Ads daily call budget: Explorer allows 2,880 operations a day for all brands together, and the picker may
    use 2,000 per brand today. May we add one shared daily counter so the picker can't use up the sync's share?
    *Recommended:* yes; keep about 1,500 a day for the nightly syncs and lower the picker to about 300 per brand per
    day. (The correctness review proposed picker 1,000 a day and 1,880 for sync and panels; that only fits one
    brand.)
12. Attributed sales per day: bucket orders by the ad account's day (matches spend) or the shop's day (matches the
    Sales tab)?
    *Recommended:* the ad account's day.
13. Do automatic review drafts get their own limit, separate from people's drafts?
    *Recommended:* yes; 20 a day per location (the correctness review proposed 20 an hour per location), beyond which
    no draft is made and a person is notified.
14. Should AI draft replies only for reviews that arrive after the Business Profile sync is switched on, not for old
    ones?
    *Recommended:* yes, new reviews only.
15. When a reviewer deletes their review on Google: (a) erase our copy when we find it, and (b) is up to a week's
    delay in finding it acceptable (a weekly re-read of every review, spread across the week)?
    *Recommended:* (a) yes, blank the name and text at the sync that finds it and keep only the rating for counts;
    (b) yes, weekly.
16. When the Google Business Profile is disconnected or switched to another location, delete the stored reviews?
    *Recommended:* yes, after 30 days, so an accidental disconnect can be undone.
17. May attributed ROAS (from landing data, which anyone can fake) appear in alerts?
    *Recommended:* informational alerts only, never budget actions.
18. If Meta product mapping needs `catalog_management` (which can edit catalogues), should we ask for it?
    *Recommended:* no; use URL matching for Meta and Google Shopping data for Google.
19. Should a person's reply ever be replaced by an automatic one?
    *Recommended:* never; auto-send only when the review has no reply at send time.
20. Should we keep the raw `utm_campaign` text, or only the matched campaign?
    *Recommended:* only the matched campaign id; anything else becomes "other".
21. For Google Shopping products in F: spend per product per day, or last-7 and last-30-day totals per product?
    *Recommended:* rolling totals, top 200 products per campaign (per-day rows multiply storage by about 30 to 365).
22. Landing source for orders already stored: fill it in by reading the whole order history again over several days
    of syncs, or only from the day capture starts?
    *Recommended:* from the start date only, said on screen.
23. Should the Ads tab's totals, campaign table, new daily chart and export count only the ad accounts connected now,
    each up to its last synced day (as the chat does), or also the history of accounts since disconnected?
    *Recommended:* connected accounts only, the same everywhere; a disconnected account's history stays in the export
    only if you ask for it.
24. For the first chart in the web app, may we add a small chart library, or draw it ourselves in plain SVG?
    *Recommended:* plain SVG for the one bar + line chart (no new dependency); revisit if a third chart type is
    needed.
25. Once campaign objectives are read (A), should the "no purchases" alert fire only for sales-objective campaigns?
    This changes which alerts you get today.
    *Recommended:* yes, as a separate small change after A, announced in the handover.
26. Where should a campaign's drill-down open: a side panel over the Performance page (reusing the Overview's peek),
    a modal sheet, or a full page?
    *Recommended:* the side panel, reusing the Overview peek rather than building a new panel.
27. Once Google reviews are stored, may the app stop reading them live from Google (one source)?
    *Recommended:* yes, after the first complete sync; live stays only for a brand that hasn't synced yet.
28. Show each campaign's budget in the campaign list (A)?
    *Recommended:* no recommendation. (If yes: Meta budgets set on ad sets show "set per ad set", and Google shared
    budgets are never added up.)
29. Can one brand have several Business Profile locations, or is one location per brand enough for now?
    *Recommended:* no recommendation (today the app uses the first connected location).
30. Is last click (the order's last visit) acceptable as the first attribution model, said on screen?
    *Recommended:* yes; a multi-touch model needs visit history we don't have.
31. Where a campaign has no catalogue or Shopping data, is "products the ad links to" enough?
    *Recommended:* no recommendation.
32. For review replies: who approves, and how fast must a reply go out?
    *Recommended:* no recommendation on speed (it sets the auto-send delay; the plan's example is 2 hours). Approval
    needs `publish.execute` (see 33).
33. Permission keys for the new review-reply actions: editing or discarding a suggested reply, and stopping a
    scheduled auto-send, need `publish.execute` (people with `inbox.read` may flag "hold"); turning on any auto-send
    needs `publish.execute` and `integrations.manage`. Agree?
    *Recommended:* yes, as the security review proposes.

## Owner answers (2026-12-07 evening, binding)

From `backups/reviews-1207/owner-answers.md`, "Ads plan". The body above follows these.

| Q | Answer |
|---|---|
| 1 | Yes. Store the landing source plus the matched campaign id only. Never full URLs or click ids. The owner asks AskCart for the journey fields. |
| 2 | Yes. The owner adds `utm_campaign={{campaign.id}}` to Meta ads and `{campaignid}` to Google through the Final URL suffix. Attributed figures are labelled "unverified" and are information only, never used for budget actions. |
| 3 | Drafts only. A person approves every reply. |
| 4 | Store while connected. The CRM retention rule applies. |
| 5 | Google Shopping / Performance Max first, from Shopping data. Meta later, by URL matching. |
| 6 | Switched on and not past its end date. Show Google's delivery status where it costs nothing. Mark campaigns removed only after a complete read. |
| 7 | Basics only (locations, age, gender). One account-level read, cached 15 minutes. Read-only; Google calls go through a helper that refuses edits (`:mutate`). |
| 8 | Yes, store the daily profile numbers. |
| 9 | Spend + ROAS. |
| 10 | No public AI label. |
| 11 | One shared daily counter for every Google call. About 1,500 a day reserved for the nightly syncs; the picker drops to about 300 per brand a day; the targeting and product views are refused first. |
| 12 | The ad account's day. |
| 13 | Automatic drafts have their own hourly limit. The figure was not given (open). |
| 14 | Yes: AI drafts only for reviews that arrive after the sync is on. |
| 15 | (a) A review deleted on Google is blanked at the next sync, keeping the rating. (b) A weekly full re-read spread across the week is fine. |
| 16 | A disconnect or location switch deletes the stored reviews after 30 days. |
| 17 | Information only, never budget actions (from answer 2). |
| 18 | Never ask for `catalog_management`. |
| 19 | Moot: nothing is sent automatically (answer 3). The send-time "already has a reply" refusal stays as a safety check. |
| 20 | Matched campaign id only; unmatched `utm_campaign` text counts as "other". |
| 21 | Rolling 7- and 30-day totals, top 200 products per campaign. |
| 22 | From the capture date only; no history re-read. |
| 23 | The Ads tab (totals, table, chart, export) counts only the accounts connected now, as the chat does. |
| 24 | Plain SVG, no chart library. |
| 25 | Yes: the "no purchases" alert fires only for sales campaigns, as its own small change after A. |
| 26 | A side panel reusing the Overview's peek. |
| 27 | Yes: stop live reads after the first full sync. |


**Build notes (2026-12-08):** the day grid, partial/unsynced states and Monday weeks are computed on the server
(`adsDaysView` in `server/data/ads-read.ts`, Decimal sums), not in a `shared/ads-days.ts` helper; `shared/` carries
only the types and `ADS_WEEKS_AFTER` / `AD_ID`. The owner then raised the Performance page's custom-range cap to 366
days on every tab (with a "12 months" preset), so the weekly view is reachable; comparisons are hidden where the
period before starts ahead of the stored history (`previousCovered`).

### Still open after the answers

- **13 (figure):** the hourly limit for automatic review drafts. The correctness review proposed 20 an hour per
  location.
- **28:** show each campaign's budget in the campaign list (A)?
- **29:** several Business Profile locations per brand, or one for now?
- **30:** last click (the order's last visit) as the first attribution model, said on screen?
- **31:** for Google campaigns that aren't Shopping or Performance Max, match products by the ad's links, or leave
  them out?
- **32:** who approves review replies (any `publish.execute` holder, or named people), and is there a target time
  for a reply? (No auto-send delay exists any more.)
- **33 (narrowed):** editing or discarding a suggested reply needs `publish.execute` (or only `content.create`)?
  The auto-send parts are moot.
- **G draft settings:** which star ratings get an AI draft (all, or some)?

### Follow-up answers (2026-12-07 evening, binding)
- **Q13 + G draft settings:** automatic drafts get their own limit of 20 an hour per location, separate from the 60 an hour for people. Every new review gets a suggested draft, whatever its rating.
- **Q32 + Q33:** anyone with `publish.execute` approves, edits or discards suggested replies, as replying does today. No target reply time for now.
- **Q28:** yes, show each campaign's budget in A's list: daily or lifetime, in the account currency. It is empty when Meta sets the budget per ad set, and a Google shared budget is labelled "shared".
- **Q29:** one Business Profile location per brand for now.
- **Q30:** last click (the order's last visit) is the first model. The screen says "last click, unverified".
- **Q31:** MATCH BY LINKS. For Google campaigns that are not Shopping or PMax, a product counts when the ad's final URL is a product page (the owner's choice; the recommendation was to leave them out). It uses the same rolling totals and top-200 cap, and counts against the shared Google Ads counter.
