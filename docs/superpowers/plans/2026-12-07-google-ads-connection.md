# Google Ads connection: implementation plan

Written 2026-12-07 on branch `google-ads` (fresh from main `8003c27`). Plan only: no code, no migrations run.
Revised the same day after the four-lens review (correctness + security, performance + maintainability). Web +
server only.

Goal: Google Ads to the same standard as Meta Ads. Connect, choose an ad account, sync campaign days into `AdDay`
every day, and let the Ads tab, summary, campaigns, export, budgets, digest, chat tools and alerts show Google next
to Meta.

## Facts from the owner (2026-12-07)

- **Cloud project behind `GOOGLE_CLIENT_ID`:**
  - The Google Ads API is at **Explorer** access (granted 2026-12-07, after being at Test): 2,880 operations a day
    on production accounts, 15,000 a day on test accounts. Basic needs brand verification and is not planned for
    now.
  - A project that loses that access answers real accounts with `CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION`.
- **OAuth consent screen:**
  - **In production**, External, **unverified**, at 3 of 100 users. Branding is not verified yet.
  - The `adwords` scope is added under Data Access.
  - Being "In production" means refresh tokens don't expire after 7 days. Being unverified means people see
    Google's "unverified app" warning, and the 100-user cap applies.
- **Switch:** `GOOGLE_ADS_ENABLED=true`. No developer token, no `GOOGLE_ADS_LOGIN_CUSTOMER_ID`: the picker records
  each account's manager.

## The developer token is gone

- Since 2026-09-09 the `developer-token` header is "optional and ignored by the API servers". A future major version
  will reject it (Google Ads developer blog, 2026-09).
- The access level belongs to the Cloud project that owns the OAuth client.
- Levels:
  - Test: test accounts only.
  - Explorer: 2,880 operations a day on production accounts.
  - Basic: 15,000 a day. Needs brand verification.
  - Standard: no daily cap. Needs an audit.
- We never send the header.

## Env

| Variable | Meaning |
|---|---|
| `GOOGLE_ADS_ENABLED` | `true` turns the feature on. Unset: no button, routes 404, no sync queued, no Google call. |
| `GOOGLE_ADS_API_BASE` | Optional. Default `https://googleads.googleapis.com`. Outside production it may also be `http://localhost:<port>` or `http://127.0.0.1:<port>` (the mock). No credentials, query or fragment. Checked at startup in every environment (`instrumentation.ts`, `worker/main.ts`), like `pinterestApi()`. |
| `GOOGLE_ADS_REDIRECT_URI` | Optional, as for the other providers (`envPrefix`). Default `/api/v1/integrations/google_ads/callback`. |

**Where it may be on:**
- Only after the new server **and** worker run against that database (see "Deploy order").
- Local dev points at Neon today. So the switch stays off in local dev until EC2 runs the new code. Use a separate
  Cloud project if dev must try it earlier.

## Facts checked against Google's docs (2026-12-07)

Verified:
- **Version:** latest is **v26** (released 2026-10-14, sunset November 2027). Minor versions share the major's sunset.
- **REST call:**
  - `POST {base}/v26/customers/{customerId}/googleAds:searchStream` with body `{ "query": "<GAQL>" }` and
    `Authorization: Bearer <token>`.
  - The response is a JSON array.
- **`login-customer-id` header:** the manager's id, digits only. Needed when a manager reaches a client account,
  not when the login is a user of the account itself.
- **Account listing:**
  - `GET {base}/v26/customers:listAccessibleCustomers` lists the accounts the login reaches directly.
  - Clients under a manager: `SELECT customer_client.id, customer_client.descriptive_name,
    customer_client.currency_code, customer_client.time_zone, customer_client.manager, customer_client.status,
    customer_client.level FROM customer_client WHERE customer_client.level <= 1`, run against the manager.
- **Field names that exist:**
  - `metrics.cost_micros`, `metrics.impressions`, `metrics.clicks`, `metrics.conversions`,
    `metrics.conversions_value`, `metrics.all_conversions`;
  - `segments.date`, `segments.conversion_action_category`;
  - `campaign.status`, `campaign.advertising_channel_type`.
- **`all_conversions`** is a double and counts every conversion action.
- **Errors:**
  - `AuthenticationError`: `OAUTH_TOKEN_INVALID`, `GOOGLE_ACCOUNT_COOKIE_INVALID`.
  - `AuthorizationError`: `USER_PERMISSION_DENIED`, `CUSTOMER_NOT_ENABLED`,
    `CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION` (v25+; `ACTION_NOT_PERMITTED` before).
  - `QuotaError.RESOURCE_EXHAUSTED`.
  - `InternalError`: `INTERNAL_ERROR`, `TRANSIENT_ERROR`.

**Settled in Task 0** (2026-12-07, from Google's v26 docs; no live account was available, so nothing here is
recorded from a real answer, and the fixtures in `tests/fixtures/google-ads/` are built from the docs):
- U1. **Verified.** `metrics.conversions` and `conversions_value` are DOUBLE and count only actions with
  `include_in_conversions_metric` true (fields/v26/metrics).
- U2. **Verified, with a correction.** `segments.conversion_action_category` is selectable with `campaign`,
  `metrics.conversions`, `conversions_value`, `all_conversions`, and **not** with `cost_micros`, `impressions` or
  `clicks`: two queries. A segment in WHERE **must also be in SELECT** (only date segments are exempt), so the
  purchases query selects `segments.conversion_action_category` too (fields/v26/segments, reporting/segmentation).
- U3. **Verified.** The fields exist on `customer`, and `customer` is an attributed resource of `campaign`, so its
  fields could ride on the spend query. Kept as its own call anyway: a window with no campaign rows would then carry
  no currency, zone or status, and an account must be checked even when it spent nothing. 3 calls a run stays.
- U4. **Partly verified.** A JSON array, camelCase keys (rest/common/search). int64 as JSON strings is **not stated**
  (examples show `"impressions":"0"`); the client accepts a string or a number. An `error` element mid-stream over
  REST is **not stated**; the client treats one as `failed`.
- U5. **Verified.** 401 / 403 / 429 / 400 / 500 / 503 per the canonical code table; the detail is
  `details[@type=…v26.errors.GoogleAdsFailure].errors[].errorCode.<group>` (best-practices/understand-api-errors).
  The outer `{ error: { code, message, status, details } }` wrapper is the standard Google REST shape, not shown on
  that page.
- U6. **Verified for searchStream:** one request is one operation whatever its batches; rejected requests count too.
  `listAccessibleCustomers` isn't named; the general rule makes any other request one operation
  (best-practices/quotas). Explorer: 2,880 a day on production accounts, 15,000 on test accounts.
- U7. **Unverified** (not stated in the docs). Kept as the working assumption; the 30-day re-read is the owner's
  choice either way.
- U8. **Retry delay verified:** `errors[].details.quotaErrorDetails.retryDelay` (QuotaErrorDetails). Daily caps are
  `RESOURCE_EXHAUSTED`, per-second ones `RESOURCE_TEMPORARILY_EXHAUSTED`; both are `rate_limited`. **When the daily
  cap resets is not stated.**
- U9. **Unverified.** `CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION` = "Test access only" (get-started/common-errors);
  whether listing fails too isn't stated. The project now has Explorer, so this only matters if access drops.
- U10. **Verified:** with a segment selected, all-zero rows are left out (reporting/zero-metrics). The client takes a
  zero row too.
- U11. **Unverified** (not stated). Negative values are stored as given.

## Decisions

1. **One connection per Google login.**
   - `IntegrationConnection` has provider `GOOGLE_ADS`, `externalAccountId` = Google `sub`, `displayName` = the
     email.
   - The chosen account lives on the `DataSource`: `externalId` = the 10-digit customer id,
     `settings.loginCustomerId` = its manager id or absent.
   - Why not one per account, like Meta: each Google account needs its own `login-customer-id`, and one login can
     reach hundreds of accounts.
2. **`AdDay` is reused** with `platform = "GOOGLE"`. The column and enum value exist (`20261126120000`).
   `accountId` = the customer id. Every read filters by platform.
3. **"Purchases" = Purchase-category conversions only** (U2). The columns then mean the same as Meta's, and ROAS
   compares. The footnote says so. Owner question 1: confirmed.
4. **`AdDay.purchases` becomes `Decimal(12,2)`,** because Google's conversions are fractional (U1). Meta's integers
   convert losslessly. Owner question 2: decimals kept, so Task 1a goes ahead. Stored and sent at 2 places; every
   place that shows the count to a person (web, digest, alert and chat wording) shows 1 decimal when it isn't whole.
5. **Google re-reads 30 days every day** (`GOOGLE_ATTRIBUTION_DAYS = 30`, U7). Meta re-reads 7. Owner question 5:
   confirmed.
6. **Exactly one window of at most 30 days per sync call.**
   - Daily: the last 30 days.
   - Backfill: 180 days in six 30-day windows, oldest first, chained by `sources.ts`.
   - A searchStream returns whole or fails, so "write only a window read in full" holds without paging.
7. **Calls per run: 3** (customer info, spend, purchases).
   - Daily: 3. Backfill: 6 × 3 = 18.
   - U3 would allow the customer fields on the spend query, but they are kept as their own call (see U3).
8. **One Google account per brand,** like Meta. Choosing another switches the old source `OFF`; its rows stay.
9. **The version is pinned in one constant** (`GOOGLE_ADS_VERSION = "v26"`).
10. **Read-only API.** `googleAdsCall` builds only two URL shapes: `…/customers/<id>/googleAds:searchStream` and
    `…/customers:listAccessibleCustomers`. Any other path is a thrown bug, so `:mutate` can't be called by mistake.
11. **Disconnect doesn't revoke at Google.** One login's grant is shared with its other Google connections (same
    OAuth client), and revoking would cut them too. This matches Meta and the `disconnect` ponytail.

## Existing code to reuse (no parallel copies)

| Need | Reuse | Change |
|---|---|---|
| OAuth code exchange, refresh | `googleToken`, `googleRefresh` (`server/integrations/providers.ts`) | none |
| Adapter shape | the `youtube` adapter (no `include_granted_scopes`, checks the granted scope) | new `googleAds` beside it |
| Token, forced refresh on 401 | `accessToken(conn, { force })`, `markReconnect`; the `youtubeAccess` current/renew pattern (`server/services/publishing.ts:123-135`) | `GOOGLE_ADS` joins the 5-minute refresh-ahead list |
| Env URL check | `pinterestApi()` (`server/integrations/pinterest-api.ts`), called in `instrumentation.ts` and `worker/main.ts` | same shape for `googleAdsApi()` |
| Sync job, windows, backfill, Sync now, status | `registerSync`, `dailyWindow`, `zoneToday`, `backfillPlan`, `enqueueBackfill`, `stopReason`, `enqueueDailyDataSyncs`, `requestSourceSync` (`server/data/sources.ts`) | skip `GOOGLE_ADS` when the switch is off |
| Window types | `CampaignDay`, `AdDayResult`, `AdWindow`, `StopReason` (`server/data/meta-ads.ts`) | move to `server/data/ad-window.ts` |
| Sync runner, writes, settings, backfill plan | the META_ADS runner, `replaceAdDays`, `chunks`, `AdSettings`, `adsBackfillPlan`, `enqueueAdsBackfill` (`server/data/meta-ads-sync.ts`) | move to `server/data/ad-sync.ts` as one `adSyncRunner`; Meta registers through it |
| Choosing the account | the transaction in `chooseMetaAdAccount` (`server/integrations/meta-ads.ts`) | `saveAdSource` in `server/data/ad-sources.ts` |
| Picker errors and rate limit | `MetaAdsError`, `metaAdsProblem`, `limit` (`server/integrations/meta-ads.ts`) | one `AdsPickerError`, `adsProblem(error, label)`, `adsPickerLimit`; the Meta routes switch to them |
| Live sources | `liveSources(scope, kind)` (`server/data/sources.ts`) | `liveAdSources(scope, kinds)`; `liveSources` becomes a wrapper |
| Account list cache | `cachedRead`, `forgetRead`, `readKey` (`server/db/read-cache.ts`) | new `readKey.googleAdsAccounts(connectionId)` |
| Reads, budgets, FX, alerts | `ads-read.ts`, `budgets.ts`, `fx.ts`, `server/ads/alerts.ts` | per platform (Tasks 6–8) |
| Shared types to web | `npm run sync:shared` (`scripts/sync-shared.mjs`) | run with `WEB_DIR` = the web worktree, `MOBILE_DIR` = a scratch folder |

## Ground rules for every task

- Every task ends with server `npx tsc --noEmit` clean and `npm test` green. Tasks touching the DB also end with
  `npm run test:db` green.
- DB tests run on the local Docker `sma-testdb:55432` only, in a fresh database dropped afterwards. Never Neon,
  never `apps/server/.env`.
- Unit tests stub `fetch` like `tests/meta-ads.test.ts`. No test calls Google. The egress guard stays on
  (`NODE_USE_ENV_PROXY=1 HTTP(S)_PROXY=http://127.0.0.1:9 NO_PROXY=localhost,127.0.0.1`).
- A DTO field is added in the task that first produces it.
- `google_later` stays in the shared type until its last reader (web `ad-budgets.tsx`) drops it in Task 9b.

## Tasks

### Task 0: Settle the unverified facts, fixtures, mock

- **Files:**
  - `tests/fixtures/google-ads/*.json` (new).
  - `scripts/mock-google-ads.mjs` (new): a small local server that answers `listAccessibleCustomers` and
    searchStream from the fixtures. It can return each error kind on demand (`?fail=` per customer id).
- **What:**
  - Settle U1–U11 from Google's reference pages: field pages, the "selectable with" list of
    `segments.conversion_action_category`, the REST error format, the quota page.
  - Any project level can read test accounts, so a Google Ads **test manager account with one client** can be queried for
    real. If the owner provides one, run each query once from a machine outside the dev servers, and save the
    answers (ids and names replaced) as fixtures.
  - If U2 is false, the purchase query reads `segments.conversion_action` instead. One more small query reads
    `conversion_action.category`. The client filters in memory (4 calls a run; restate the ceiling).
- **Done-check:**
  - Each U-item is marked verified or rewritten in this plan.
  - Fixtures exist for: accessible customers, `customer_client` (direct + manager + sub-manager), `customer`,
    spend, purchases, a stream with an `error` element, and each error kind.
  - The mock serves them.

### Task 1a: Decimal purchases (Meta only, no Google yet)

Owner question 2 answered: decimals kept, so this task goes ahead.

- **Files:**
  - `prisma/schema.prisma`; migration `…_ad_day_purchases_decimal`.
  - `server/data/ads-read.ts`: lines 26, 44, 99, 122, 156, 165: `totalsOf`, `totals`, `adsDays`, `adsCampaigns`,
    `adsExportRows`.
  - `server/ads/alerts.ts`: lines 90, 142, 168, 172. `r.purchases === 0` and `> 0` are always false or true on a
    Decimal. They become `.isZero()` and `.gt(0)`; sums use `.plus`.
  - `server/chat/tools.ts`: `foldAds`.
  - `server/digest/build.ts` (purchases figure).
  - `shared/data-sources.ts` (docs only: purchases may be fractional).
  - `tests/db/ad-day.db.test.ts` (new).
- **What:**
  - `ALTER TABLE "AdDay" ALTER COLUMN "purchases" TYPE DECIMAL(12,2) USING "purchases"::numeric`.
  - Add `@@index([brandId, platform, day])` in the same migration. `ads-read.ts` names it as the upgrade. Never
    edit `20261125123000_ad_day`.
  - Every reader takes Decimal purchases. JSON output stays a number: whole numbers print whole, otherwise 2
    places. Text for people (digest, alert and chat wording, web) shows 1 decimal when not whole (owner).
  - `replaceAdDays` writes Meta's integer as a decimal string.
- **Lock note:** `ALTER COLUMN TYPE` rewrites `AdDay` under an ACCESS EXCLUSIVE lock, and the index build blocks
  writes. Prisma runs migrations in a transaction, so `CONCURRENTLY` isn't available. The table holds a few thousand
  rows today: well under a second. Run it with the deploy, not during the sync sweep.
- **Tests:**
  - `ad-day.db.test.ts`: purchases 3 → 3.00; sums over fractional rows; the Meta fixtures give identical summary,
    campaigns, days, export, alerts and chat numbers before and after.
  - The alert rules on Decimal purchases, including a zero-purchase day still raising NO_PURCHASES.
- **Done-checks:**
  - tsc, unit tests, DB tests green.
  - **main's DB tests run unchanged against a DB migrated with this task.** This shows the old code still reads
    the new column, or exposes that it doesn't (then the deploy order below must replace the old server in the
    same step).
  - **EXPLAIN (ANALYZE, BUFFERS)** of the summary groupBy and `adsCampaigns` on a DB seeded with
    2 platforms × 200 campaigns × 366 days (146,400 rows). It must use the new `(brandId, platform, day)` index and
    read only the brand's range. Record the timings in the task note.

- **Done (2026-12-07), notes:**
  - `CampaignDay.purchases` became a decimal string (Meta's client returns its integer as `"3"`), so one write
    path serves both platforms. `purchaseCount` (ads-read) turns a sum into the DTO number; `purchasesShown`
    (shared) rounds to 1 decimal for text people read (the digest email now uses it).
  - main (`8003c27`) with its own client ran its whole DB suite (919 tests) on a database migrated with this task:
    green. The old code reads the decimal column, so deploy step 1 can run before step 2.
  - EXPLAIN (ANALYZE, BUFFERS) on 2 brands × 2 platforms × 200 campaigns × 366 days (292,800 rows; 146,400 for
    the brand read): the Meta summary groupBy and `adsCampaigns` use `AdDay_brandId_platform_day_idx`, 18,200 rows,
    1,240 buffers, 4 ms and 21 ms. A groupBy with **no** platform filter seq-scans the table (11 ms here, but it
    grows with every brand): Task 6's both-platform reads must say `platform IN (…)` (then a bitmap scan on the
    new index, 23 ms for 36,400 rows).

### Task 1b: Enums, shared kinds, provider adapter, switch

Together, because tsc breaks otherwise: `PROVIDERS` is a `Record<OAuthProvider, …>`, and `DATA_SOURCE_SLUGS` /
`READ_KEY` are `Record<DataSourceKind, …>`.

- **Files:**
  - Prisma: `prisma/schema.prisma`; migrations `…_google_ads_provider`
    (`ALTER TYPE "IntegrationProvider" ADD VALUE 'GOOGLE_ADS'`) and `…_google_ads_source_kind`
    (`ALTER TYPE "DataSourceKind" ADD VALUE 'GOOGLE_ADS'`), each its own migration. Postgres can't use an added
    value in the same transaction.
  - Shared: `shared/data-sources.ts`: `DATA_SOURCE_KINDS`, `DATA_SOURCE_SLUGS.GOOGLE_ADS = "google-ads"`,
    `READ_KEY.GOOGLE_ADS = "ads.read"`, `AD_SOURCE_KINDS`, `AD_PLATFORM_OF`.
  - `server/integrations/google-ads-api.ts` (new): `googleAdsApi()`, `googleAdsEnabled()`, `GOOGLE_ADS_VERSION`.
  - `server/integrations/providers.ts`: the `googleAds` adapter, `PROVIDERS.GOOGLE_ADS`,
    `PROVIDER_SLUGS.google_ads`.
  - `server/services/connections.ts`: refresh-ahead list, `listProviders`, `startConnect`, `completeConnect`.
  - `instrumentation.ts`, `worker/main.ts`: call `googleAdsApi()` at startup.
  - Connect routes:
    - `app/api/v1/workspaces/[workspaceId]/brands/[brandId]/connections/start/route.ts` (zod enum);
    - `…/connections/route.ts` (`MANAGE_ONLY`);
    - `app/api/v1/integrations/[provider]/callback/route.ts` (message).
  - Web worktree: create `backups/sma-google-ads/web` (branch `google-ads` from web main) **before** the first
    `npm run sync:shared`. Run it with `WEB_DIR=../web` and `MOBILE_DIR` set to a scratch folder, then web
    `check-shared`.
- **What:**
  - **`googleAdsApi()`:** returns the base, or throws at startup when `GOOGLE_ADS_API_BASE` isn't
    `https://googleads.googleapis.com` (or localhost / 127.0.0.1 over http outside production), or carries
    credentials, a query or a fragment.
  - **`googleAdsEnabled()`:** `GOOGLE_ADS_ENABLED === "true"`. It is checked in:
    - `listProviders()` (`configured: false`);
    - `startConnect` (refuses);
    - `completeConnect` (refuses with `ConnectionError`, so a connect started before the switch went off saves
      nothing);
    - and, in later tasks, the picker routes, the daily sweep, Sync now and the runner.
    - **Not in `providerConfig`:** a null config makes `accessToken` treat every refresh as refused and mark the
      connection for reconnect. `refreshExpiringTokens` would then break every Google Ads connection within a day
      of switching off.
  - **Adapter:**
    - Label "Google Ads"; keys `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`.
    - Scopes `openid`, `email`, `https://www.googleapis.com/auth/adwords`.
    - The YouTube authorize URL: offline, `prompt=consent`, no `include_granted_scopes`.
    - `refresh: googleRefresh`.
  - **`exchange`:**
    1. `googleToken`.
    2. Refuse when `adwords` wasn't granted, with a fixed text.
    3. Read userinfo for `sub` and email.
    4. Call `listAccessibleCustomers` **through `googleAdsCall` and its `classify`** (Task 3 code, so this task
       ships a minimal `googleAdsCall`), never `call()`.
    5. Turn each outcome into fixed text, never Google's:
       - zero accounts: "This Google login has no Google Ads accounts.";
       - the not-approved code (U9): "Google Ads isn't fully set up on this server yet. Ask your administrator.";
       - anything else: "Google didn't answer. Try again in a minute."
    6. Return one `ConnectedAccount`.
  - **`accessToken`:** `GOOGLE_ADS` joins the 5-minute refresh-ahead with `GOOGLE` and `GOOGLE_BUSINESS`.
  - **`MANAGE_ONLY`** gets `GOOGLE_ADS`. **Callback:** "Google Ads (<email>)".
- **Tests:** `tests/google-ads-connect.test.ts`:
  - The authorize URL has `adwords` and no `include_granted_scopes`.
  - A refused scope; zero accounts; the not-approved code.
  - Each exchange error gives fixed text.
  - Switch off: `configured: false`, `startConnect` and `completeConnect` refuse, and **`accessToken` still
    refreshes** a `GOOGLE_ADS` token without marking reconnect.
  - `googleAdsApi()` accepts and refuses the right values in production and outside it.
  - No log line carries a token or URL.
- **Done-check:** tsc, unit and DB tests green. With the switch unset, `listProviders()` equals today's output plus
  one `configured: false` row.

- **Done (2026-12-07), notes:**
  - `server/data/google-ads.ts` ships with this task holding the whole call layer of Task 3: `googleAdsCall`
    (id checks, the two URL shapes, headers, renew on 401, retries, `classify`), `GoogleAdsStop` and
    `listAccessibleCustomers`. Task 3 adds the window, the account list and their tests.
  - At connect the token is fresh, so the exchange's `renew` hands back the same token: a second 401 is "Google
    didn't answer", not a reconnect.
  - `listProviders()` with the switch unset: today's rows plus `{ GOOGLE_ADS, "Google Ads", configured: false }`.

### Task 2: Shared ad-sync plumbing (Meta only, no behaviour change)

- **Files:**
  - New: `server/data/ad-window.ts` (types), `server/data/ad-sync.ts`, `server/data/ad-sources.ts`,
    `server/integrations/ads-picker.ts`.
  - Changed: `server/data/meta-ads-sync.ts` (shrinks to the Meta `read` function and its registration),
    `server/integrations/meta-ads.ts`, the two Meta picker routes, `server/data/sources.ts`.
  - Tests: `tests/meta-ads-connect.test.ts` (its line-13 mock of `@/server/data/meta-ads-sync` moves to
    `@/server/data/ad-sync`).
- **What:**
  - **`ad-sync.ts`:**
    - `AdSettings` (`currency`, `reportsIn`, `loginCustomerId?`, `backfill?`).
    - `adsBackfillPlan(zone, windowDays, now?)`.
    - `enqueueAdsBackfill(source)`.
    - `replaceAdDays(source, platform, currency, chunk)` and `chunks(days, size)`.
    - `adSyncRunner({ platform, attributionDays, label, read })`: the META_ADS runner body made generic. `read(ctx,
      settings, window)` returns an `AdWindow`. The runner checks currency and zone against settings, maps the stop
      reason, marks reconnect, writes kept chunks, and returns the outcome.
    - Meta registers `registerSync("META_ADS", adSyncRunner({ platform: "META", attributionDays: 7, label: "Meta",
      read: metaRead }), { afterRun: enqueueAdAlerts })`.
  - **`ad-sources.ts`, `saveAdSource(scope, { kind, externalId, connectionId, label, settings })`:**
    - Owns its transaction.
    - "Same account, same connection, and same `currency`, `reportsIn` and `loginCustomerId`, and on" → no change.
    - Otherwise: other sources of the kind go OFF, the old chain's pending backfill jobs are dropped, and the source
      is upserted with `syncedThrough: null`.
    - Queues the backfill after commit. Returns the id.
  - **`ads-picker.ts`:** `AdsPickerError(message, status)`, `adsProblem(error, label)`,
    `adsPickerLimit(scope, key, perMin)`. Meta keeps 10 a minute and its messages word for word; `metaAdsProblem`
    and `MetaAdsError` are removed.
  - **`liveAdSources(scope, kinds)`:** one query. Per kind `{ externalIds, syncedThrough, offCount }`.
    `liveSources(scope, kind)` becomes `(await liveAdSources(scope, [kind]))[kind]`. There is no combined
    `syncedThrough`.
- **Tests:** all existing Meta tests unchanged and green (`meta-ads`, `meta-ads-connect`, `meta-ads-token`,
  `meta-ads-state.db`, `data-sources.db`, `budgets.db`, `ad-alerts.db`). New unit tests for `adsBackfillPlan` with
  window sizes 7 and 30.
- **Done-check:** tsc, unit and DB tests green. `git grep MetaAdsError` finds nothing. The Meta picker answers are
  byte-identical in tests.

- **Done (2026-12-07), notes (follow the code):**
  - `adSyncRunner` also takes `chunkDays` (Meta 7, Google 30): the write chunks follow the platform's window.
  - `adsBackfillPlan(zone, windowDays, now?)` as planned; Meta passes `CHUNK_DAYS`.
  - `adsProblem(error, { label, slug })` and `adsPickerLimit(key, perMin, asked)`: Meta's 429 names "Meta" and its
    reconnect text "Meta Ads", so both names are passed. Meta's routes pass `META_ADS_PICKER`.
  - `meta-ads.ts` re-exports the window types from `ad-window.ts`, so existing imports keep working.
  - The disabled-account log line is now `[ads] <label> ad account disabled`.

### Task 3: The Google Ads client (`server/data/google-ads.ts`)

Pure: no prisma import.

- **`googleAdsCall(access, customerId, loginCustomerId, query, signal)`:**
  - `access` is `{ current(), renew() }`, like `youtubeAccess`.
  - Validates `customerId` and `loginCustomerId` against `^\d{10}$` and every date against `DAY` **before** they
    reach the URL, a header or GAQL. Throws a bug error otherwise.
  - Only the two allowed URL shapes (Decision 10).
  - Token in `Authorization`; `login-customer-id` only when set; 15 s timeout combined with the job's `ctx.signal`.
  - **On 401 or any `authenticationError`:** call `access.renew()` (`accessToken(conn, { force: true })`) once and
    retry.
    - If the renew throws `ReconnectNeeded`, the stop is `reconnect` (accessToken has marked it).
    - A second 401 after a renew is `failed`, not reconnect: `accessToken` hands back the old token on a network
      blip (`connections.ts:73-78`), so the job retries later.
  - Retries `RETRIES = 2` on network, 5xx, `INTERNAL_ERROR` and `TRANSIENT_ERROR`, with backoff 1 s and 4 s.
  - Logs only our reason, the HTTP status and the error code name.
- **`classify(status, body)` → `StopReason | null`, mirroring Meta's:**
  - `reconnect`: only after the renew above.
  - `permission`: 403 or `authorizationError`.
    - `CUSTOMER_NOT_ENABLED` also sets `disabled`.
    - `CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION` / `ACTION_NOT_PERMITTED` set `projectNotApproved`, logged once a
      run.
  - `rate_limited`: 429 or `quotaError`. A retry delay in the details (U8) is logged, not waited for.
  - `failed`: 400 `queryError` / `requestError` (our bug), a stream element carrying `error`, JSON that won't parse,
    or anything unknown.
- **`fetchGoogleAdWindow(access, { customerId, loginCustomerId }, from, to, signal)` → `AdWindow`:**
  - Exactly **one** window of at most 30 days (Decision 6). No inner chunk walk, no `MAX_MS`, no `capped`.
  - Calls:
    1. **Customer:** currency, zone, status, test flag. Status not `ENABLED` → `permission` + `disabled`.
    2. **Spend:** `SELECT campaign.id, campaign.name, segments.date, metrics.cost_micros, metrics.impressions,
       metrics.clicks FROM campaign WHERE segments.date BETWEEN '<from>' AND '<to>'`.
    3. **Purchases:** `SELECT campaign.id, campaign.name, segments.date, metrics.conversions,
       metrics.conversions_value, segments.conversion_action_category FROM campaign WHERE segments.date BETWEEN …
       AND segments.conversion_action_category = 'PURCHASE'` (U2: a WHERE segment must be selected too).
  - Merge on (campaign, date). A purchases-only row gets spend 0. The name comes from either query.
  - `days` lists every day of the window. A day with no rows has no campaigns (U10).
  - **Numbers:**
    - Money: `cost_micros` → `Decimal(micros).div(1e6).toDecimalPlaces(2, Decimal.ROUND_HALF_EVEN)`.
    - Conversions and value: `Decimal(String(v)).toDecimalPlaces(2, ROUND_HALF_EVEN)`.
    - Impressions and clicks become integers.
    - Only NaN or Infinity is `failed`. A negative conversion count or value (U11) is stored as Google reports it,
      so sums match Google's.
- **`listGoogleAdAccounts(access, signal)`:**
  1. `listAccessibleCustomers`.
  2. Per seed (at most 20), `customer_client WHERE level <= 1` with `login-customer-id` = the seed.
  3. Sub-managers at level 1 are queried one level further, at most 10 sub-managers in all.
  - Overall deadline 30 s.
  - Collects non-manager, `ENABLED` clients: id, name, currency, zone, test flag, `viaManager`.
  - A client reached directly wins over the same client via a manager (no header needed).
  - **Per-seed errors are skipped:** `CUSTOMER_NOT_ENABLED` or `USER_PERMISSION_DENIED` on one seed drops that seed
    only.
  - **These stop the whole list:** not-approved, reconnect, quota, and the deadline.
  - **More than 50 reachable accounts** → refused with "This Google login can reach N ad accounts; at most 50 can
    be listed. Use a login with only this business's accounts." This matches Meta's `tooManyAdAccounts`
    (owner question 3).
- **Tests:** `tests/google-ads.test.ts`, on the Task 0 fixtures:
  - Headers: no `developer-token`, the login header only when set.
  - Id and date validation refused before any fetch.
  - Only the two URL shapes.
  - 401 → one renew → success; 401 twice → failed; renew refused → reconnect.
  - Each error class; a stream element with `error`; bad JSON.
  - Micros rounding half-even; fractional and negative conversions; a purchases-only row.
  - The picker: direct + manager + sub-manager, de-dup, a skipped seed, >50 refused, deadline.
  - **Fetch counts pinned:** a daily run = 3, a 30-day window = 3, a picker open with 2 seeds and 1 sub-manager =
    1 + 2 + 1.
- **Done-check:** tsc and unit tests green. No prisma import. Every log line holds only reason, status and code
  name.

- **Done (2026-12-07), notes:**
  - The purchases query selects `segments.conversion_action_category` (U2).
  - `fetchGoogleAdWindow` refuses a window over 30 days (`MAX_WINDOW_DAYS`) as a bug, and returns no days on any
    stop (one window, read whole or not at all).
  - Number fields are taken as a JSON string or a number (U4 not stated).
  - A sub-manager's clients are read with the top manager (the seed) as `login-customer-id`, and that seed is their
    `viaManager`: it reaches the whole tree.
  - Too many accounts is its own error, `TooManyGoogleAdAccounts` (the client stays free of the picker module).
  - `readCustomer` is exported for the picker's PUT check.

### Task 4: Choosing the account (picker module + routes)

- **Files:**
  - `server/integrations/google-ads.ts` (new).
  - `server/db/read-cache.ts` (`readKey.googleAdsAccounts`).
  - Routes (new): `app/api/v1/workspaces/[workspaceId]/brands/[brandId]/google-ads/accounts/route.ts` (GET) and
    `…/data-sources/google-ads/route.ts` (PUT).
  - Shared: `GoogleAdAccountDto = { id, name, currency, timeZone, viaManager: string | null, testAccount }`,
    `GoogleAdAccountsDto = { accounts }`, `ChooseGoogleAdAccountBody = { connectionId, customerId }`.
- **What:**
  - Both routes need `integrations.manage` and return 404 when the switch is off. The connection is loaded by id +
    brand + workspace + provider `GOOGLE_ADS`.
  - **GET:**
    - `adsPickerLimit(…, 3)` per brand and person.
    - The list comes from `cachedRead(readKey.googleAdsAccounts(connectionId), 10 min, …)`.
    - `?refresh=1` forgets the cache first and still counts against the limit.
    - Errors through `adsProblem(error, "Google Ads")`: reconnect → 409; not approved → 503 "Google Ads isn't fully
      set up on this server yet. Ask your administrator."; too many accounts → 409 with its text; others → 502.
  - **PUT:**
    - Body `{ connectionId, customerId }`, with `customerId` matching `^\d{10}$`.
    - The account must be in the cached list. `loginCustomerId` = its `viaManager`, never taken from the body.
    - Then **one `customer` query** on that account confirms it is enabled and gives the current currency, zone and
      test flag.
    - A test account is choosable only when `NODE_ENV !== "production"`.
    - `saveAdSource` with `{ currency, reportsIn, loginCustomerId?, backfill: adsBackfillPlan(zone, 30) }`, then
      `kickRunner()`. `maxDuration = 300`.
- **Tests:**
  - Unit `tests/google-ads-picker.test.ts`: cache hit = 0 fetches; PUT = 1 fetch.
  - DB `tests/db/google-ads-state.db.test.ts`:
    - Choose → source + backfill job. Choose again → no second chain.
    - Choose another → the first goes OFF and its pending windows go.
    - Another brand's connection → 404. Without `integrations.manage` → 403.
    - Switch off → 404.
- **Done-check:** tsc, unit and DB tests green. No response or log holds a token or Google's text.

- **Done (2026-12-07), notes:**
  - `googleAccess(conn)` lives in `server/integrations/google-ads.ts` (like `youtubeAccess`: the connection is read
    again by id, brand and workspace before each token, so a disconnect midway stops the read). Task 5's sync uses it.
  - `saveAdSource` now also drops the queued backfill windows of the sources it switches OFF (Task 2 kept Meta's
    rule of dropping only the re-chosen source's). Meta's query shapes are unchanged; its unit-test mock gained
    `dataSource.findMany`.
  - The PUT also counts against the 3-a-minute picker limit, like Meta's choose.
  - Errors: not in the list 409, not enabled 409, test account in production 409, not set up 503, other Google
    errors 502, reconnect 409 (adsProblem).

### Task 5: The Google sync

- **Files:**
  - `server/data/google-ads-sync.ts` (new): `googleRead` and its registration.
  - `server/jobs/runner.ts`: import it.
  - `server/data/sources.ts`: the switch in `enqueueDailyDataSyncs` and `requestSourceSync`.
  - `server/data/fx.ts`: `currenciesInUse`.
- **What:**
  - `registerSync("GOOGLE_ADS", adSyncRunner({ platform: "GOOGLE", attributionDays: 30, label: "Google Ads", read:
    googleRead }), { afterRun: enqueueAdAlerts })`.
  - `googleRead` builds `access` from the connection (current = `accessToken(conn)`, renew = forced). It calls
    `fetchGoogleAdWindow` with `ctx.signal` for the one window.
  - **Worst case per run:** 3 calls × (15 s × 3 attempts + 5 s backoff) ≈ 150 s, inside `DEADLINE_MS` (240 s).
    If backfill windows hit the deadline in practice, the upgrade is `halveOnCap` with a `capped` stop.
  - **Switch off:**
    - `enqueueDailyDataSyncs` and `requestSourceSync` skip `GOOGLE_ADS` sources (Sync now answers
      `found: false`).
    - A job already queued returns `{ count: 0, stopChain: true }` without calling Google. Status, `okAt` and
      `lastResult` stay as they were. Never `permission` or ERROR.
  - `currenciesInUse` reads `GOOGLE_ADS` settings currency beside `META_ADS`.
- **Tests:** `tests/db/google-ads-sync.db.test.ts`, with the client stubbed:
  - A window replaces only GOOGLE rows of that account; META rows are untouched.
  - A dropped campaign day is gone. The same window twice gives the same rows. Daily + backfill overlap → no
    unique-key error.
  - Currency changed → nothing written, retried.
  - Reconnect → connection and source ERROR.
  - Rate limit on backfill window 2 → window 1 kept, `syncedThrough` not past it.
  - **Switch off → 0 fetches**, no job queued by the sweep, status unchanged.
  - `fx.test.ts`: a GBP Google account brings GBP into use.
- **Done-check:** tsc, unit and DB tests green. With `scripts/mock-google-ads.mjs`, a local stack fills 180 days
  and Sync now re-reads 30. The connection is seeded with a far-future `tokenExpiresAt`, so nothing tries a real
  refresh.

- **Done (2026-12-07), notes:**
  - `server/data/google-ads-sync.ts` registers GOOGLE_ADS through `adSyncRunner` (30-day re-read, 30-day chunks) and
    reads with `googleAccess` from Task 4. Switched off, a queued job ends with `stopChain` and no Google call;
    `enqueueDailyDataSyncs` and `requestSourceSync` skip GOOGLE_ADS (one helper, `switchedOffKinds`, in sources.ts).
  - `currenciesInUse` (fx.ts) reads GOOGLE_ADS currencies too.
  - Local stack check (fresh DB on 55432, mock on 4519, worker, GOOGLE_ADS_ENABLED only in a scratch env file):
    list + choose + 6 backfill windows = 23 mock calls, 180 days / 360 rows; Sync now = 3 calls, no duplicate rows;
    a quota error = 1 call, rows kept, `rate_limited` shown, no token in the log.

### Task 6: Reads, export, budgets

- **Files:** `server/data/ads-read.ts`, `server/data/budgets.ts`, the four `ads/*` routes (DTO only),
  `shared/data-sources.ts`.
- **What:**
  - **Summary:**
    - One `groupBy(["platform", "currency"])` per range. `totals` (all platforms, per currency) is summed in code
      from it.
    - New DTO field `byPlatform: { platform, totals, previous }[]`.
    - `totals` and `previous` keep their names and now cover both platforms.
  - **`adsCampaigns`:** groups by platform too. New DTO field `AdsCampaignDto.platform`.
  - **`adsDays(scope, range, live)`:**
    - One query, with an OR branch per platform: `platform = P AND accountId IN (…) AND day <= P's syncedThrough`.
    - It adds a `platform` field to each row.
  - **`adsExportRows`:** a **Platform column at the end**, so Meta's columns don't move.
  - **`shopRevenueOverSpend`:** spend from both platforms.
  - **Budgets:**
    - One `convertedSpend(scope, from, to, currency, live)` grouped by `[platform, currency, day]`, returning a
      total per platform.
    - `platformPacing` uses each platform's own `syncedThrough`.
    - `listBudgets(scope, month, live, { platforms? })`: the alert job asks for its own platform only.
    - `listBudgets` stops producing `google_later` (the type keeps it until Task 9b).
    - `defaultCurrency`: the Meta account's, else Google's, else the shop's, else EUR.
- **Tests:**
  - Extend `ads-read.test.ts`, `budgets.test.ts`, `budgets.db.test.ts`, `crm-ads-read.db.test.ts`.
  - Two platforms in one currency: `totals` adds them, `byPlatform` splits them. Two currencies are never added.
  - Google pacing ok / no_data / no_rate. Meta pacing numbers unchanged.
  - Export column order: Meta's existing columns at the same positions.
  - A stalled Google source doesn't cut Meta's days.
  - Another brand's rows never appear.
- **Done-check:** tsc, unit and DB tests green. Meta-only fixtures give the same numbers as before.

- **Done (2026-12-07), notes:**
  - `liveAds(scope)` (sources.ts) reads both ad kinds in one query, keyed by platform; `liveAdBranches(live, clip)`
    builds the per-platform OR branches that `adsDays` (clipped) and `convertedSpend` (not clipped) share. Every
    AdDay read also says `platform IN (…)`; EXPLAIN of the OR-shaped `adsDays` uses `AdDay_brandId_platform_day_idx`
    with the platform list and day range as the index condition.
  - `convertedSpend(scope, from, to, currency, live)` sums the platforms in `live` (no per-platform total in its
    answer): pacing passes its own platform only, so a Google currency without a rate never stops Meta's pacing;
    shop revenue ÷ spend passes both.
  - Summary, campaigns and export stay without a live-account filter or a synced-day clip, as before.
  - Export: the Platform column says "Meta Ads" / "Google Ads"; rows keep their old order.
  - Callers kept Meta-only until Task 8: the chat passes `{ META: live }`; the Meta alert job asks
    `listBudgets(…, { platforms: ["META"] })` already (Task 7 generalises it).
  - Web: `tests/performance-summary.test.ts` fixture gained `byPlatform: []`.

### Task 7: Alerts

- **Files:** `server/ads/alerts.ts`, `server/notifications/ads.ts` (wording), migration `…_ad_alert_platform`
  (`AdAlert.platform "AdPlatform" NOT NULL DEFAULT 'META'`), `tests/db/ad-alerts.db.test.ts`,
  `tests/db/ad-alert-bell.db.test.ts`.
- **What:**
  - **`runAdAlerts`:**
    - Any source kind in `AD_SOURCE_KINDS`. Platform from the kind; rows filtered by it; `AdAlert.platform` written.
    - It computes **only its own platform's pacing** (`listBudgets(…, { platforms: [P] })`).
  - **Per-platform lags:**
    - Meta `CONV_LAG_DAYS = 3`; Google `7` (U7, tune after a month).
    - `READ_BACK_DAYS` is computed per platform from its lag. `evaluateAccount` takes the lag in its context.
    - Known gap: at a 7-day lag, Google's ROAS_DOWN still sees conversions that will grow for up to 30 days. It can
      raise early on a slow-converting account. The alert text says purchases can still grow, as Meta's does.
  - **Keys:**
    - Meta keeps `OVER_PACE:<brandId>:<YYYY-MM>`; changing it would re-notify this month's open episode.
    - Google uses `OVER_PACE:<brandId>:GOOGLE:<YYYY-MM>`.
    - Account keys are unchanged (ids can't collide).
  - **`adAlertText`:** names the platform. OVER_PACE: "Google Ads spend at 130% of the December budget pace". A
    Google account id shows hyphenated ("123-456-7890").
  - `listAlerts`' `recentFrom` uses each kind's own lag per platform.
  - `AdAlertView` gets `platform`.
- **Tests:**
  - Google SPEND_UP, ROAS_DOWN and NO_PURCHASES on fixture rows.
  - Meta and Google over pace in one month → two alerts, two notices. A rerun → none.
  - **The Meta job doesn't compute Google pacing** (spy on `listBudgets`' platforms).
  - Meta's alert tests unchanged.
- **Done-check:** tsc, unit and DB tests green. **`adAlertText` asserts the exact strings** for a Google SPEND_UP,
  a Google OVER_PACE and an unchanged Meta OVER_PACE.

- **Done (2026-12-07), notes:**
  - Migration `20261207120000_ad_alert_platform`. `LAG_DAYS = { META: 3, GOOGLE: 7 }`; `CONV_LAG_DAYS` stays as
    Meta's. `evaluateAccount` takes `lagDays` (Meta's when left out).
  - Meta's texts are word for word as before. Google's: "Google Ads spend up …", "Google Ads ROAS down …",
    "Google Ads campaign "…" …", "Google Ads spend at …% of the … budget pace"; the account id hyphenated. Google's
    conversion texts say "can still grow" without "a little" (30-day window).
  - The bell's notice list (`server/notifications/list.ts`) reads `AdAlert.platform` for the text.
  - "The Meta job doesn't compute Google pacing" is asserted on the `prisma.adDay.groupBy` calls (the platforms read),
    not a `listBudgets` mock: an import cycle makes a module mock of budgets miss the alerts module.

### Task 8: Digest and chat tools

- **Files:** `server/digest/build.ts`, `server/chat/tools.ts`, `server/chat/prompt.ts` (wording),
  `shared/digest.ts` (wording), `tests/chat-ads-tools.test.ts`.
- **What:**
  - **Digest:** one `synced` lookup over both ad kinds. Two separate blocks, "Meta Ads" and "Google Ads", each
    from its `byPlatform` entry. No combined total (owner question 6).
  - **Chat setup:**
    - `adSources` → `liveAdSources(scope, AD_SOURCE_KINDS)` once per message.
    - `listBudgets` gets `live` as `Record<AdPlatform, LiveSources>` (today `tools.ts:660` passes Meta's).
  - **Chat ranges and reads:**
    - The default range is the 30 days ending at the latest per-platform `syncedThrough`.
    - `adsDays` clips each platform to its own `syncedThrough` (one query), and `adCampaigns` uses the same clip.
    - The answer says how far each platform is synced. A source in ERROR for more than 3 days is left out, with a
      note naming it.
  - **Chat wording:**
    - Descriptions say "Meta and Google Ads". Rows gain `platform`.
    - `NO_ADS`, `ADS_NOTES.attributionNote` (both lags), `ALERTS_NOTE`, `PACING_NOTE.no_data` and
      `RATIO_WHY.no_spend` are reworded.
    - The `google_later` note goes.
- **Tests:** Meta-only, Google-only, both, and Google stuck in ERROR.
- **Done-check:** tsc, unit and DB tests green. **Tool output asserted:** `adsSummary` with both platforms returns
  per-platform rows and never a cross-currency sum; with Google stalled, Meta's last synced day is in the range;
  `adBudgets` returns Google pacing `ok`.

- **Done (2026-12-07), notes:**
  - Digest: `adsSynced` reads both ad kinds in one query; the ads section keeps `data` as Meta's block and adds
    `google` (absent with no Google source, null until it synced), each from `adsSummary().byPlatform`. The email says
    "Ads:" as before when there is no Google block, else "Meta Ads:" and "Google Ads:" lines. Known gap: a brand with
    Google only shows "Meta Ads: no data yet".
  - Chat: `liveAds` once per message. `LiveSources.errorOkAt` (set only while a live source is in ERROR) lets the chat
    leave a platform out after 3 days with a `leftOut` note. The default range ends at the latest per-platform synced
    day; `adsDays` and `adsCampaigns(scope, range, live)` clip each platform to its own. `adsSummary` keeps the
    per-currency `totals` (platforms added within a currency) and adds `byPlatform` when two platforms are live;
    `syncedThrough` is now per platform. Days and campaign rows gain `platform`. `adBudgets` passes every platform's
    live sources; `revenuePerAdSpend` uses the non-stalled platforms.
  - The web digest view does not render `google` yet: Task 9a/9b.

## Resume here (updated 2026-12-07 evening, after the review fix pass)

- Tasks 0–10 are done and committed, and the four-lens review's fix pass is in (see "Review fix pass" under Task 11).
  Nothing is half-finished. Both branches are rebased onto local `main`.
- **Next: Task 11's remaining steps** (merge server, `sync:shared`, merge web), only with the owner's OK. Neon
  migrations and pushes need the owner's explicit yes.
- Skipped on purpose: the digest's 3-day rule (the owner scoped it to the chat) and revoking at Google on
  disconnect (the grant is shared with the login's other Google connections; the card says where to remove access).

### Task 8b: Owner answers on the open questions (2026-12-07)

- **Done, notes:** `shownAdPlatforms()` / `shownAdKinds()` (sources.ts) hide Google's stored rows while
  `GOOGLE_ADS_ENABLED` is off: summary, campaigns, export, `liveAds` (so the chat and pacing), `listAlerts`, the
  digest and the budgets' default currency. The digest's ads section gains `hasMeta: false` (only beside `google`)
  for a brand with no Meta account: no "Meta Ads" line then. The export shows Google ids hyphenated
  (`adAccountShown`, shared; alerts use it too).

### Task 9a: Web: connect, choose, show Google (worktree `backups/sma-google-ads/web`)

- **Files:**
  - `components/settings/api.ts` (`Provider`), `components/settings/connections-tab.tsx` (card and description),
    `components/settings/settings-board.tsx`.
  - `components/performance/ads-tab.tsx`, `components/performance/performance-tabs.tsx`.
  - `shared/` via `sync:shared`.
- **What:**
  - **Connections:** a Google Ads card ("Read spend, clicks and purchases from your Google Ads account"), hidden
    when not configured.
  - **Ads tab:**
    - A Google picker beside Meta's: connection, then accounts (name, currency, zone, "via manager …"), then Save.
      It shows the setup and too-many-accounts errors as given.
    - One `SyncedAt` per ad source, named by platform.
    - The footnote has one line per connected platform.
    - The campaign table gains a Platform column. No platform filter (roadmap B covers it).
- **Tests:** web unit tests for picker states and the footnote; `check-shared`; tsc.
- **Done, notes:** the card reads "configured" from the server (false while switched off). The Ads tab loads
  connections once for both pickers (`AdPickers`) and shows a platform's picker only when it has a login or the brand
  has no ad account at all. Google's picker has "Refresh list" (refresh=1, honoured after a minute) and drops an older
  answer that lands after a newer one. `digest-view.tsx` renders the Google block and honours `hasMeta`. Labels and
  slugs come from the shared `AD_PLATFORMS`. Stack-checked with the mock (screens in `backups/sma-google-ads/screens`).
- **Done-check:** web tsc and tests green. A browser check on a local stack: local server and worker on a fresh
  `sma-testdb` database, `scripts/mock-google-ads.mjs` as `GOOGLE_ADS_API_BASE`, the egress guard on, a seeded
  far-future token. At 375 and 1280 px: pick, days fill, export, switch off → hidden. Never against 3100/3101 or
  Neon.

### Task 9b: Web: per-platform totals and budgets

- **Files:** `components/performance/ads-tab.tsx`, `components/performance/ad-budgets.tsx`,
  `components/workspace/performance-summary.tsx`, `lib/performance-summary.ts`, `components/workspace/chat-pane.tsx`
  (wording); server `shared/data-sources.ts` (drop `google_later` from `PacingDto`), then `sync:shared`.
- **What:**
  - Totals: the all-platform line, then per platform.
  - Google pacing renders like Meta's.
  - `google_later` is removed everywhere: this is its last use.
- **Done, notes:** per-platform totals show under the combined ones only with two platforms (`platformSplit`).
  `google_later` is gone from code in both repos (only older plans mention it). The Overview's ads tile sums every
  ad kind (`adSourcesOf`). The budgets panel paces each platform with its own spend.
- **Done-check:** server and web tsc and tests green. `git grep google_later` is empty in both repos. Browser check
  of budgets at 375 and 1280 px on the local stack.

### Task 10: Docs

- **Files:**
  - `.env.example`: `GOOGLE_ADS_ENABLED`, `GOOGLE_ADS_API_BASE`, `GOOGLE_ADS_REDIRECT_URI`.
  - `docs/ENV_SETUP.md`: the switch, where it may be on, the redirect URI on the OAuth client.
  - `docs/INTEGRATIONS.md`: provider, scope, access level, quota, read-only rule, no revoke on disconnect.
  - `docs/DATA_MODEL.md`: `AdDay.purchases` decimal, `AdAlert.platform`, the new index, `GOOGLE_ADS` kinds.
  - `docs/API_CONTRACTS.md`: the two routes and the DTO fields.
  - `docs/HANDOVER.md`: an entry covering the v26 sunset (November 2027), the quota budget (3 calls a day per
    account, 18 per backfill), the deploy order and the rollback.
- **Done, notes:** all six files updated. The worst-case call counts and the daily rewrite cost live in
  `server/data/google-ads-sync.ts`; the picker's budget in `server/integrations/google-ads.ts`.
- **Done-check:** each doc names the same env vars and routes as the code.

### Task 11: Review, deploy, merge

- Four-lens pre-merge review by four separate agents, then the fix pass.
- Merge server, then `sync:shared`, then web.
- Neon migrations only with the owner's OK. Push only with the owner's explicit yes.
- **Review fix pass (2026-12-07):**
  - A sync whose source was switched off or saved again while it ran saves and queues nothing (`replaced`), and
    `recordSync` never writes an OFF source. A daily run after a gap longer than its re-read queues the gap as a
    backfill (any kind that reports its window).
  - No Google alerts, and no Google alert notices in the bell, while switched off.
  - The picker refuses a login with more than 20 direct accounts or 10 sub-managers, caches refusals for 2 minutes,
    honours refresh after a minute, merges concurrent reads per instance, and has a daily budget of 2,000 Google calls (owner, 2026-12-07)
    per brand.
  - The chat leaves a platform out once any live account has gone 3 days without a good sync (`oldestOkAt`).
  - `redirect: "error"` on Google calls; the connect callback's URL names the platform only.

## Deploy order

Neon is shared with the old EC2 server and worker. The old Prisma client fails on rows holding enum values it
doesn't know:
- `refreshExpiringTokens` (`connections.ts:91`), `listConnections`, `enqueueDailyDataSyncs` (`sources.ts:265`);
- old-worker `data.sync` jobs, which fail `z.enum(DATA_SOURCE_KINDS)`.

So:
1. Apply the migrations to Neon. Adding enum values is harmless while no row uses them.
   - The Decimal change is safe for the old code: Task 1a's done-check (main's DB tests on the migrated DB) passed.
2. Deploy the new server **and** worker on EC2.
3. Only then set `GOOGLE_ADS_ENABLED=true`, on EC2 first. It stays off on any dev machine pointing at Neon.
4. Explorer access is granted (2026-12-07). Add the callback URL
   `/api/v1/integrations/google_ads/callback` to the OAuth client.

## Rollback

- **Runtime rollback = the switch.** Set `GOOGLE_ADS_ENABLED` off: no button, no routes, no sync, no Google call.
  Tokens keep refreshing. Rows stay for later.
- **Before old code runs against Neon again:**
  1. Switch off.
  2. `UPDATE "DataSource" SET status = 'OFF' WHERE kind = 'GOOGLE_ADS'`.
  3. Delete pending and running `data.sync` jobs whose payload kind is `GOOGLE_ADS`.
  4. Delete `GOOGLE_ADS` connections. Revoked rows are still read by `listConnections`' enum decoding.
  5. Optionally delete `AdAlert` rows with `platform = 'GOOGLE'` (the old text would call them Meta).
- **Enum values can't be dropped** in Postgres. They stay, unused.
- **Down SQL for Task 1a,** only if the old code can't read decimals:
  `ALTER TABLE "AdDay" ALTER COLUMN "purchases" TYPE integer USING round("purchases")`.
  - This loses fractional Google purchases.
  - It is followed by `DROP INDEX` of the new index if wanted.
  - `AdAlert.platform` can stay: the old client never selects it.

## Failure modes

| What happens | What the code does | Handled? |
|---|---|---|
| Access token expires (1 h) | Refreshed 5 min ahead. A 401 anyway → one forced refresh and a retry. | Yes |
| Refresh token revoked (app removed, password change) | The forced refresh gets `invalid_grant` → `accessToken` marks reconnect → source ERROR, Reconnect in Connections. | Yes |
| Forced refresh hits a network blip | `accessToken` returns the old token, the retry gets 401 again → `failed`, retried later. Not marked reconnect. | Yes |
| Project loses Explorer access (back to Test), real account | Connect may fail with the setup text (U9). The picker answers 503 "isn't fully set up". If access drops after a source exists, the sync stops at `permission`, nothing written, logged `project_not_approved`. | Partly: at sync time people see "permission". Upgrade: a `setup` reason in `DATA_SYNC_ERRORS`. |
| Explorer daily cap reached | 429 / `RESOURCE_EXHAUSTED` → `rate_limited`, nothing of that window written, retried by the follow-ups and the next day. | Per run, yes. The cap is a Ceiling item. |
| Late conversions | The last 30 days are re-read and replaced daily. | To 30 days |
| Overlapping runs (daily, Sync now, backfill) | One window = one delete-then-insert transaction with `skipDuplicates`. Job keys de-dup. | Yes |
| Duplicate Save | `saveAdSource`'s "no change" rule. A re-choose drops the old chain's jobs in the same transaction. | Yes |
| Currency or zone changed | Compared with settings: nothing written, the job throws and retries. Choosing again picks up the new values and re-reads. | Yes |
| Currency without an ECB rate | Rows stored. Pacing `no_rate`. Money-floored alerts skipped and logged. | Yes, as Meta |
| Account cancelled or access lost | `CUSTOMER_NOT_ENABLED` / status → `permission` + disabled. `USER_PERMISSION_DENIED` → `permission`. Old rows stay. | Yes |
| One seed account broken in the picker | That seed is skipped; the rest list. | Yes |
| A Google source stalled while Meta is fine | Each platform's own `syncedThrough` clips its reads. The chat names the stalled one; budgets use per-platform pacing. | Yes |
| Switch turned off with sources chosen | Sweep and Sync now skip them. Queued jobs end with `stopChain`. Status unchanged. Tokens refresh. | Yes |
| Disconnect | Tokens gone. The next sync throws `ReconnectNeeded` → source ERROR. Rows stay. No revoke at Google (Decision 11). | Yes |
| Stream element carries `error`, or bad JSON | `failed`, retried, then the fixed text. | Yes |
| Version sunset, unknown field | Query error → `failed` with the code name in the log. | Yes; Ceiling has the reminder |
| A login reaching more than 50 accounts | Picker refuses with a fixed text (owner question 3). | Yes |
| Reverse scope leak | `GOOGLE` and `GOOGLE_BUSINESS` authorize with `include_granted_scopes=true` (`providers.ts:369,385`). Once a login grants `adwords` to our client, a later Analytics or Business Profile token carries `adwords` too. | **Not handled here.** Options: (a) drop `include_granted_scopes` on both, if nothing relies on accumulated scopes (needs a check of Search Console and Business Profile reads); (b) keep it and document that those tokens are only used for their own APIs. Recommend (a) as its own small follow-up. |

## Ceiling

- **Quota:**
  - Explorer allows 2,880 operations a day across every brand.
  - A connected account costs 3 a day, 18 once for its backfill, and 1–30 per picker
    open (cached 10 min).
  - That holds roughly **900 accounts**, if one searchStream is one operation (U6).
  - Basic (15,000) needs brand verification of the Cloud project, which isn't done yet.
  - A comment at `GOOGLE_ATTRIBUTION_DAYS` names this.
- **Users:** the consent screen is unverified: at most 100 users (3 used), each seeing Google's warning. Brand
  verification lifts both.
- **Version:** v26 sunsets in November 2027. Moving is one constant plus a fixture check. Recorded in the handover.
- **Conversion window:** corrections older than 30 days are never read. Upgrade: read the account's longest window
  from `conversion_action` and re-read that many days, at the same call count.
- **Run time:** worst case about 150 s per run. Upgrade: `halveOnCap` with a `capped` stop.
- **Memory:** a 30-day window is buffered whole: about 30 × campaigns rows. Fine to ~5k campaigns; smaller windows
  past that.
- **One account per brand,** as with Meta. Reads already handle several.
- **Picker:** 20 seeds, 10 sub-managers, 50 accounts, 30 s.
- **Reads:** the new index carries per-request sums to a few hundred campaigns × 366 days per platform (Task 1a
  EXPLAIN). Past that, a per-day rollup.
- **Purchases category:** accounts that track sales under another category show 0 purchases (the footnote says so).

## Owner questions

Ordered by what blocks the most. Answered today: Cloud project access level (Explorer since 2026-12-07), consent
screen state (In production, unverified), the switch (`GOOGLE_ADS_ENABLED`).

**Owner answers (2026-12-07):**
- Q1: only conversion actions in the **Purchase** category.
- Q2: keep decimals. `AdDay.purchases` becomes decimal (Task 1a goes ahead); show 1 decimal when not whole.
- Q3: refuse logins that reach more than 50 ad accounts (same as Meta).
- Q4: **still open.** Build and test entirely against the mock (`scripts/mock-google-ads.mjs`); facts Task 0 can't
  check live come from Google's docs and are marked unverified.
- Q5: re-read the last 30 days each day.
- Q6: weekly digest has two separate blocks (Meta Ads, Google Ads), no combined total.


1. Should Google "purchases" be only Purchase-category conversions (comparable with Meta), or all primary conversions (what Google Ads shows as "Conv.")?
2. Is a fractional purchase count (for example 2.6) acceptable on screen, or should each campaign day be rounded? (Gates Task 1a.)
3. Should a Google login that reaches more than 50 ad accounts be refused, as Meta's are, or listed up to the first 50?
4. Can you give us a Google Ads test manager account with one client account, for fixtures and a first real check while Explorer is under review?
5. Is re-reading the last 30 days enough, or do your Google accounts use a longer conversion window?
6. Should the digest show one ads total per currency with a line per platform, or two separate blocks?
