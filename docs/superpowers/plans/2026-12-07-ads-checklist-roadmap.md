# Ads checklist: roadmap for what is left

Written 2026-12-07. Revised the same day on branch `ads-plan-rev` (from server main bca64cb) with the four-lens review
(correctness, security, performance, maintainability; reports in `backups/reviews-1207/ads-plan-*.md`). Plan only:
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
| 3 | ROAS and attributed sales per day (E) | Needs Shopify order fields (a privacy decision) and Phase 1. |
| 4 | Campaign → product catalogue (F); review auto-replies (G) | Biggest. Each needs owner rules first. G needs C. |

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
| 1 | `ads-days-view` | B | server + web | no | owner answers 9, 23, 24, 26 | — |
| 2 | `ads-campaign-status-meta` | A (Meta) | server + web | **yes** (`AdCampaign`) | answer 6 | 1 |
| 3 | `ads-campaign-status-google` | A (Google) | server + web | no (table from 2) | 2; live check needs `GOOGLE_ADS_ENABLED` on EC2 | 2 |
| 4 | `ads-alert-objective` | A follow-up (`NO_PURCHASES`) | server | no | 2, answer 25 | 2 |
| 5 | `google-business-sync` | C (server) | server | **yes** (enum `GOOGLE_BUSINESS`, `GoogleReview` [+ `BusinessDay`]) | answers 4, 8, 15, 16 | 3 (one migration open at a time) |
| 6 | `web-reviews` | C (web) | web (+ server read route) | no | 5 | 5 |
| 7 | `ads-targeting` | D | server + web | no | 1 (panel); answer 7 | 1 |
| 8 | `order-landing-source` | E step 1 | server (+ AskCart contract) | **yes** (`ShopOrder` columns) | answers 1, 20, 22 | 5 |
| 9 | `attributed-sales` | E step 2 | server + web | no (computed on read) | 8; answers 2, 12, 17 | 8 |
| 10 | `campaign-products` | F | server + web | **yes** (`AdCampaignProduct`) | 2, 3, 1; answers 5, 18, 21 | 8 |
| 11 | `review-replies` | G | server + web | depends on the queue decision (`ReviewReply` table or a content item type) | 5, 6; answers 3, 10, 13, 14, 19 | 10 |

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
    call path charges: sync, picker, A, D, F. Part is reserved for the daily sync; the picker and D's live reads get
    a smaller share and are refused first. The split is owner question 11.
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
- **Rate limits for live reads** are per brand and per user: reuse `adsPickerLimit` with key
  `…:${brandId}:${userId}`, plus the global Google counter.
- **Tests:** every DB test on the local Docker `sma-testdb:55432`, never Neon. Mocks: new Google responses (campaign,
  criteria, `shopping_performance_view`) go into `tests/fixtures/google-ads/`; add `tests/fixtures/meta-ads/` once and
  use it for A, D and F (today the Meta mocks are inline in `ad-alerts`, `chat-ads-tools` and others); Shopify uses
  `tests/fixtures/shopify-fake.ts`.
- **Docs:** every item has a Docs line. Every branch updates HANDOVER with its Done / Still left checklist.

### Permission key per route

Existing keys are confirmed from the route files. Rows marked *proposed* are the security review's recommendation,
not decided; owner question 33 covers the G ones. No hard-coded roles; everything goes through the role matrix.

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
| G: stop a scheduled auto-send | *proposed* `publish.execute`; `inbox.read` holders may flag "hold" | |
| G: auto-reply rules | *proposed* `integrations.manage` **and** `publish.execute` when the rules enable any auto-send | see G |
| C: sync settings / metrics opt-in | *proposed* `integrations.manage` | |

## A. List all ongoing campaigns per platform

- **Now:**
  - `adsCampaigns` (`server/data/ads-read.ts`) lists only campaigns with an `AdDay` row in the range, so with spend
    or delivery.
  - No status is read: Meta's insights call doesn't ask for it, and `AdDay` has no column for it.
  - A campaign that is on but didn't spend is invisible. A paused one that spent last week looks the same as a live
    one.
- **Gap:** status per campaign, and campaigns with no spend.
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
    - An ACTIVE Meta campaign whose ad sets are all paused or finished doesn't deliver. "Delivering now" needs ad set
      statuses (more calls); see owner question 6.
    - Google gives delivery through `campaign.primary_status`.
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
    current users are alerted on. It is a separate small follow-up branch after A, only if owner question 25 says yes.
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
- **Owner questions:** 6, 25, 28.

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
  - **One rule for the whole tab** (owner question 23): summary, campaigns, days and export all use it. Additive: pass
    `live` from the routes, since the functions already accept it. No third filter. Write the rule in the
    `ads-read.ts` header.
  - New route `GET ads/days?from&to[&platform&accountId&campaignId]` (`ads.read`, `ADS_MAX_DAYS`). It calls `adsDays`
    with `liveAds` (no separate platform filter) plus an optional campaign filter of **platform + accountId +
    campaignId** together, so the read uses the `@@unique([brandId, platform, accountId, campaignId, day])` prefix. The
    campaign DTO already carries all three. One row per day and currency, never summed across currencies.
  - The chat's `foldAds` CTR and CPC maths (`server/chat/tools.ts`) moves into `ads-read.ts` as an export next to
    `totalsOf`, and the chat imports it, so no copy is left behind.
  - **Web:**
    - A daily chart above the campaign table, one currency at a time, with a currency switch when there are several.
      The switch is client-side, with no refetch. Which two figures: owner question 9. How it is drawn (small library
      or plain SVG): owner question 24. Read the dataviz rules first. Whatever is chosen is written once in
      DESIGN_SYSTEM so later charts (C metrics, E) reuse it.
    - A "Days" table under it, exportable (the existing export already has campaign days).
    - Clicking a campaign row opens that campaign's days. Which container (generalise the Overview's Peek
      `components/workspace/peek.tsx` additively so it mounts outside the Overview, reuse the modal `Sheet`
      `components/ui/sheet.tsx`, or a full page): owner question 26. No third panel component. The same place later
      holds F and D.
    - The panel loads its days on open only, never from the page poll (`performance-tabs.tsx` polls only
      `data-sources`, which is correct). The tab's existing reloads on focus and after a sync stay as they are.
- **Reuse:** `adsDays`, `liveAds`, `totalsOf` (`server/data/ads-read.ts`), `foldAds` (`server/chat/tools.ts`),
  `ExportCsvButton`, `toCsv` / `toXlsx`, the range picker, Peek or `Sheet`.
- **Size:** M (route S, web M).
- **Depends on:** nothing. It gets better with A (campaign status in the panel).
- **Docs:** DESIGN_SYSTEM (chart section, campaign panel), API_CONTRACTS (`ads/days`), HANDOVER.
- **Owner questions:** 9, 23, 24, 26.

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
  - Optionally the location's performance numbers (calls, direction requests, website clicks, searches) per day
    (owner question 8).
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
    2. **Optionally, daily metrics** from the Business Profile Performance API into a `BusinessDay` table: one call per
       location per day for all metrics, re-reading about the last 7 days (the figures arrive late).
  - **First backfill:** capped pages per run, paced, within the 240 s `DEADLINE_MS`, walking across chained jobs with a
    `nextPageToken` cursor saved in settings, like the ads backfill chain. Not everything in one run. Audit it once as
    `google.reviews.backfilled` (count only).
  - **Daily run** uses the cursor. **Weekly full pass** catches deleted reviews, spread over the week by source id
    (`spreadSecs` style), not all on one sweep (owner question 15).
  - **Deleted reviews:** when a deletion is found, blank `comment`, author and reply text in the same write and keep
    only the ids and rating for counts, or hard-delete (owner question 15).
  - **Disconnect and location change:** rows for a location that is no longer the connected one, and all rows on
    disconnect, are hidden and then purged (owner question 16). Reads filter on `locationId = conn.externalAccountId`.
  - **Retention:** add `GoogleReview` to `server/crm/retention.ts` with a stated age (owner question 4).
  - **Live path:** `businessReviews` reads the table once the source has completed a sync, and uses the live path only
    until then. A comment names when the live path can be deleted (owner question 27). The response DTO stays the
    same (additive fields only), because mobile also calls this route.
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
- **Size:** L (sync M, web screen M, metrics S–M if wanted).
- **Depends on:** nothing technical. The owner's retention answers. The EC2 deploy before the switch goes on.
- **Docs:** DATA_MODEL (`GoogleReview`, `BusinessDay`, `GOOGLE_BUSINESS`), INTEGRATIONS (new `DataSourceKind`, calls
  and quota), API_CONTRACTS (stored reviews route, sync settings), DESIGN_SYSTEM (Reviews section), HANDOVER (the
  switch and deploy order).
- **Owner questions:** 4, 8, 15, 16, 27, 29.

## D. Targeting and audience details per campaign

- **Now:** nothing. We read only campaign-level numbers.
- **Gap:** who each campaign is shown to.
  - **Meta:** ad set targeting (age, gender, locations, interests, custom and lookalike audiences, placements).
  - **Google:** campaign and ad group criteria (locations, languages, audiences, keywords for Search, devices,
    schedule).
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
    - **Meta:** `act_<id>/adsets?fields=campaign_id,name,targeting,status,optimization_goal` filtered to active,
      paged, through `meta-ads.ts`. Use the audience names inside `targeting.custom_audiences` when present; otherwise
      one `act_<id>/customaudiences?fields=id,name` call cached with the account. No per-audience calls.
    - **Google:** all campaigns' `campaign_criterion` and `ad_group_criterion` (location, language, user_list, keyword,
      device) in one `searchStream`. `geo_target_constant` names are global, not per brand: cache them by id for
      about 7 days.
    - `cachedRead` (`server/db/read-cache.ts`) has no single-flight, so two people opening at once both call. Accept
      it at today's scale and note it in a comment.
    - Charge the Google calls to the global counter, and limit per brand and per user (Cross-cutting).
  - **Advantage+ audience:** with `targeting_automation.advantage_audience = 1`, Meta's age, gender and interests are
    suggestions, not limits. Detect it and print "Advantage+ audience (suggested: …)", never "Women 25–44" as fact.
  - **Performance Max** has no ad groups or `ad_group_criterion`; its signals are in `asset_group_signal`. Add a PMax
    branch, or show "targeting set by Google".
  - Shown as plain lines in the panel: "Women 25–44 · France, Belgium · Interests: Home decor …". Never raw JSON.
    Names through `cleanTitle`.
  - **Read-only:** Meta is read-only by OAuth (`ads_read`). Google's `adwords` scope already allows changes, so
    Google's read-only boundary is the search-only helper (Cross-cutting), not the scope.
- **Verify against current API docs before building:** the Meta targeting fields and `advantage_audience`; whether
  `targeting.custom_audiences` carries `{id, name}` (then no `customaudiences` call and no permission question);
  whether `ads_read` covers `customaudiences`; the PMax `asset_group_signal` shape; the Google criteria field names on
  v26.
- **Reuse:** `meta-ads.ts` (`graph`, `classify`, pager), `google-ads.ts` (`search`, `classify`), `cachedRead`,
  `adsPickerLimit`, `hitRateLimit`.
- **Size:** M (both platforms), S per platform for a first version (locations, age, gender only).
- **Depends on:** B (the panel). The Google half's live check waits for `GOOGLE_ADS_ENABLED` on EC2.
- **Docs:** INTEGRATIONS (calls, quota, the read-only helper), API_CONTRACTS (targeting route), DESIGN_SYSTEM (panel
  lines), HANDOVER.
- **Owner questions:** 7 (which details; read-only or change later).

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
  1. **Capture the order's landing data** (owner question 1 first):
     - Shopify Admin GraphQL `customerJourneySummary` on `Order`.
     - **Last click reads `lastVisit`:** derive the fields from `lastVisit`, falling back to `firstVisit` only when
       `lastVisit` is null, and store which visit it came from. Ask only for `lastVisit` (+ `firstVisit` if the
       fallback is kept) to keep the query cost down.
     - The landing URL carries `gclid` / `gbraid` / `wbraid` for Google and `fbclid` for Meta, plus our UTMs.
     - Store only derived, non-personal fields on `ShopOrder`:
       - `landingSource` (google_ads / meta / other / unknown), from click id presence and then `utm_source`;
       - the campaign: only the matched campaign id when `utm_campaign` equals a known `AdCampaign.campaignId` for the
         brand (owner question 20). If the raw text is kept, only when it matches `^[A-Za-z0-9 _.\-{}]{1,100}$` with
         no `@`; otherwise null and the order is `other`;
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
     - **Past orders:** owner question 22 (from the capture start only, or re-read the whole history over several
       days of syncs, about 560 orders a run on the token path).
     - **AskCart must send it too.** The AskCart contract says AskCart sends only the derived fields, or we discard
       the rest on receipt. Until then those orders stay `unknown`.
     - Audit the setting change that turns journey capture on.
     - **Retention:** the new fields live as long as the order row. If raw `utm_campaign` text is kept, it gets the
       24-month CRM rule.
  2. **Attributed sales, computed on read (no rollup table).**
     - A `GROUP BY landingSource, campaign` variant built from the existing `brandBounds` / `countedOrders` /
       `NET_EX_VAT` fragments in `server/data/sales-read.ts`, keeping the `exVatMissing` caveat. Don't write a second
       net-ex-VAT formula: `exVat` is a whole-range aggregate with the `SHIPPING_TAXES_SINCE` caveat and can't be
       applied per order.
     - Bound the read by `processedAt` in UTC (`ShopOrder` has `@@index([brandId, processedAt])`), then group by day.
     - **Which day** (owner question 12): `AdDay.day` is the ad account's day (`settings.reportsIn`, Meta
       `timezone_name` / Google `customer.time_zone`); the brand's zone is `brandZone` (`server/brand-zone.ts`; don't
       use the second `brandTimeZone` in `sources.ts`). Dividing one by the other mixes two 24-hour windows. Either
       bucket by the ad account's zone, or show ratios only for ranges of 7 days or more.
     - **Campaign match:** the platform's campaign id (recommend `utm_campaign={{campaign.id}}` in Meta URL parameters
       and the Google **Final URL suffix** `utm_source=google&utm_medium=cpc&utm_campaign={campaignid}`; a tracking
       template must contain `{lpurl}`, so not that), else the campaign name, else platform-level only. Everything
       unmatched goes into one `other` key per platform, so a typo never makes a new key.
     - Attributed ROAS = attributed net sales ÷ that platform's (or campaign's) spend, converted with `rateTable`. It
       sits beside the platform ROAS, not instead.
     - **Show the share of orders with `unknown` source next to the ratio.** Journey data is often missing (POS, draft
       and app orders; EU visitors who decline cookies; B&C is French), so attributed ROAS reads low.
     - Label it "from landing data, unverified": anyone can open the shop with `?fbclid=x` and buy. It never feeds
       automatic budget actions (owner question 17).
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
- **Depends on:** A (campaign ids to match); an owner privacy decision; AskCart sending the journey fields; the
  advertiser adding UTMs.
- **Docs:** DATA_MODEL (`ShopOrder` columns), INTEGRATIONS (journey field, AskCart contract), API_CONTRACTS
  (attributed views), DESIGN_SYSTEM (the ratio and its caveats on screen), HANDOVER.
- **Owner questions:** 1, 2, 12, 17, 20, 22, 30.

## F. Click a campaign to see its catalogue of products

- **Now:**
  - Nothing maps ads to products.
  - We hold the brand's catalogue (products imported from Shopify, `server/catalog/*`) and AskCart order lines with
    product ids (`ShopOrderLine`).
- **Gap:** for a campaign, the products it advertises (and, with E, the products it sold).
- **Approach, three sources in order of reliability:**
  1. **Meta catalogue campaigns** (Advantage+ catalogue ads): one account-level `adsets` read for
     `promoted_object.product_set_id`, then `GET <product_set_id>/products?fields=retailer_id,name`, paged. Match
     `retailer_id` to the Shopify variant or product id our catalogue holds. Refresh product sets weekly or when the
     set id changes, not daily.
     - **No write-capable scope.** `catalog_management` can create, edit and delete catalogues. The Meta ads
       connection holds only `ads_read`; don't borrow the Facebook Page connection's token (`business_management`,
       `providers.ts:307`). If `ads_read` can't read the product set, use URL matching (source 3) for Meta instead
       (owner question 18).
  2. **Google Shopping and Performance Max:** `shopping_performance_view` (product item id, title, cost, clicks,
     conversions per campaign). The best data of the three. One account-level query: `WHERE campaign.id IN
     (<active>)`, `segments.date DURING LAST_30_DAYS`, no date segment in the output (a products × 30 days answer can
     pass the client's 15 s per-call timeout). Item ids are Merchant Center offer ids; `segments.product_item_id`
     comes back lowercased (`shopify_fr_123_456`): match without regard to case.
  3. **Anything else:** match each ad's destination URL against product URLs in the catalogue, by handle. One
     account-level `act_<id>/ads?fields=campaign_id,creative{…}` read filtered to active ads (no per-campaign walk);
     Google `ad_group_ad.ad.final_urls`, and `asset_group.final_urls` for Performance Max.
  - A new table `AdCampaignProduct` (brandId, workspaceId, platform, accountId, campaignId, productId, source:
    catalogue|shopping|url). Schema shape per Cross-cutting. Refreshed daily for active campaigns (A) only.
    - **No per-day product rows** (one Performance Max campaign over 2,000 products would be up to 730k rows a year):
      the mapping plus rolling totals (last 7 / 30 days per campaign × product), top N products by cost per campaign
      (for example 200). Owner question 21.
  - Calls go through the shared pagers and the usage-header stop; Google calls charge the global counter.
  - The campaign panel (B) lists the products with their pictures from the catalogue. With E, it adds units sold
    from orders that landed from that campaign (needs `crm.read` as well).
- **Verify against current API docs before building:** whether `ads_read` can read `promoted_object` and the product
  set; the Meta creative URL fields (`link_url` / `object_story_spec`); `shopping_performance_view` fields on v26;
  the Shopify Google channel id format (`shopify_<country>_<product>_<variant>`); typical product-set sizes.
- **Reuse:** the catalogue tables and product pictures, `ShopOrderLine` product ids, the panel from B, A's campaign
  list (to limit the work to active campaigns), `meta-ads.ts` and `google-ads.ts` callers.
- **Size:** L (Google Shopping M, Meta catalogue M, URL matching M).
- **Depends on:** A and B; for "products sold", E. The Google half's live check waits for `GOOGLE_ADS_ENABLED` on EC2.
- **Docs:** DATA_MODEL (`AdCampaignProduct`), INTEGRATIONS (calls, scopes, quota), API_CONTRACTS (products route),
  DESIGN_SYSTEM (product list in the panel), HANDOVER.
- **Owner questions:** 5, 18, 21, 31.

## G. Automate replies to Google Business Profile reviews

- **Now:**
  - Manual reply: `PUT google/reviews/<id>/reply` (`publish.execute`), audited with its text. Google's call
    (`business.ts:160-168`) creates the reply or **replaces** an existing one.
  - AI drafting: `server/customers/drafts.ts` (kind `review`), route `customers/draft` (`content.create`),
    rate-capped per user (`drafts:user:${scope.userId}`, `drafts.ts:43`) and 60 an hour per brand, never sends.
  - Reading reviews needs `inbox.read`. Only mobile has a screen (see C).
  - No rules, no queue, no auto-send.
- **Gap:** rules for which reviews get a reply and how, an approval step, safety checks, and a web place to see it.
- **Approach:**
  - **Needs C** (stored reviews and a cursor): the job reacts to new reviews from the daily sync, not to live reads.
  - **Only new reviews:** draft only reviews whose `createTime` is after the source's first complete sync (store
    `settings.reviewsSince`), so C's backfill doesn't queue thousands of drafts (owner question 14).
  - **Brand settings:** which star ratings are auto-drafted, which are auto-sent (default: none; drafts only), quiet
    hours, a signature, the language rule (review's language), and banned phrases.
  - **Flow:**
    - New review → draft with `drafts.ts` (kind review, plus brand context) → stored as a reply row (DRAFT) →
      notification to people with `publish.execute`, through the existing bell. No new polling loop.
    - Approve sends via `replyToReview`.
    - Auto-send only for ratings the owner opted in, and only after a delay so a person can stop it. The delay is a
      job with `runAt` on the existing queue, not a sweep that polls the table.
  - **System path for the job** (drafting and sending today assume a person):
    - Auto-drafts use their own limit, separate from people's drafts (owner question 13). Beyond it, no draft is made
      and a person is notified.
    - The audit for an automatic send has `actorUserId: null` (nullable, `schema.prisma:458`) plus
      `metadata.automatic = true`, `ruleVersion`, and `approvedByUserId` when a person approved. Never borrow the
      approver's or connector's id.
  - **Send safety (High):**
    - At send time, read the review live. Refuse if it already has a reply (a person's reply is never replaced,
      owner question 19), or if the review changed since drafting.
    - "Changed since drafting" compares a hash of the review's comment text and rating taken at draft time, not
      `updateTime`: Google's review `updateTime` also changes when *our* reply changes.
    - Move the row to SENDING with one conditional `updateMany` (`where status = APPROVED/SCHEDULED`); only the
      winner calls Google. Stop is the same compare-and-set to CANCELLED. The job is idempotent per
      (brandId, reviewId), with a unique key.
  - **Content safety:**
    - Never auto-send for 1–3 stars, or for reviews that mention health, safety, refunds, legal words, staff names or
      a competitor.
    - The checks can only block, never allow: auto-send needs the rating rule **and** the keyword list **and** the
      model check to pass. The model reads the reviewer's text, which can try to push it to "safe"; any error or
      timeout means hold.
    - Check the draft deterministically before sending: no URLs, emails or phone numbers, no currency amounts or
      percentages, no banned phrases, and a length cap. Otherwise it goes to a person.
    - A daily cap per location.
    - Every sent reply is audited (already) and marked automatic or approved by.
  - **Re-use the approval pattern, carefully:** check how content approvals work (`content.approve`, the workflow
    notifications in `server/notifications/workflow.ts`) before building a queue. A review reply may fit as a small
    content item type instead of a new table; decide in the detailed plan after reading that code. Either way,
    `content.approve` (held by Approver and `CLIENT_REVIEWER`, which "approves, but never publishes",
    `permissions.catalog.ts:24`) may only mark a reply approved; **sending always needs `publish.execute` from the
    person whose action triggers it**.
  - **Permissions:** see the route table. Saving rules that enable any auto-send needs `publish.execute` **and**
    `integrations.manage` through the matrix, so a custom role can't grant itself publishing. Every rule change is
    audited with before and after (`google.reviewRules.changed`) and shown in the activity log.
  - **Web:** the Reviews section from C gets a "Suggested replies" tab with approve, edit, discard.
- **Verify before building:** the `PUT …/reviews/{id}/reply` replace behaviour; the EU AI Act check for automated
  public replies (disclose AI drafting?).
- **Reuse:** `drafts.ts`, `replyToReview`, the notification and bell code, the audit events, `hitRateLimit`, the
  role matrix, the job queue's `runAt`.
- **Size:** L.
- **Depends on:** C; owner rules; the EU AI Act check.
- **Docs:** DATA_MODEL (reply row or content item type), API_CONTRACTS (suggested replies, rules), DESIGN_SYSTEM
  (Suggested replies tab), HANDOVER.
- **Owner questions:** 3, 10, 13, 14, 19, 32, 33.

## Row growth per brand per year (ceilings for comments)

- `AdDay`: campaigns × 365 per platform (100 campaigns gives 36.5k rows a platform), plus the Google 30-day rewrite
  churn `google-ads-sync.ts` already names.
- `AdCampaign`: one row per campaign ever seen, hundreds.
- `GoogleReview`: the location's review count, plus edits in place.
- `BusinessDay`: 365 × locations.
- `AdCampaignProduct`: campaigns × top N products, no per-day rows (see F).
- None needs partitioning.

## Owner questions

**Answers pending; the owner is answering 2026-12-07 evening; answers will be appended in an 'Owner answers'
section.**

Questions 1–10 are the original ones (ordered by what blocks the most). 11–27 come from the four-lens review,
deduplicated. 28–33 are questions from the items that were not in the original list.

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
