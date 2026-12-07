# Ads checklist: roadmap for what is left

Written 2026-12-07 on branch `google-ads`. Plan only. Not yet reviewed: every phase below gets its own detailed plan
and a four-lens review by four separate agents before work starts. Web + server only; no mobile.

Platform field and endpoint names below (Meta `effective_status`, `promoted_object.product_set_id`, `customaudiences`;
Google `campaign.primary_status`, `campaign.start_date` / `end_date`, `campaign_criterion`, `shopping_performance_view`;
Shopify `customerJourneySummary`; the Business Profile Performance API) are from memory and **unverified**. Each
phase's detailed plan checks them against the current docs first.

Sizes: **S** about a day, **M** 2–4 days, **L** a week or more (one agent, including tests and review fixes).

## Already done

- **Meta Ads connection and daily sync.** Login or system token, account picker, 180-day backfill, 7-day re-read,
  `AdDay`, alerts, budgets, digest, chat tools.
- **Shopify orders connection and daily sync.** Token path and AskCart, `ShopOrder` and `ShopOrderLine`, history,
  ex-VAT revenue.
- **Date range picker** on the performance tabs.
- **Google Ads connection.** Planned in `2026-12-07-google-ads-connection.md`. Several items below depend on it.

## Phases at a glance

| Phase | Items | Why this order |
|---|---|---|
| 1 | Google Ads connection (separate plan); campaign list with status (A); daily spend and analytics views (B) | Cheap. Uses what is stored. Makes the Ads tab complete for both platforms. |
| 2 | Google Business Profile daily sync (C); campaign targeting details (D) | Stored data the later steps read. D is read-only and live. |
| 3 | ROAS and attributed sales per day (E) | Needs Shopify order fields (a privacy decision) and Phase 1. |
| 4 | Campaign → product catalogue (F); review auto-replies (G) | Biggest. Each needs owner rules first. G needs C. |

## A. List all ongoing campaigns per platform

- **Now:**
  - `adsCampaigns` (`server/data/ads-read.ts`) lists only campaigns with an `AdDay` row in the range, so with spend
    or delivery.
  - No status is read: Meta's insights call doesn't ask for it, and `AdDay` has no column for it.
  - A campaign that is on but didn't spend is invisible. A paused one that spent last week looks the same as a live
    one.
- **Gap:** status per campaign (active, paused, ended, in review), and campaigns with no spend.
- **Approach:**
  - New table `AdCampaign` (brandId, platform, accountId, campaignId, name, status, objective / channel type,
    daily or lifetime budget and currency, start and end, `readAt`). Unique on (brandId, platform, accountId,
    campaignId). One row per campaign, overwritten.
  - Filled in the same daily sync run, after the days are written, by one extra call:
    - **Meta:** `GET act_<id>/campaigns?fields=id,name,effective_status,objective,daily_budget,lifetime_budget,start_time,stop_time&limit=500`,
      paged by the `after` cursor like `metaAdAccounts`, same error classes.
    - **Google:** `SELECT campaign.id, campaign.name, campaign.status, campaign.primary_status,
      campaign.advertising_channel_type, campaign_budget.amount_micros, campaign.start_date, campaign.end_date FROM
      campaign WHERE campaign.status != 'REMOVED'`.
  - A campaign missing from the answer is marked `REMOVED`, never deleted (its days still point at it).
  - The campaigns route gets `?status=active|all`. It joins `AdCampaign` with the range sums, so a live campaign
    with no spend shows with zeros.
  - **Bonus:** `objective` fixes the alerts ceiling "NO_PURCHASES needs an earlier purchase as a stand-in for a
    sales objective" (`server/ads/alerts.ts`).
- **Reuse:** the sync runners (`meta-ads-sync.ts`, the Google one), the clients' `classify` and call helpers,
  `adsCampaigns`.
- **Size:** M (both platforms).
- **Depends on:** the Google Ads connection for the Google half. Meta can go first.
- **Owner questions:** what counts as "ongoing" (delivering now, or anything not ended)? Show budgets per campaign?

## B. Daily spend and detailed analytics views

- **Now:**
  - The daily rows exist and are summed per currency and day by `adsDays` (`server/data/ads-read.ts`), but only the
    chat tool `adsSummary` uses them.
  - The web Ads tab (`apps/web/components/performance/ads-tab.tsx`) shows totals against the previous period, the
    campaign table and budgets. There is no chart and no per-day table.
  - Impressions and clicks are stored but not shown as CTR or CPC on the tab.
- **Gap:** a daily view (spend, purchases, ROAS per day), per campaign drill-down by day, and the efficiency figures
  (CTR, CPC, CPM, cost per purchase) on screen.
- **Approach:**
  - New route `GET ads/days?from&to[&platform][&campaignId]` (`ads.read`, `ADS_MAX_DAYS`). It calls `adsDays`,
    extended with optional campaign and platform filters. One row per day and currency, so it is never summed
    across currencies.
  - The chat's `foldAds` CTR and CPC maths moves into `ads-read.ts`, so the tab and the chat share one definition.
  - **Web:**
    - A daily chart above the campaign table: spend bars, ROAS line, one currency at a time with a currency switch
      when there are several. Read the dataviz rules first.
    - A "Days" table under it, exportable (the existing export already has campaign days).
    - Clicking a campaign row opens a side panel with that campaign's days. The same panel later holds F and D.
- **Reuse:** `adsDays`, `foldAds` (`server/chat/tools.ts`), `ExportCsvButton`, the range picker, the design system's
  panel rules.
- **Size:** M (route S, web M).
- **Depends on:** nothing. It gets better with A (campaign status in the panel).
- **Owner questions:** which figures matter most on the chart (spend + ROAS, or spend + purchases)? Is the campaign
  side panel the right place, or a full page?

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
  - Optionally the location's performance numbers (calls, direction requests, website clicks, searches) per day.
  - A web screen.
- **Approach:**
  - New `DataSourceKind` `GOOGLE_BUSINESS` (own migration). A `registerSync` runner reads, per location:
    1. **Reviews, updated since the cursor,** paged by `nextPageToken`, `orderBy=updateTime desc`, stopping at the
       cursor. They are upserted into a new `GoogleReview` table: brandId, locationId, reviewId, rating, comment
       (original text via `originalReviewText`), author display name or null, createTime, updateTime, reply text,
       reply updateTime, `deletedAt`.
    2. **Optionally, daily metrics** from the Business Profile Performance API
       (`locations/*:fetchMultiDailyMetricsTimeSeries`, verify the name and quota first) into a `BusinessDay` table.
  - The first run backfills every review (paged). The daily run uses the cursor. A weekly full pass catches deleted
    reviews.
  - `businessReviews` reads the table when the source has synced, and keeps the live path as a fallback.
    `replyToReview` writes the reply into the row as well as to Google.
  - **Web:** a "Reviews" section (inbox.read) under Customers, with the reply box and the existing draft button
    (`server/customers/drafts.ts`, kind `review`).
  - **Personal data:** reviewer names and texts are public on Google, but storing them is new. Retention follows
    the CRM retention question.
- **Reuse:** `registerSync`, the sources job, `cachedRead` / `forgetRead`, `businessConnection`, `google()` helper,
  `limit`, `originalReviewText`, the alerts episode helper (`server/alerts/episode.ts`) for "new 1–2 star review".
- **Size:** L (sync M, web screen M, metrics S–M if wanted).
- **Depends on:** nothing technical. The owner's retention answer for stored reviews.
- **Owner questions:** store reviewer names and texts, and for how long? Do you want the daily profile numbers
  (calls, directions, clicks) too? Several locations per brand?

## D. Targeting and audience details per campaign

- **Now:** nothing. We read only campaign-level numbers.
- **Gap:** who each campaign is shown to.
  - **Meta:** ad set targeting (age, gender, locations, interests, custom and lookalike audiences, placements).
  - **Google:** campaign and ad group criteria (locations, languages, audiences, keywords for Search, devices,
    schedule).
- **Approach:**
  - **Read live when the campaign panel (B) opens,** with a 15-minute `cachedRead` per campaign. Don't store it:
    targeting changes rarely, is only looked at, and is large. That keeps the sync cost flat.
  - **Meta:** `GET <campaign_id>/adsets?fields=name,targeting,status,optimization_goal`, with `ads_read`
    (already granted). Custom audience names come from `customaudiences` (verify whether ads_read suffices).
  - **Google:** `campaign_criterion` and `ad_group_criterion` queries (location, language, user_list, keyword,
    device). `geo_target_constant` resolves location names (one more query, cached a day).
  - Shown as plain lines in the panel: "Women 25–44 · France, Belgium · Interests: Home decor …". Never raw JSON.
  - Treat audience names as text from the platform: pass them through `cleanTitle`.
- **Reuse:** the clients' call and error helpers, `cachedRead`, the per-brand `hitRateLimit` like the pickers.
- **Size:** M (both platforms), S per platform for a first version (locations, age, gender only).
- **Depends on:** B (the panel), and the Google Ads connection for Google.
- **Owner questions:** which targeting details matter (only the basics, or interests and audiences)? Is read-only
  enough, or will you want to change targeting from here later (that needs write scopes, a much bigger step)?

## E. ROAS and attributed sales per day

- **Now:**
  - The platforms report ROAS per campaign (`purchaseValue ÷ spend` from `AdDay`, the platform's own attribution:
    Meta 7-day click / 1-day view; Google per conversion action).
  - The tab also shows a blended ratio, `shopRevenueOverSpend`: Shopify net sales without VAT ÷ all ad spend
    converted through ECB rates.
  - Nothing links an order to a campaign.
  - `ShopOrder` stores totals, `sourceName`, and (AskCart only) statuses and discount codes. `ShopOrderLine` stores
    line items with product ids (AskCart only).
  - `ORDER_FIELDS` (`server/data/shopify-orders.ts`) is a deliberate allow-list with no customer data. Adding a field
    is a privacy decision.
- **Gap:** for each day, the orders and revenue we can tie to each platform (and ideally campaign) from our own
  data, and ROAS from that next to the platform's.
- **Approach, in two steps:**
  1. **Capture the order's landing data** (privacy decision first):
     - Shopify Admin GraphQL has `customerJourneySummary { firstVisit { landingPage referrerUrl source
       utmParameters { source medium campaign content term } } lastVisit { … } }` on `Order`. Verify the field
       names, the scope, and whether it is filled for every channel.
     - The landing URL carries `gclid` / `gbraid` / `wbraid` for Google and `fbclid` for Meta, plus our UTMs.
     - Store only derived, non-personal fields on `ShopOrder`:
       - `landingSource` (google_ads / meta / other / unknown), from click id presence and then `utm_source`;
       - `utmCampaign` (truncated);
       - `firstVisitAt`.
     - Never the full URLs (they can hold emails in query strings) and never the click ids themselves.
     - The token path adds the field to `ORDER_FIELDS`. **AskCart must send it too.** Ask AskCart; until then those
       orders stay `unknown`.
  2. **A daily rollup** `AttributedDay` (brandId, day in brand zone, platform, campaignKey, currency, orders,
     netExVat). Computed by a job after the Shopify sync. Re-reads the last 30 days like Google's window.
     - Campaign match: `utm_campaign` equal to the platform's campaign id (recommend `{{campaign.id}}` in Meta URL
       parameters and `{campaignid}` in Google's tracking template), else the campaign name, else
       platform-level only.
     - Attributed ROAS = attributed net sales ÷ that platform's (or campaign's) spend, converted with `rateTable`.
       It sits beside the platform ROAS, not instead.
- **Model choice:** last click by landing source on the order's own session is the honest first version. A
  multi-touch model needs visit history we don't have. Say so on screen.
- **Reuse:** `exVat` (`server/data/sales-read.ts`), `convertedSpend`, `rateTable`, the Shopify sync's cursor and
  history windows, `brandZone` for days, the `shopRevenueOverSpend` "why" pattern.
- **Size:** L (capture M incl. AskCart coordination, rollup M, screen S–M).
- **Depends on:** Google Ads connection; an owner privacy decision; AskCart sending the journey fields; the
  advertiser adding UTMs.
- **Owner questions:** may we store each order's landing source and UTM campaign (not URLs, not click ids)? Will you
  add `utm_campaign={{campaign.id}}` to Meta ads and `{campaignid}` to Google? Last-click is acceptable as the first
  model? Should attributed ROAS appear in alerts?

## F. Click a campaign to see its catalogue of products

- **Now:**
  - Nothing maps ads to products.
  - We hold the brand's catalogue (products imported from Shopify, `server/catalog/*`) and AskCart order lines with
    product ids (`ShopOrderLine`).
- **Gap:** for a campaign, the products it advertises (and, with E, the products it sold).
- **Approach, three sources in order of reliability:**
  1. **Meta catalogue campaigns** (Advantage+ catalogue ads): campaign → ad sets → `promoted_object.product_set_id`
     → `GET <product_set_id>/products?fields=retailer_id,name`. Match `retailer_id` to the Shopify variant or
     product id our catalogue holds. Needs `catalog_management` or business access; verify it works with
     `ads_read` alone.
  2. **Google Shopping and Performance Max:** `shopping_performance_view` (product item id, title, cost, clicks,
     conversions per campaign). That gives both the products and their spend, and is the best data of the three.
     Item ids are Merchant Center offer ids (Shopify's Google channel uses `shopify_<country>_<product>_<variant>`;
     verify).
  3. **Anything else:** match each ad's destination URL (Meta creative `link_url` / `object_story_spec`; Google
     `ad_group_ad.ad.final_urls`) against product URLs in the catalogue, by handle.
  - A new table `AdCampaignProduct` (brandId, platform, campaignId, productId, source: catalogue|shopping|url,
    plus spend and clicks per day for Google Shopping) refreshed daily for active campaigns (A) only.
  - The campaign panel (B) lists the products with their pictures from the catalogue. With E, it adds units sold
    from orders that landed from that campaign.
- **Reuse:** the catalogue tables and product pictures, `ShopOrderLine` product ids, the panel from B, A's campaign
  list (to limit the work to active campaigns).
- **Size:** L (Google Shopping M, Meta catalogue M, URL matching M).
- **Depends on:** A and B; the Google Ads connection; for "products sold", E.
- **Owner questions:** do you run Meta catalogue ads, Google Shopping or Performance Max today? Which first? Is
  "products the ad links to" enough where there is no catalogue?

## G. Automate replies to Google Business Profile reviews

- **Now:**
  - Manual reply: `POST google/reviews/<id>/reply` (`publish.execute`), audited with its text.
  - AI drafting: `server/customers/drafts.ts` (kind `review`), rate-capped, never sends.
  - Reading reviews needs `inbox.read`. Only mobile has a screen (see C).
  - No rules, no queue, no auto-send.
- **Gap:** rules for which reviews get a reply and how, an approval step, safety checks, and a web place to see it.
- **Approach:**
  - **Needs C** (stored reviews and a cursor): the job reacts to new reviews from the daily sync, not to live reads.
  - **Brand settings:** which star ratings are auto-drafted, which are auto-sent (recommended default: none; drafts
    only), quiet hours, a signature, the language rule (review's language), and banned phrases.
  - **Flow:**
    - New review → draft with `drafts.ts` (kind review, plus brand context) → stored as a `ReviewReply` row
      (DRAFT) → notification to people with `publish.execute`.
    - Approve sends via `replyToReview`.
    - Auto-send only for ratings the owner opted in (for example 5 stars with no text, or 4–5 stars with short
      positive text), and only after a delay (for example 2 hours) so a person can stop it.
  - **Safety:**
    - Never auto-send for 1–3 stars, for reviews that mention health, safety, refunds, legal words, staff names or
      a competitor (a keyword list plus a model check).
    - Never auto-send when the review was edited after drafting.
    - A daily cap per location.
    - Every sent reply is audited (already) and marked automatic or approved by.
  - **Re-use the approval pattern:** check how content approvals work (`content.approve`, the workflow
    notifications in `server/notifications/workflow.ts`) before building a queue. A review reply may fit as a small
    content item type instead of a new table. Decide in the detailed plan after reading that code.
  - **Permissions:** drafting and the queue need `inbox.read`; sending stays `publish.execute`; changing the rules
    needs `integrations.manage` or a new key through the role matrix (no hard-coded roles).
  - **Web:** the Reviews section from C gets a "Suggested replies" tab with approve, edit, discard.
- **Reuse:** `drafts.ts`, `replyToReview`, the notification and bell code, the audit events, `hitRateLimit`, the
  role matrix.
- **Size:** L.
- **Depends on:** C; owner rules; the EU AI Act check for automated public replies (disclose AI drafting?).
- **Owner questions:** should any reply go out without a person approving it? If yes, for which star ratings? Who
  approves? Should replies say they were drafted with AI? How fast must a reply go out?

## Cross-cutting

- **Permissions:** everything here reads through `ads.read`, `crm.read`, `inbox.read`, `publish.execute` and
  `integrations.manage` via the role matrix. Attributed sales (E) need both `ads.read` and `crm.read`, like
  `shopRevenueOverSpend` today.
- **Tests:** every phase on the local Docker `sma-testdb:55432` with mocked platform APIs. Never Neon.
- **Quota:** C, D and F add calls to the Business Profile, Marketing and Google Ads quotas. Each plan names its
  calls per brand per day against the project-wide caps (Google Ads Explorer: 2,880 operations a day).

## Owner questions

(Ordered by what blocks the most.)

1. May we store each Shopify order's landing source and UTM campaign (no URLs, no click ids), and will you ask AskCart to send the order's customer journey fields?
2. Will you add `utm_campaign={{campaign.id}}` to Meta ad URLs and `{campaignid}` to Google's tracking template, so orders can be matched to campaigns?
3. Should any Google review reply be sent without a person approving it, and if so for which star ratings?
4. May we store Google reviews (reviewer name and text), and for how long?
5. Do you run Meta catalogue ads, Google Shopping or Performance Max today, and which matters first for the product view?
6. What counts as an "ongoing" campaign: delivering now, or anything not ended?
7. Which targeting details matter: basics (locations, age, gender) or also interests and audiences?
8. Do you want the Business Profile's daily numbers (calls, direction requests, website clicks) stored too?
9. Which two figures should the daily ads chart show first: spend and ROAS, or spend and purchases?
10. Should replies drafted by AI say so publicly?
