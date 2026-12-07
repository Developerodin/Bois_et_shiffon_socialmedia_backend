# Google Ads connection: implementation plan

Written 2026-12-07 on branch `google-ads` (fresh from main `8003c27`). Plan only: no code, no migrations run.
Not yet reviewed. Every plan gets a four-lens review (correctness, security, performance, maintainability) by four
separate agents before Task 1. That review has not been run.

Goal: Google Ads to the same standard as Meta Ads. Connect, choose an ad account, sync campaign days into `AdDay`
every day, and let the Ads tab, summary, campaigns, export, budgets, digest, chat tools and alerts show Google next
to Meta. Web + server only.

## Read this first: the developer token changed

The brief asks for `GOOGLE_ADS_DEVELOPER_TOKEN`. Google changed how access works:

- Since 2026-09-09 the `developer-token` header is "optional and ignored by the API servers". Google says a future
  major version will reject it. Source: Google Ads developer blog, "A new onboarding experience for Google Ads API
  developers" (2026-09).
- The access level now belongs to the Google Cloud project that owns the OAuth client. For us that is the project
  behind `GOOGLE_CLIENT_ID`, the client we already use for Search Console, Business Profile and YouTube.
- A project at Test access gets `CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION` (v25 and later) or
  `ACTION_NOT_PERMITTED` (v24 and earlier) when it calls a real account.
- Levels: Test (test accounts only), Explorer (2,880 operations a day on production accounts), Basic (15,000 a
  day, needs brand verification of the Cloud project), Standard (no daily cap, needs an audit).

What this plan does:

- **Switch:** `GOOGLE_ADS_ENABLED=true` turns the feature on. When unset, the provider reports `configured: false`,
  the connect button is hidden, the routes answer 404, and no sync runs.
- **`GOOGLE_ADS_DEVELOPER_TOKEN`:** not read and not sent. The header is ignored today and will be refused later. If
  the owner wants the old name kept as the switch, Task 3 reads it as "set = on". That is an owner question.
- **`GOOGLE_ADS_LOGIN_CUSTOMER_ID`** (optional): a manager account id used as `login-customer-id` when the picker
  can't tell which manager reaches an account. Normally the picker records the manager per account itself.
- **`GOOGLE_ADS_API_BASE`** (optional, default `https://googleads.googleapis.com`): lets tests and local browser
  checks point at a mock. Production refuses any other value (`assertProductionEnv`).

## Facts checked against Google's docs (2026-12-07)

Verified:
- Latest version **v26** (released 2026-10-14, sunset November 2027). Minor versions share the major's sunset.
- REST: `POST {base}/v26/customers/{customerId}/googleAds:searchStream`, body `{ "query": "<GAQL>" }`, header
  `Authorization: Bearer <token>`. The response is a JSON array.
- `login-customer-id` header: the manager's id, digits only, when a manager reaches a client account. Not needed
  when the signed-in user is a user of the account itself. Customer ids go without hyphens.
- `GET {base}/v26/customers:listAccessibleCustomers` lists the accounts the login can reach directly.
- Client accounts under a manager come from
  `SELECT customer_client.id, customer_client.descriptive_name, customer_client.currency_code,
  customer_client.time_zone, customer_client.manager, customer_client.status, customer_client.level
  FROM customer_client WHERE customer_client.level <= 1`, run against the manager.
- Field names exist: `metrics.cost_micros`, `metrics.impressions`, `metrics.clicks`, `metrics.conversions`,
  `metrics.conversions_value`, `metrics.all_conversions`, `segments.date`, `segments.conversion_action_category`,
  `campaign.status`, `campaign.advertising_channel_type`.
- `all_conversions` is a double and counts every conversion action, whatever `include_in_conversions_metric` says.
  (That `conversions` then counts only the included actions is inferred, not read: see U1.)
- Errors: `AuthenticationError.OAUTH_TOKEN_INVALID`, `GOOGLE_ACCOUNT_COOKIE_INVALID`;
  `AuthorizationError.USER_PERMISSION_DENIED` (manager access without `login-customer-id`), `CUSTOMER_NOT_ENABLED`
  (account cancelled or not set up), `CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION`; `QuotaError.RESOURCE_EXHAUSTED`;
  `InternalError.INTERNAL_ERROR` and `TRANSIENT_ERROR` (retry with backoff).

**Unverified** (Task 0 settles each before code depends on it):
- U1. `metrics.conversions` is a double (fractional with data-driven attribution). Very likely; not read on the page.
- U2. `segments.conversion_action_category` can be selected with `metrics.conversions` and
  `metrics.conversions_value` FROM `campaign`, and not with `metrics.cost_micros`. So spend and purchases take two
  queries.
- U3. `customer.currency_code`, `customer.time_zone`, `customer.status`, `customer.test_account` are the field names
  on `customer` (they exist on `customer_client`).
- U4. The searchStream array's element shape: `{ results: [...], fieldMask, requestId }`, numbers as JSON strings
  for int64 (`costMicros: "12300000"`), camelCase keys.
- U5. HTTP status per error in REST: 401 for authentication, 403 for authorization, 429 for quota, 400 for query
  errors, 5xx for internal. Error detail at `error.details[].errors[].errorCode.<group>: "<NAME>"`.
- U6. Whether one searchStream counts as one "operation" for the Explorer daily cap.
- U7. A conversion is reported on the day of the click (interaction date) and can arrive up to the action's
  conversion window later (30 days by default, up to 90).
- U9. Whether a Test-level project may call `listAccessibleCustomers` for a login that has only production
  accounts.
- U8. Whether `https://www.googleapis.com/auth/adwords` is a sensitive scope that needs OAuth app verification. And
  whether our OAuth consent screen is in "Testing" (Google then expires refresh tokens after 7 days).

## Decisions

1. **Connection = one Google login, not one per account.** Meta saves one connection per ad account because each
   Meta account rides the same token with no extra header. Google needs a `login-customer-id` per account (the
   manager it is reached through), and one login can reach hundreds of accounts under a manager.
   - So: `IntegrationConnection` provider `GOOGLE_ADS`, `externalAccountId` = the Google `sub`, `displayName` = the
     email (like the `GOOGLE` adapter).
   - The chosen account lives on the `DataSource`: `externalId` = customer id (10 digits),
     `settings.loginCustomerId` = the manager id or absent.
2. **`AdDay` is reused** with `platform = "GOOGLE"`. The table already has the platform column and the `GOOGLE`
   enum value (migration `20261126120000`). `accountId` = the 10-digit customer id. It can't collide with Meta's
   `act_…`, and every read filters by platform anyway.
3. **"Purchases" stays one meaning across platforms.** Google's `conversions` mixes leads, sign-ups and purchases.
   - We read conversions and conversion value **only for conversion actions of category `PURCHASE`** (U2). The
     `purchases` / `purchaseValue` columns then mean the same thing for Meta and Google, and ROAS stays comparable.
   - The footnote says "Purchases and purchase value as Google Ads reports them for purchase conversion actions,
     by click date."
   - Owner question: or all primary conversions (what the Google Ads UI calls "Conv." and uses for its ROAS)?
4. **`AdDay.purchases` becomes `Decimal(12,2)`.** Google's conversions are fractional (U1). Rounding each campaign
   day would drift from Google's totals. A second column would be two near-identical columns.
   - Meta's integers convert losslessly.
   - Readers change from `number` sums to `Decimal`.
   - DTO `purchases` stays a JSON number (it may now be 2.6).
   - Owner question: is "2.6 purchases" acceptable on screen? If not, round per row in the client instead and drop
     this migration.
5. **Google re-reads 30 days every day** (`GOOGLE_ATTRIBUTION_DAYS = 30`). Meta re-reads 7. Google books a
   conversion on the click's day up to the conversion window later (U7, default 30 days).
   - The cost is low: two searchStream calls per account per day, whatever the window.
   - Ceiling: accounts with a 60–90 day window still grow after 30 days.
6. **Backfill is 180 days in 30-day windows**: 6 windows, 12 calls. Each searchStream either returns whole or
   fails, so "keep only a window read in full" holds without paging logic.
7. **One Google Ads account per brand**, like Meta. Choosing another switches the old source `OFF`; its rows stay.
8. **The version is pinned in one constant** (`GOOGLE_ADS_API = \`${base}/v26\``), like `GRAPH`. Moving to the next
   version is one line plus the fixture check (Ceiling).

## Existing code to reuse (no parallel copies)

| Need | Reuse | Change |
|---|---|---|
| OAuth code exchange, refresh | `googleToken`, `googleRefresh` in `server/integrations/providers.ts` | none |
| Adapter shape | the `youtube` adapter (no `include_granted_scopes`, check the scope was granted) | new `googleAds` adapter beside it |
| Token use | `accessToken`, `markReconnect` in `server/services/connections.ts` | add `GOOGLE_ADS` to the 5-minute refresh-ahead list |
| Sync job, windows, backfill, Sync now, status | `registerSync`, `dailyWindow`, `zoneToday`, `backfillPlan`, `enqueueBackfill`, `stopReason` in `server/data/sources.ts` | none |
| Window result types | `CampaignDay`, `AdDayResult`, `AdWindow`, `StopReason` in `server/data/meta-ads.ts` | move to `server/data/ad-window.ts`, re-export from `meta-ads.ts` |
| Writing days | `replaceAdDays` and `chunks` in `server/data/meta-ads-sync.ts` | add a `platform` parameter and a chunk size; move both to `server/data/ad-days-write.ts` |
| Choosing the account | the transaction in `chooseMetaAdAccount` (`server/integrations/meta-ads.ts`) | extract `saveAdSource(tx, kind, …)`; Meta and Google both call it |
| Picker errors, rate limit | `metaAdsProblem`, `limit` pattern in `server/integrations/meta-ads.ts` | generalise to `adsProblem(error, label)`; Meta keeps its text |
| Reads | `adsSummary`, `adsDays`, `adsCampaigns`, `adsExportRows`, `shopRevenueOverSpend` in `server/data/ads-read.ts` | add platform; see Task 7 |
| Budgets, FX | `listBudgets`, `convertedSpend`, `metaPacing` in `server/data/budgets.ts`; `rateTable`, `currenciesInUse` in `server/data/fx.ts` | per platform |
| Alerts | `evaluateAccount`, `evaluatePacing`, `runAdAlerts`, `recordAlert`, `adAlertText` in `server/ads/alerts.ts` | per platform |
| Sync status DTO | `listDataSources` (`reportsInZone` already covers an account zone) | none |

## Tasks

Each task lists files, what changes, tests and a done-check. Unit tests stub `fetch` like `tests/meta-ads.test.ts`
(a reply queue of `[status, json, headers]`). DB tests run with `npm run test:db` on the local Docker
`sma-testdb:55432` only, in a fresh database dropped afterwards. Never Neon, never `apps/server/.env`. No test
calls Google. The egress guard (`NODE_USE_ENV_PROXY=1 HTTP(S)_PROXY=http://127.0.0.1:9`) stays on.

### Task 0: Settle the unverified facts and write the fixtures

- **Files:** `tests/fixtures/google-ads/*.json` (new); a short note at the top of `server/data/google-ads.ts` (Task 4)
  recording the date and version.
- **What:** Settle U1–U5 and U7 from Google's reference pages: the `campaign` and `customer` field pages, the
  `segments.conversion_action_category` "selectable with" list, and the REST error format. If the owner can provide
  a Google Ads **test account** (a test manager plus a client), run the four queries once against it with a Test
  level project, and save the answers (ids and names replaced) as fixtures. Never a production account from a dev
  machine.
- **Done-check:** each U-item above is marked verified or replaced with what the docs say. Fixtures exist for: list
  accessible customers, `customer_client`, `customer` info, the spend query, the purchase query, each error kind.
- If U2 is false (category can't be segmented on `campaign`): the purchase query instead reads `FROM campaign`
  with `segments.conversion_action`. A third small query reads `conversion_action.category` for those actions. The
  client filters in memory.

### Task 1: Schema migrations (three, in order)

- **Files:** `prisma/schema.prisma`; three new folders under `prisma/migrations/`.
- **What:**
  1. `…_google_ads_provider`: `ALTER TYPE "IntegrationProvider" ADD VALUE 'GOOGLE_ADS'`. It needs its own
     migration: Postgres can't use a value added by `ADD VALUE` in the same transaction.
  2. `…_google_ads_source_kind`: `ALTER TYPE "DataSourceKind" ADD VALUE 'GOOGLE_ADS'`. Own migration, same reason.
  3. `…_ads_google_columns`:
     - `AdDay.purchases` → `DECIMAL(12,2)`, using `"purchases"::numeric`. Decision 4.
     - `AdAlert.platform "AdPlatform" NOT NULL DEFAULT 'META'`. Existing rows are Meta's.
     - New index `AdDay @@index([brandId, platform, day])`. `ads-read.ts` already names this as the upgrade, and
       Google doubles the rows. Never edit `20261125123000_ad_day`.
- Update the schema comments: `AdDay` says it is filled by the META_ADS and GOOGLE_ADS syncs. The `AdPlatform` note
  "only budgets use GOOGLE" goes.
- **Tests:** `npx prisma migrate deploy` on a fresh `sma-testdb` database, then the existing DB tests
  (`budgets.db`, `ad-alerts.db`, `data-sources.db`, `crm-ads-read.db`).
- **Done-check:** migrations apply cleanly on an empty DB and on a DB holding Meta `AdDay` and `AdAlert` rows. The
  old rows read back unchanged (purchases 3 → 3.00, alerts platform META). Not run on Neon: that needs the owner's OK.

### Task 2: Shared contract

- **Files:** `shared/data-sources.ts`, `shared/digest.ts` (if its ads section types name Meta), then
  `npm run sync-shared` into web and `check-shared`.
- **What:**
  - `DATA_SOURCE_KINDS` gets `"GOOGLE_ADS"`; `DATA_SOURCE_SLUGS.GOOGLE_ADS = "google-ads"`;
    `READ_KEY.GOOGLE_ADS = "ads.read"`.
  - New `AD_SOURCE_KINDS = ["META_ADS", "GOOGLE_ADS"]` and `AD_PLATFORM_OF = { META_ADS: "META", GOOGLE_ADS: "GOOGLE" }`.
  - `GoogleAdAccountDto = { id, name, currency, timeZone, viaManager: string | null, testAccount: boolean }`;
    `GoogleAdAccountsDto = { accounts, truncated: boolean }`;
    `ChooseGoogleAdAccountBody = { connectionId, customerId }`.
  - `AdsCampaignDto` gets `platform: AdBudgetPlatform`.
  - `AdsSummaryDto` gets `byPlatform: { platform, totals: AdsTotals[], previous: AdsTotals[] }[]`. The existing
    `totals` / `previous` become all platforms, per currency. Existing readers (digest, web summary) then include
    Google, which is the goal.
  - `AdsTotals.purchases` doc: may be fractional (Google).
  - `PacingDto`: drop `"google_later"`. Google uses `ok | no_data | no_rate` like Meta.
  - `AD_ALERT_KINDS` doc: Meta and Google.
- **Tests:** web `check-shared`; server `tsc`; the existing shared-type tests.
- **Done-check:** tsc clean in both repos once Tasks 7–10 land. In this task alone, the `google_later` removal breaks
  `ad-budgets.tsx` and `chat/tools.ts`. Land Task 2 with Tasks 7 and 9, or keep the value until Task 10.

### Task 3: The provider, the switch, the connect flow

- **Files:**
  - `server/integrations/providers.ts`: a new `googleAds` adapter, `PROVIDERS.GOOGLE_ADS`,
    `PROVIDER_SLUGS.google_ads`, `providerConfig` gate.
  - `server/services/connections.ts`: `accessToken` refresh-ahead list.
  - `app/api/v1/workspaces/[workspaceId]/brands/[brandId]/connections/start/route.ts`: the zod enum.
  - `app/api/v1/workspaces/[workspaceId]/brands/[brandId]/connections/route.ts`: `MANAGE_ONLY`.
  - `app/api/v1/integrations/[provider]/callback/route.ts`: the success message.
  - `server/production-env.ts`: refuse a non-default `GOOGLE_ADS_API_BASE` in production.
  - `.env.example`.
- **What:**
  - **Adapter:** label "Google Ads"; `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`; scopes `openid`, `email`,
    `https://www.googleapis.com/auth/adwords`; the YouTube authorize URL (offline, `prompt=consent`, no
    `include_granted_scopes`, so the token never carries Analytics or Business scopes).
  - **`exchange`:**
    - `googleToken`.
    - Refuse when `adwords` wasn't granted ("Google didn't grant Google Ads access. Connect again and allow it.",
      no "400 " prefix, so the route shows it).
    - Userinfo for `sub` and email.
    - Call `listAccessibleCustomers` once. Zero accounts → "This Google login has no Google Ads accounts."
      Unverified (U9): whether a Test-level project may call `listAccessibleCustomers` for a production login. If
      it may not, the connect fails here with the not-approved code. Show "Google Ads isn't fully set up on this
      server yet. Ask your administrator." rather than the provider text.
    - Return one `ConnectedAccount`.
  - **`refresh`:** `googleRefresh`.
  - **Switch:** a `googleAdsEnabled()` helper (`GOOGLE_ADS_ENABLED === "true"`) checked in `listProviders()`
    (`configured: false`), `startConnect` (refuses), the two picker routes (404) and the sync runner (Task 6). The web
    then hides the button.
    - **Not in `providerConfig`.** A null config there makes `accessToken` treat every refresh as refused and call
      `markReconnect`. `refreshExpiringTokens` runs daily on every Google token (they expire hourly), so turning the
      switch off would mark every Google Ads connection "needs reconnect" within a day. Token refresh keeps working
      while the switch is off.
  - **`accessToken`:** `GOOGLE_ADS` joins `GOOGLE` / `GOOGLE_BUSINESS` in the 5-minute refresh-ahead. Without it, a
    1-hour Google token would be "expiring within 3 days" on every call and refresh every time.
  - **`MANAGE_ONLY`** gets `GOOGLE_ADS`: only integrations.manage sees the login's email.
  - **Callback:** "Google Ads (<email>)". One connection, so no count is needed.
- **Tests (unit, stubbed fetch):** `tests/google-ads-connect.test.ts`:
  - The authorize URL holds `adwords` and no `include_granted_scopes`.
  - The scope is refused when not granted.
  - Zero accounts refused.
  - The switch off → `configured: false` and `startConnect` throws.
  - The switch off → `accessToken` still refreshes a `GOOGLE_ADS` token and doesn't mark it for reconnect.
  - `accessToken` doesn't refresh a `GOOGLE_ADS` token that expires in 50 minutes.
  - No token or URL in logged lines.
- **Done-check:** with `GOOGLE_ADS_ENABLED` unset, GET connections/providers shows Google Ads not configured, and
  every other provider is unchanged (snapshot of `listProviders()`).

### Task 4: The Google Ads client (`server/data/google-ads.ts`, new)

Pure, like `meta-ads.ts`: it takes a token and an account and returns buffered campaign days. It never writes.

- **Files:** `server/data/google-ads.ts` (new), `server/data/ad-window.ts` (new, the types moved from `meta-ads.ts`),
  `server/data/meta-ads.ts` (re-export the types; no behaviour change).
- **What:**
  - **`googleAdsCall(token, customerId, loginCustomerId, query)`:**
    - One `searchStream` POST. Token in the `Authorization` header; `login-customer-id` only when set; 15 s timeout.
    - Retry `RETRIES = 2` on network, 5xx, `INTERNAL_ERROR` and `TRANSIENT_ERROR`, with backoff (1 s, 4 s).
    - Never logs the URL, the query's customer id with the token, or Google's message. It logs only our reason,
      the HTTP status and the error code name (e.g. `[google-ads] permission 403 USER_PERMISSION_DENIED`).
  - **`classify(status, body)` → `StopReason | null`** (mirrors Meta's `classify`):
    - **`reconnect`:** 401, or any `authenticationError` (`OAUTH_TOKEN_INVALID`, `GOOGLE_ACCOUNT_COOKIE_INVALID`, …).
    - **`permission`:** 403 or `authorizationError` (`USER_PERMISSION_DENIED`, `CUSTOMER_NOT_ENABLED`, …).
      `CUSTOMER_NOT_ENABLED` also sets `disabled: true` (shown as "This ad account is disabled in Google Ads").
      `CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION` / `ACTION_NOT_PERMITTED` set `projectNotApproved: true` and log
      loudly once per run. That is our setup, not the brand's.
    - **`rate_limited`:** 429, `quotaError` (`RESOURCE_EXHAUSTED`, …).
    - **`failed`:** 400 `queryError` / `requestError`. That is a bug in our query: log it and fail, and the job
      retries then fails. So is anything unparseable.
  - **`fetchGoogleAdWindow(token, { customerId, loginCustomerId }, from, to)` → `AdWindow`:**
    1. `customer` query (U3): currency, time zone, status, test flag. Status not `ENABLED` → `permission` +
       `disabled`.
    2. Walk `from..to` in `GOOGLE_CHUNK_DAYS = 30` windows. Per window, two queries:
       - **Spend:** `SELECT campaign.id, campaign.name, segments.date, metrics.cost_micros, metrics.impressions,
         metrics.clicks FROM campaign WHERE segments.date BETWEEN '<from>' AND '<to>'`.
       - **Purchases:** `SELECT campaign.id, segments.date, metrics.conversions, metrics.conversions_value FROM
         campaign WHERE segments.date BETWEEN … AND segments.conversion_action_category = 'PURCHASE'` (U2, or the
         Task 0 fallback).
       - Merge them on (campaign, date). A campaign day with purchases but no spend row is kept, with spend 0.
    3. Same rules as Meta:
       - A window is kept only when both queries returned whole.
       - `days` lists every day of a kept window. A day with no rows has no campaigns.
       - `MAX_MS = 4 min` → `capped`.
       - A rate limit or `capped` after some windows returns those windows with `stoppedReason`.
  - **Money and numbers:**
    - `cost_micros` (int64 string) → `Decimal(micros).div(1e6).toDecimalPlaces(2)`. Rounded half-even to the
      column's 2 places. JPY etc. stay whole because Google bills them whole.
    - `conversions_value` (double) → `Decimal(String(v)).toDecimalPlaces(2)`.
    - `conversions` → `Decimal(String(v)).toDecimalPlaces(2)` (Decision 4).
    - Impressions and clicks → integers.
    - Negative, NaN or non-finite → `failed`.
  - **Currency:** every row must be in the customer's currency. GAQL returns money in the account currency, so
    there is no per-row field. The check is that the currency returned by step 1 equals `settings.currency` (done
    in the sync, Task 6).
  - **`listGoogleAdAccounts(token, envLoginId)`** (used by the picker):
    - `listAccessibleCustomers`, then for each id, the `customer_client WHERE level <= 1` query with
      `login-customer-id` = that id.
    - Collect non-manager, `ENABLED` clients with name, currency, zone and `viaManager` (the seed id when it is a
      manager, else null).
    - Sub-managers at level 1 are queried one level further, at most `MAX_DEPTH = 2`.
    - Stops at `MAX_AD_ACCOUNTS` (reuse the Meta constant, 50) and returns `truncated: true`. Also caps the seeds
      at 20.
    - De-duplicates an account reached both directly and through a manager: direct wins (no header needed).
- **Tests (unit, fixtures from Task 0):** `tests/google-ads.test.ts`:
  - The headers: token in `Authorization`; `login-customer-id` present only when set; no `developer-token`.
  - Micros to decimal: `12300000` → "12.30", `1` → "0.00", JPY.
  - Fractional conversions kept to 2 places.
  - The two queries are merged, including a purchases-only campaign day.
  - A day with no rows is listed with no campaigns.
  - Each error class maps to its reason: 401, 403 `USER_PERMISSION_DENIED`, 403 `CUSTOMER_NOT_ENABLED` → disabled,
    `CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION` → permission + projectNotApproved, 429, 400 query error, 503 retried
    then failed.
  - A rate limit on window 2 keeps window 1.
  - The time cap.
  - The account list: direct + manager clients, de-dup, the 50 cap → truncated, managers never choosable.
- **Done-check:** the module has no `prisma` import. Every log line carries only reason, status and code name.

### Task 5: Choosing the account (picker module + routes)

- **Files:**
  - `server/integrations/google-ads.ts` (new).
  - `server/integrations/ad-source.ts` (new): `saveAdSource`, extracted from `chooseMetaAdAccount`.
  - `server/integrations/meta-ads.ts`: calls `saveAdSource`; `metaAdsProblem` stays.
  - `app/api/v1/workspaces/[workspaceId]/brands/[brandId]/google-ads/accounts/route.ts` (new, GET).
  - `app/api/v1/workspaces/[workspaceId]/brands/[brandId]/data-sources/google-ads/route.ts` (new, PUT).
- **What:**
  - **`saveAdSource(tx, { kind, scope, externalId, connectionId, label, settings })`** holds what
    `chooseMetaAdAccount`'s transaction does today:
    - Switch the brand's other sources of that kind `OFF`.
    - "Same account, same connection, currency and zone, and on" → no change.
    - Otherwise drop the old chain's PENDING backfill jobs and upsert with `syncedThrough: null`.
    - Return `{ source, restarted }`.
    - Meta's behaviour must not change. The existing `meta-ads-state.db` test is the guard.
    - Google's "same" also compares `settings.loginCustomerId`.
  - **GET `google-ads/accounts?connectionId=`** (`integrations.manage`): 404 when the switch is off. Loads the
    connection by id + brand + workspace + provider `GOOGLE_ADS` (another brand's id is a 404). Rate limit 10/min
    per brand and person (`hitRateLimit`). Returns `GoogleAdAccountsDto`. `ReconnectNeeded` → 409 "Google Ads access
    expired. Reconnect it in Connections." The not-approved code (`CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION` /
    `ACTION_NOT_PERMITTED`) is expected here first: the `customer_client` queries run against real accounts. It
    becomes 503 "Google Ads isn't fully set up on this server yet. Ask your administrator.", logged once with the
    code name. Other refusals → 502 "Google didn't answer. Try again in a minute."
  - **PUT `data-sources/google-ads`** (`integrations.manage`): body `{ connectionId, customerId }` (customer id
    `^\d{10}$`).
    - Re-reads the live list. The account must be in it.
    - `loginCustomerId` comes from the list, never from the body. When the list can't tell, use
      `GOOGLE_ADS_LOGIN_CUSTOMER_ID`.
    - Settings: `{ currency, reportsIn: timeZone, loginCustomerId?, backfill: adsBackfillPlan(timeZone,
      GOOGLE_BACKFILL) }`.
    - Then `enqueueAdsBackfill` and `kickRunner()`.
    - `maxDuration = 300` like Meta's route.
  - A test account (`testAccount: true`) is choosable only when `NODE_ENV !== "production"`.
- **Tests:**
  - `tests/google-ads-picker.test.ts` (unit, stubbed fetch and prisma mock as `meta-ads-connect.test.ts` does).
  - `tests/db/google-ads-state.db.test.ts`:
    - Choose → source + backfill job.
    - Choose again → no second chain.
    - Choose another → the first goes OFF and its pending windows are dropped.
    - Another brand's connection id → 404.
    - A person without integrations.manage → 403.
    - Meta's choose still behaves as before (run `meta-ads-state.db`).
- **Done-check:** both routes answer 404 with the switch off. No response or log holds a token or Google's text.

### Task 6: The sync

- **Files:**
  - `server/data/ad-days-write.ts` (new; `replaceAdDays` and `chunks` moved from `meta-ads-sync.ts`).
  - `server/data/meta-ads-sync.ts`: imports them; passes `"META"` and `CHUNK_DAYS`.
  - `server/data/google-ads-sync.ts` (new).
  - `server/jobs/runner.ts`: import it.
  - `server/data/fx.ts`: `currenciesInUse` reads `GOOGLE_ADS` settings currency too.
- **What:**
  - **`replaceAdDays(source, platform, currency, chunk)`:** the delete filters `platform`; rows get `platform`;
    `purchases` written as a decimal string.
  - **`registerSync("GOOGLE_ADS", …)`:** a copy of the META_ADS runner's shape with Google's client:
    - Zone = `settings.reportsIn`.
    - Window = `ctx.window ?? dailyWindow(zoneToday(zone), GOOGLE_ATTRIBUTION_DAYS)`.
    - `accessToken(connection)`.
    - `fetchGoogleAdWindow`.
    - `reconnect` → `markReconnect`.
    - Currency or zone different from settings → throw ("changed at Google"), writes nothing.
    - `permission` writes nothing.
    - `rate_limited` / `capped` write what was read.
    - `afterRun: enqueueAdAlerts`.
    - If the switch is off at run time, return `{ count: 0, reason: "permission" }` without calling Google, so
      turning the feature off stops all calls the next day.
  - **`fx.currenciesInUse`:** `kind in [META_ADS, GOOGLE_ADS, SHOPIFY_ORDERS]`; ad kinds add their
    `settings.currency`.
- **Tests:**
  - `tests/db/google-ads-sync.db.test.ts` (stubbed client):
    - A window replaces only GOOGLE rows of that account and leaves META rows untouched.
    - A campaign dropped by Google for a day is gone.
    - The same window twice writes the same rows.
    - Daily + backfill overlapping → no duplicate-key error.
    - Currency changed → nothing written, job retried.
    - Reconnect → connection ERROR, source ERROR.
    - A rate limit mid-backfill keeps window 1 and doesn't advance `syncedThrough` past it.
  - The existing Meta sync tests pass unchanged.
  - `tests/fx.test.ts`: a GBP Google account brings GBP into use.
- **Done-check:** with a mock Google (`GOOGLE_ADS_API_BASE` → a local stub) on a local stack, choosing an account
  fills 180 days and a Sync now re-reads 30.

### Task 7: Reads: summary, campaigns, daily rows, export, budgets

- **Files:** `server/data/ads-read.ts`, `server/data/budgets.ts`, `server/data/sources.ts` (one helper), the
  `ads/summary`, `ads/campaigns`, `ads/export`, `ads/budgets` routes (no logic change beyond the DTO).
- **What:**
  - **`liveAdSources(scope)`** in `sources.ts`: one query over `AD_SOURCE_KINDS`.
    - Returns per platform `{ externalIds, syncedThrough, offCount }`.
    - Combined: `externalIds` as `{ platform, accountId }` pairs and `offCount`. There is no combined
      `syncedThrough`: one platform stalling must not hold the other back (see Failure modes).
    - `liveSources(scope, kind)` stays for the other kinds.
  - **`ads-read.ts`:**
    - `totals()` groups by `platform, currency`.
    - `adsSummary` builds `totals` (per currency, all platforms, Decimal sums) and `byPlatform`.
    - `adsDays` groups by `platform, currency, day` and takes `{ platform, accountId }` pairs.
    - `adsCampaigns` selects and groups by `platform` and returns it.
    - `adsExportRows` adds a "Platform" column (second, after Day).
    - Purchases sum as `Decimal`, shown with up to 2 places (whole numbers stay whole). Decision 4 ripples here:
      - `totalsOf(currency, spend, purchases, value)` takes `purchases` as a Decimal. `costPerPurchase` divides by
        it, and null stays "purchases is zero".
      - `adsDays`' `AdsDayRow.purchases` and `adsCampaigns`' raw SQL row become Decimal (the SQL `SUM` of a numeric
        column). `Number(r.purchases)` goes.
      - `adsExportRows` writes purchases as a number with up to 2 places.
    - Every query keeps `workspaceId` + `brandId` and filters `platform IN (…)`.
    - `shopRevenueOverSpend` uses spend from both platforms (Meta + Google): the blended ratio the owner asked for.
  - **`budgets.ts`:**
    - `convertedSpend(scope, from, to, currency, platforms, accounts?)` reads the given platforms' live accounts.
    - `metaPacing` becomes `platformPacing(scope, platform, budget, month, live?)`, with the same rules and the
      platform's live sources.
    - `listBudgets` calls it for every row (no more `google_later`).
    - `defaultCurrency`: the Meta account's, else the Google account's, else the shop's, else EUR.
- **Tests:**
  - Extend `tests/ads-read.test.ts`, `tests/budgets.test.ts`, `tests/db/budgets.db.test.ts`,
    `tests/db/crm-ads-read.db.test.ts`:
    - Two platforms in one currency → `totals` adds them, `byPlatform` splits them.
    - Two currencies never added.
    - Google pacing ok / no_data / no_rate.
    - Meta pacing numbers unchanged.
    - Export has the platform column.
    - Fractional purchases sum right.
    - Another brand's rows never appear.
- **Done-check:** the Meta-only DB fixtures give the same numbers as before (except the added fields).

### Task 8: Alerts

- **Files:** `server/ads/alerts.ts`, `server/notifications/ads.ts` (wording only, if it names Meta),
  `tests/db/ad-alerts.db.test.ts`, `tests/db/ad-alert-bell.db.test.ts`.
- **What:**
  - **`runAdAlerts`:** source kind `in AD_SOURCE_KINDS`. Platform = `AD_PLATFORM_OF[kind]`. `AdDay` rows filtered by
    that platform. The candidate carries `platform`, written to `AdAlert.platform`.
  - **Account subject keys** stay `<kind>:<brandId>:<accountId>[:<campaign>]`. Ids can't collide across platforms.
  - **OVER_PACE key:**
    - Meta keeps `OVER_PACE:<brandId>:<YYYY-MM>`. Changing it would re-notify this month's open Meta episode.
    - Google uses `OVER_PACE:<brandId>:GOOGLE:<YYYY-MM>`.
    - `evaluatePacing(pacing, brandId)` picks the key from `pacing.platform`.
    - Each source's job evaluates only its own platform's pacing, not "find META".
  - **`CONV_LAG_DAYS`:** stays 3 for Meta. Google gets `GOOGLE_CONV_LAG_DAYS = 7`. Google's click-date conversions
    settle later (U7); unverified, tune after a month of data.
    - `evaluateAccount` takes the lag in its context.
    - `listAlerts`' `recentFrom` rule uses the larger lag for the conversion kinds. Simplest; a Google ROAS alert
      may then show a few days longer in the chat.
  - **`adAlertText`:** "Meta" / "Google Ads" from `platform`. The OVER_PACE line names the platform. Account ids
    show as "Google Ads 123-456-7890" (hyphenated for people only).
  - **`AdAlertView`** gets `platform`.
  - **Decision 4 ripples:**
    - `AlertDayRow.purchases` becomes a Decimal.
    - `evaluateAccount` adds purchases with `.plus`.
    - `r.purchases === 0` / `> 0` become `.isZero()` / `.gt(0)`.
    - `ROAS_MIN_PURCHASES_DAY` / `_BASE` compare with `.gte`.
    - `values` write purchases with `toString()`. Old alert rows hold integers as strings, which still read fine.
- **Tests:**
  - A Google account's SPEND_UP, ROAS_DOWN and NO_PURCHASES on fixture rows.
  - Meta and Google over pace in the same month → two alerts, two notices.
  - A rerun → none new.
  - Meta's existing alert tests unchanged.
- **Done-check:** the bell, digest and chat show "Google Ads" alerts with the right wording.

### Task 9: Digest and chat tools

- **Files:** `server/digest/build.ts`, `server/chat/tools.ts`, `server/chat/prompt.ts` (if it says "Meta Ads"),
  `tests/chat-ads-tools.test.ts`.
- **What:**
  - **Digest:** `adsSection` checks `synced` for either ad kind. Figures come from `adsSummary` (now both
    platforms), plus `byPlatform` for the email lines.
  - **Chat:**
    - `adSources` → `liveAdSources`.
    - **Default range:** the 30 days ending at the latest per-platform `syncedThrough`. Each platform's rows are
      read only up to its own `syncedThrough`, and the answer says how far each is synced. So a stalled Google
      source never freezes Meta's numbers. A source in ERROR for more than 3 days is left out, with a note naming
      it.
    - **Decision 4 ripples:** `foldAds` sums purchases as Decimals. Rows print them with up to 2 places. The digest's
      `purchases` field becomes a number with up to 2 places (`shared/digest.ts` doc).
    - `adsSummary`, `adCampaigns`, `adBudgets`, `revenuePerAdSpend` descriptions say "Meta and Google Ads".
    - Rows gain a `platform` column.
    - `NO_ADS`: "No ad account is connected or none has finished its first sync."
    - `ADS_NOTES.attributionNote` names both lags (Meta 7 days; Google up to the conversion window, re-read for
      30 days).
    - `ALERTS_NOTE` names both syncs.
    - `PACING_NOTE.no_data`: "No spend synced for this platform this month yet."
    - `google_later` removed.
    - `RATIO_WHY.no_spend`: "No ad spend …".
- **Tests:**
  - Chat tools with Meta-only, Google-only and both.
  - The gate (`ads.read`) unchanged.
  - The default range with Google stuck in ERROR still covers Meta's latest days.
  - Digest with Google only.
- **Done-check:** a chat answer about "ads last month" lists both platforms separately and never adds currencies.

### Task 10: Web (apps/web, a separate branch `google-ads` there)

- **Files:**
  - `components/performance/ads-tab.tsx`, `components/performance/ad-budgets.tsx`,
    `components/performance/performance-tabs.tsx`.
  - `components/settings/api.ts` (`Provider` type), `components/settings/connections-tab.tsx` (label and
    description), `components/settings/settings-board.tsx`.
  - `components/workspace/performance-summary.tsx`, `lib/performance-summary.ts`,
    `components/workspace/chat-pane.tsx` (wording only where they say Meta).
  - `shared/` via sync-shared.
- **What:**
  - **Ads tab:**
    - The title becomes "Ads". One `SyncedAt` per ad source, with its platform name.
    - A Google account picker beside Meta's, shown when a `GOOGLE_ADS` connection exists and no Google source is on.
      Pick the connection, then the account list (name, currency, zone, "via manager …"), then Save.
    - "The first sync reads the last 180 days."
    - The campaign table gets a Platform column and a platform filter (All / Meta / Google).
    - The totals show the all-platform line, then per platform.
    - The footnote has one line per connected platform (Decision 3 wording).
    - With the switch off, nothing Google shows. The providers list says not configured.
  - **Budgets:** the `google_later` case is removed; Google pacing renders like Meta's.
  - **Connections:** a "Google Ads" card: "Read spend, clicks and purchases from your Google Ads account."
- **Tests:** web unit tests for the picker states, the table column and filter, and the footnote lines;
  `check-shared`; tsc.
- **Done-check:** a browser check on a local stack (local server against `sma-testdb`, mock Google at
  `GOOGLE_ADS_API_BASE`, egress guard on) at 375 and 1280 px:
  - Connect (mock OAuth is out of scope: seed the connection).
  - Pick an account.
  - See days fill.
  - Budgets pacing.
  - Export.
  - Switch off → hidden.
  - Never against the dev servers on 3100/3101 or Neon.

### Task 11: Review and merge

- Four-lens pre-merge review by four separate agents, the fix pass, then merge server first, then sync-shared and web.
- Neon gets the three migrations only with the owner's OK. Push only with the owner's explicit yes.
- Deploy notes for the handover:
  - Set `GOOGLE_ADS_ENABLED=true` only once the Cloud project has production access.
  - Add the Google Ads callback URL (`/api/v1/integrations/google_ads/callback`) to the OAuth client's redirect URIs.
  - Enable the "Google Ads API" in that Cloud project.

## Failure modes

| What happens | What the code does | Handled? |
|---|---|---|
| Access token expires (1 h) | `accessToken` refreshes 5 min ahead (Task 3). A refresh network blip uses the old token; the next call retries. | Yes |
| Refresh token revoked (person removed the app, changed password) or expired (consent screen in "Testing": 7 days, U8) | `googleRefresh` gets 400 `invalid_grant` → `markReconnect` → connection ERROR → sync `ReconnectNeeded` → source ERROR "needs reconnecting". Connections shows Reconnect. | Yes. "Testing" status is an owner setup question. |
| Google answers 401 mid-sync | `reconnect` → `markReconnect`, nothing written for that window, no retry. | Yes |
| Cloud project still at Test access, real account | Shows first in the picker (its `customer_client` queries hit real accounts): 503 "Google Ads isn't fully set up on this server yet." Possibly already at connect (U9). If access is lowered after a source exists, the sync gets the code → `permission`, nothing written, logged as `project_not_approved` once per run. | Partly: at sync time the person sees "permission" while the fix is ours. Upgrade: a `setup` reason in `DATA_SYNC_ERRORS`. |
| A Google source stuck in ERROR (or still backfilling) while Meta is fine | `liveAdSources`' combined `syncedThrough` is the minimum, so the chat's default range would freeze for Meta too. So the chat's default range uses each platform's own `syncedThrough` and says per platform how far it is synced. Only budgets pacing keeps "least advanced account of that platform decides". A source in ERROR for more than 3 days is left out of the default range, with a note naming it. | Yes (Task 9) |
| Explorer daily cap reached (2,880 operations for all brands) | 429 `RESOURCE_EXHAUSTED` → `rate_limited`. Kept windows are written. The next daily run picks up the rest. | Yes, per run. The cap itself is a Ceiling item. |
| Burst rate limit | Same as above. The job's partial follow-ups (FOLLOW_UPS) retry after a minute. | Yes |
| Partial day data (today, yesterday still moving) | Daily windows end yesterday in the account zone. The last 30 days are re-read and replaced every day, so late conversions and invalid-click credits land. | Yes, to 30 days. Older corrections are missed (Ceiling). |
| Re-reads overlapping (daily + Sync now + backfill) | Each window is delete-then-insert in one transaction with `skipDuplicates`. Same rows either way. Job keys de-dup the queue (sources.ts). | Yes |
| Duplicate jobs (double press on Save, two workers) | `saveAdSource`'s "no change" rule queues no second chain. A re-choose drops the old chain's pending windows in the same transaction. Idempotency keys on jobs. | Yes |
| Currency changed at Google (rare; Google doesn't allow it on a live account, but a re-created account can) | The sync compares with `settings.currency` and throws, writing nothing. Choosing the account again picks up the new currency and re-reads the backfill. | Yes |
| Account currency not an ECB currency | Rows are stored. Pacing for that currency says `no_rate`. The ratio is "no rate". Money-floored alerts are skipped and logged. | Yes (as Meta) |
| Account cancelled / suspended | `CUSTOMER_NOT_ENABLED` or status ≠ ENABLED → `permission` + disabled. Nothing written. Old rows stay. | Yes |
| Person lost access to the account, or the manager link was removed | `USER_PERMISSION_DENIED` → `permission`. Choosing again re-reads the live list, so the account vanishes from it. | Yes |
| Connection disconnected in Connections | Tokens deleted. The next sync throws `ReconnectNeeded` → source ERROR. Rows stay (like Meta). | Yes |
| Feature switched off after accounts were chosen | Runner returns `permission` without calling Google. Screens hide Google. Rows stay for when it comes back. | Yes |
| Google returns a malformed number or an unknown field (version change) | `failed`, retried, then failed with the fixed text. Logged with the code name. | Yes |
| Two brands choose the same customer id | Allowed. Each brand has its own source and rows. Each sync costs its own calls. | Yes, by design |
| Very large accounts (thousands of campaigns) | searchStream has no page limit. The 30-day window is buffered in memory: about 30 × campaigns rows. | Up to ~5k campaigns (Ceiling) |

## Ceiling

- **API quota.** Explorer access is 2,880 operations a day across every brand on the server. Each account costs
  about 2 calls a day plus 12 once for its backfill, and a few for each picker open. Explorer holds roughly 1,000
  connected accounts, assuming one searchStream = one operation (U6). Basic (15,000) or Standard is the upgrade, and
  needs brand verification of the Cloud project. A comment at `GOOGLE_ATTRIBUTION_DAYS` names this.
- **Version sunset.** v26 sunsets in November 2027. Each major version lives about a year. One constant to move,
  plus re-checking the fixtures. Put a reminder in the handover.
- **Developer token.** Google will start rejecting the header in a future major version. We never send it, so
  nothing to remove.
- **Conversion window.** Corrections older than 30 days (accounts with 60–90 day windows) are never re-read.
  Upgrade: read the account's longest window from `conversion_action` and re-read that many days. It costs nothing
  extra in calls (still two per day).
- **Memory.** A 30-day window is buffered whole. At ~5k campaigns that is ~150k rows. Smaller chunks are the
  upgrade (the chunk size is a constant).
- **One account per brand,** as with Meta. Several accounts per brand needs the picker and `saveAdSource` to stop
  switching others off. Reads already handle several accounts.
- **Picker breadth.** 20 seeds, depth 2, 50 accounts. An agency login with more sees `truncated` and should use a
  login with only this business's accounts.
- **Reads.** The new `(brandId, platform, day)` index carries the per-request sums to a few hundred campaigns ×
  366 days per platform. Past that, a per-day rollup.
- **Purchases category.** Only conversion actions categorised as Purchase count. An account that tracks sales
  under another category shows 0 purchases (the footnote says so).

## Owner questions

(Ordered by what blocks the most.)

1. What access level does the Google Cloud project behind `GOOGLE_CLIENT_ID` have on the Google Ads API Overview page (Test, Explorer, Basic, Standard)? Without Explorer or above, no real account can be read.
2. Is that project's OAuth consent screen "In production" and verified for the `adwords` scope? In "Testing", refresh tokens expire after 7 days.
3. May we drop `GOOGLE_ADS_DEVELOPER_TOKEN` (Google ignores it since 2026-09-09) and use `GOOGLE_ADS_ENABLED=true` as the switch, or keep the old name as the switch?
4. Should "purchases" for Google mean only Purchase-category conversions (comparable with Meta), or all primary conversions (what Google Ads shows as "Conv.")?
5. Is showing fractional purchases (for example 2.6) acceptable, or should each campaign day be rounded?
6. Can you give us a Google Ads test manager account with one client for fixtures and a first live check?
7. Is re-reading the last 30 days enough, or do your Google accounts use a longer conversion window?
8. Should the digest show Google and Meta as one ads total per currency with a per-platform line, or as two separate blocks?
