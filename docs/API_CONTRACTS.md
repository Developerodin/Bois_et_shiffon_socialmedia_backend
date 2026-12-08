# API Contracts — Multi-Brand AI CMO Platform

**Style:** Next.js Route Handlers under `/api/v1/...` (version prefix for future compatibility).  
**Format:** JSON request/response; errors use RFC 7807-like shape `{ type, title, status, detail, errors? }`.  
**Auth:** Session cookie (Auth.js, DEC-001); session cookie uses `SameSite=Lax` and CSRF protection per Auth.js defaults on mutating routes.

**Workspace context:** Routes under `/api/v1/workspaces/:workspaceId/...` are canonical. If `X-Workspace-Id` is sent, it **must equal** `:workspaceId`; mismatch → `403`. Every handler calls `requireWorkspaceMember(session.userId, workspaceId)` before service logic (prevents header/path IDOR).

**Brand context (DEC-021):** Brand-scoped resources live under `/api/v1/workspaces/:workspaceId/brands/:brandId/...`. If `X-Brand-Id` is sent on brand routes, it **must equal** `:brandId`; mismatch → `403`. Handlers call `requireBrandAccess(workspaceId, brandId, userId)` and assert every loaded entity’s `(workspaceId, brandId)` matches the path. **Archived** brands → `409` on mutating routes; read allowed for history where capability permits.

**Portfolio context (DEC-022):** Aggregates only under `/api/v1/workspaces/:workspaceId/portfolio/...` — never reuse brand-scoped entity ids across brands in one response body without explicit `brandId` on each item.

---

## 1. Capabilities (authoritative — DEC-019)

Every mutating handler calls `requireCapability(workspaceId, userId, capability)` **and** brand access when under `.../brands/:brandId/...`. `WorkspaceRole` supplies defaults; duty flags on `TeamAssignment` may add capabilities without changing role. Optional `BrandMember` may restrict which brands a user sees (DEC-021).

| Capability | Default roles | Notes |
|------------|---------------|-------|
| `brand.manage` | ADMIN+ | Create/archive brands, onboard profile |
| `brand.read` | all members | List brands user can access |
| `portfolio.read` | ADMIN+ (default) | Workspace roll-up dashboards (DEC-022) |
| `content.read` | all members | Brand-scoped when in brand routes |
| `content.create` | EDITOR+ | |
| `content.edit` | EDITOR+ | |
| `content.approve` | REVIEWER+, ADMIN | Brand approver duty |
| `content.approve.self` | OWNER only | DEC-008 separation override |
| `content.approve.waive` | ADMIN+ with commercial duty | Waive **waivable** blockers only (DEC-020) |
| `content.publish` | ADMIN, OWNER | |
| `product.edit` | EDITOR+ | |
| `commercial.campaign.manage` | ADMIN+ | Commercial owner duty |
| `commercial.offer.manage` | ADMIN+ | Offer validity waivers |
| `integration.manage` | ADMIN+ | OAuth connect/disconnect |
| `audit.read` | ADMIN+ | |
| `settings.manage` | ADMIN+ | |

Publish requires `content.publish` **and** valid `PublicationPackage` + `ApprovalDecision` (service checks — not capability alone).

### Role matrix (UI hint only — server uses capabilities)

| Role | Typical capabilities |
|------|-------------------|
| VIEWER | `content.read` |
| REVIEWER | + `content.approve` |
| EDITOR | + `content.create`, `content.edit`, `product.edit` |
| ADMIN | + `content.publish`, `integration.manage`, `commercial.*`, `audit.read`, `settings.manage` |
| OWNER | all + `content.approve.self` |

### Brief role mapping (REQ-BRIEF-002)

Operational duties are **separate from** `WorkspaceRole` even when one user holds multiple hats:

| Brief role | Typical `WorkspaceRole` | Capabilities |
|------------|-------------------------|--------------|
| Social media manager | `EDITOR` or `ADMIN` | Opportunities, calendar, convert to brief |
| Designer / editor | `EDITOR` | Drafts, assets, production states |
| Brand approver | `REVIEWER` or `ADMIN` | Approve / reject / request changes (REQ-BRIEF-065) |
| Commercial owner | `ADMIN` (duty flag) | Product priorities, campaigns, offer rules (REQ-BRIEF-012) |

`TeamAssignment.approvalDuty` / settings flags should encode approver and commercial-owner duties without collapsing permissions (see DEC-008).

**Revoked membership:** cache membership per request; on 403 do not leak whether resource id exists (AT-001).

**Cross-workspace denial:** all `:entityId` routes must scope `where: { id: entityId, workspaceId }` (and `brandId` on brand routes) — document tests in `ADVERSARIAL_ACCEPTANCE_TESTS.md`.

---

## 1b. State transitions (`ContentWorkflowStatus`)

`ContentWorkflowStatus` tracks production/calendar UX (REQ-BRIEF-063). It does **not** authorize publish.

| From | To | Requires | Side effects |
|------|-----|----------|--------------|
| `*` → `AWAITING_APPROVAL` | Editor submits for review | `content.edit` | Notify approvers |
| `AWAITING_APPROVAL` → `APPROVED` | Package approved | Valid `ApprovalDecision` on current `PublicationPackage` | Update workflow mirror only |
| `APPROVED` → `IN_PRODUCTION` / `DRAFT_REVIEW` | Changes requested | `ApprovalDecision` = `CHANGES_REQUESTED` | Invalidate pending publish |
| `APPROVED` → `PUBLISHED` | Successful publish or manual registration | `PublishedPost` created | Set only after publish succeeds |
| Any → `BLOCKED` | Hard blocker on quality run | — | Surface blockers in UI |

Illegal transitions return `409`. Publish service ignores `workflowStatus === APPROVED` unless package approval state matches.

---

## 2. Common Zod primitives

```typescript
// lib/schemas/common.ts (to be created)
export const WorkspaceId = z.string().uuid();
export const BrandId = z.string().uuid();
export const Pagination = z.object({
  cursor: z.string().optional(),
  limit: z.coerce.number().min(1).max(100).default(20),
});
export const ApiError = z.object({
  type: z.string(),
  title: z.string(),
  status: z.number(),
  detail: z.string().optional(),
  errors: z.record(z.array(z.string())).optional(),
});
```

---

## 3. Workspace & auth

| Method | Path | Permission | Request | Response |
|--------|------|------------|---------|----------|
| GET | `/api/v1/me` | authenticated | — | `{ user, workspaces[] }` |
| POST | `/api/v1/workspaces` | authenticated | `CreateWorkspace` | `Workspace` |
| GET | `/api/v1/workspaces/:workspaceId` | member | — | `WorkspaceDetail` |

```typescript
const CreateWorkspace = z.object({
  name: z.string().min(1).max(120),
  slug: z.string().regex(/^[a-z0-9-]+$/),
});
```

---

## 3b. Brands (workspace level)

| Method | Path | Capability | Notes |
|--------|------|------------|-------|
| GET | `.../brands` | `brand.read` | Brands user may access; includes `status` |
| POST | `.../brands` | `brand.manage` | Onboard new brand (REQ-PLAT-001) |
| GET | `.../brands/:brandId` | `brand.read` | Brand + profile summary |
| PATCH | `.../brands/:brandId` | `brand.manage` | Display name; `ARCHIVED` sets `archivedAt` |
| GET | `.../brands/:brandId/members` | `brand.manage` | Optional `BrandMember` list |
| PUT | `.../brands/:brandId/members/:userId` | `brand.manage` | Grant/revoke brand access |

```typescript
const CreateBrand = z.object({
  slug: z.string().regex(/^[a-z0-9-]+$/),
  displayName: z.string().min(1).max(120),
  websiteUrl: z.string().url().optional(),
  locales: z.array(z.string()).optional(),
});
```

---

## 3c. Portfolio (workspace roll-up — DEC-022)

| Method | Path | Capability | Notes |
|--------|------|------------|-------|
| GET | `.../portfolio/dashboard` | `portfolio.read` | Counts/alerts per brand; no cross-brand content bodies |
| GET | `.../portfolio/analytics/summary` | `portfolio.read` | Aggregated KPIs with `brandId` breakdown |

Portfolio handlers **must not** accept arbitrary `brandId` list from client without verifying user has `brand.read` on each id.

---

## 4. Brand profile & rules (Screen 2)

Prefix: `.../brands/:brandId/...`

| Method | Path | Permission | Notes |
|--------|------|------------|-------|
| GET | `.../profile` | VIEWER+ | Brand profile + active rule version |
| PUT | `.../profile` | ADMIN+ | Update profile fields |
| POST | `.../profile/rules` | ADMIN+ | New `BrandRuleVersion` |
| GET | `.../profile/rules` | VIEWER+ | List versions |

```typescript
const BrandProfileUpdate = z.object({
  websiteUrl: z.string().url().optional(),
  voiceSummary: z.string().max(8000).optional(),
  pillars: z.array(z.object({ name: z.string(), description: z.string() })).optional(),
  locales: z.array(z.string()).optional(),
});

const BrandRuleCreate = z.object({
  allowedClaimIds: z.array(z.string().min(1)),
  prohibitedClaims: z.array(z.string()),
  visualGuidelines: z.string().max(16000),
  effectiveAt: z.coerce.date().optional(),
});
```

---

## 5. Products (Screen 3)

All paths under `.../brands/:brandId/...`.

| Method | Path | Permission |
|--------|------|------------|
| GET | `.../products` | VIEWER+ |
| POST | `.../products` | EDITOR+ |
| GET | `.../products/:productId` | VIEWER+ |
| PATCH | `.../products/:productId` | EDITOR+ |
| DELETE | `.../products/:productId` | ADMIN+ |
| POST | `.../products/:productId/snapshots` | EDITOR+ |
| GET/POST | `.../campaigns` | `commercial.campaign.manage` / `content.read` |
| GET/PATCH | `.../campaigns/:campaignId` | manage / read |
| GET/POST | `.../offers` | `commercial.offer.manage` / read |

```typescript
const ProductCreate = z.object({
  sku: z.string().min(1).max(64),
  name: z.string().min(1).max(256),
  category: z.string().optional(),
  url: z.string().url().optional(),
  material: z.string().optional(),
  dimensions: z.string().optional(),
  price: z.string().regex(/^\d+(\.\d{1,2})?$/).optional(), // decimal string → Prisma Decimal
  currency: z.string().length(3).optional(),
  stockStatus: z.enum(["IN_STOCK", "LOW", "OUT_OF_STOCK", "UNKNOWN"]),
});
```

---

## 6. Dashboard (Screen 4)

| Method | Path | Permission | Response |
|--------|------|------------|----------|
| GET | `.../brands/:brandId/dashboard/today` | VIEWER+ | `TodaySummary` (brand-scoped) |
| GET | `.../portfolio/dashboard/today` | `portfolio.read` | `PortfolioTodaySummary` (per-brand slices) |

```typescript
const TodaySummary = z.object({
  opportunitiesAwaitingReview: z.number(),
  pendingApprovals: z.number(),
  upcomingDeadlines: z.array(z.object({ calendarItemId: z.string().uuid(), dueAt: z.string().datetime() })),
  alerts: z.array(z.object({ code: z.string(), message: z.string(), severity: z.enum(["info", "warn", "error"]) })),
});
```

---

## 7. Research (Screen 5)

| Method | Path | Permission |
|--------|------|------------|
| GET | `.../sources` | VIEWER+ |
| POST | `.../sources` | ADMIN+ |
| PATCH | `.../sources/:sourceId` | ADMIN+ |
| POST | `.../sources/:sourceId/collect` | EDITOR+ | triggers `Job` |
| GET | `.../collection-runs` | VIEWER+ |
| GET | `.../opportunities` | VIEWER+ |
| POST | `.../opportunities/:id/feedback` | EDITOR+ |

```typescript
const OpportunityFeedback = z.object({
  action: z.enum(["SHORTLIST", "REJECT", "REQUEST_ANGLE"]),
  reason: z.string().max(2000).optional(),
  alternativeAngle: z.string().max(4000).optional(),
});
```

---

## 8. Content studio (Screen 6)

| Method | Path | Permission |
|--------|------|------------|
| GET/POST | `.../briefs` | EDITOR+ |
| GET/POST | `.../drafts` | EDITOR+ |
| POST | `.../drafts/:draftId/versions` | EDITOR+ |
| POST | `.../drafts/:draftId/generate` | EDITOR+ | AI workflow |
| POST | `.../drafts/:draftId/variants` | EDITOR+ |
| GET | `.../drafts/:draftId/versions` | VIEWER+ |

```typescript
const GenerateDraft = z.object({
  workflow: z.enum(["CAPTION", "CAROUSEL", "REEL_SCRIPT", "REPURPOSE", "CHANNEL_ADAPT"]),
  options: z.record(z.unknown()).optional(),
});

const ContentVersionBody = z.object({
  caption: z.string().optional(),
  slides: z.array(z.object({ headline: z.string(), body: z.string() })).optional(),
  reelScript: z.object({ hook: z.string(), beats: z.array(z.string()) }).optional(),
});
```

---

## 9. Calendar (Screen 7)

| Method | Path | Permission |
|--------|------|------------|
| GET | `.../calendar` | VIEWER+ | query `from`, `to` |
| POST | `.../calendar/items` | EDITOR+ |
| PATCH | `.../calendar/items/:id` | EDITOR+ |

---

## 10. Publication packages & approval (Screen 8)

| Method | Path | Capability |
|--------|------|------------|
| POST | `.../drafts/:draftId/publication-packages/seal` | `content.edit` | Build + seal package from current version + variant + media + connection |
| GET | `.../publication-packages/:packageId` | `content.read` |
| POST | `.../publication-packages/:packageId/quality-runs` | `content.edit` |
| GET | `.../publication-packages/:packageId/quality-runs` | `content.read` |
| POST | `.../versions/:versionId/comments` | `content.approve` |
| POST | `.../publication-packages/:packageId/approve` | `content.approve` | DEC-008 + DEC-016 |
| POST | `.../publication-packages/:packageId/reject` | `content.approve` |
| POST | `.../publication-packages/:packageId/waive-blocker` | `content.approve.waive` | Waivable checks only (DEC-020) |

```typescript
const SealPublicationPackage = z.object({
  contentVersionId: z.string().uuid(),
  connectionId: z.string().uuid(),
  channelVariantId: z.string().uuid().optional(),
  visualAssetIds: z.array(z.string().uuid()).min(1),
  destinationUrl: z.string().url(),
  trackingParams: z.record(z.string()).optional(),
  productSnapshotIds: z.array(z.string().uuid()),
  offerIds: z.array(z.string().uuid()).optional(),
  campaignId: z.string().uuid().optional(),
});

const ApprovePackage = z.object({
  comment: z.string().max(2000).optional(),
  ownerSeparationOverride: z.boolean().optional(), // requires content.approve.self
});

const WaiveBlocker = z.object({
  qualityRunId: z.string().uuid(),
  reason: z.string().min(1).max(2000),
});
// Server asserts: non-waivable blockers → 403; append ApprovalDecision; update PublicationPackageApprovalState
```

---

## 11. Publishing (Screen 9)

| Method | Path | Capability |
|--------|------|------------|
| POST | `.../publication-packages/:packageId/publish` | `content.publish` |
| POST | `.../publications/manual` | `content.publish` | register manual post |
| GET | `.../publications` | `content.read` |

```typescript
const PublishRequest = z.object({
  idempotencyKey: z.string().min(8).max(128),
});
// Connected scheduling deferred (REQ-BRIEF-098, DEF-008). Publish is immediate when integration supports it.

const ManualPublication = z.object({
  publicationPackageId: z.string().uuid(),
  platform: z.string(),
  permalink: z.string().url(),
  publishedAt: z.string().datetime(),
});
```

**Server guards (DEC-016, DEC-020):** latest `ApprovalDecision` = `APPROVED` with matching `packageHash`; package not superseded; `contentVersionId` = `draft.currentVersionId`; connection `health=healthy` and capability `publish`; fresh stock/offer validation; no non-waivable `QualityRun` blockers; `mediaUrls` public HTTPS (DEC-013); ambiguous prior attempt → reconcile (DEC-015).

---

## 12. Background jobs (DEC-006, DEC-015)

| Method | Path | Permission | Notes |
|--------|------|------------|-------|
| POST | `/api/v1/jobs/run` | `Authorization: Bearer ${CRON_SECRET}` | Claims batch of jobs atomically; respects leases |

**Claim algorithm (documented contract):**

1. `BEGIN` transaction.
2. Select up to N rows `WHERE status='PENDING' AND runAt<=now() AND (leasedUntil IS NULL OR leasedUntil < now()) ORDER BY runAt FOR UPDATE SKIP LOCKED`.
3. Update each to `RUNNING`, set `leasedBy`, `leasedUntil=now()+interval`.
4. `COMMIT`; process outside transaction; on success/failure update status per DEC-015.

Worker validates every entity id in `payload` belongs to `Job.workspaceId` and, when `Job.brandId` is set, to that `(workspaceId, brandId)`. Job handlers must be idempotent. Publish jobs honor `PublicationAttempt.reconciliationStatus`.

---

## 13. Analytics (Screen 10)

| Method | Path | Capability |
|--------|------|------------|
| POST | `.../analytics/import` | `settings.manage` or dedicated `analytics.import` (ADMIN+) |
| GET | `.../analytics/posts/:publishedPostId` | `content.read` |
| GET/POST | `.../learning-notes` | `content.edit` |

```typescript
const AnalyticsImport = z.object({
  publishedPostId: z.string().uuid(),
  periodStart: z.string().datetime(),
  periodEnd: z.string().datetime(),
  source: z.enum(["META", "LINKEDIN", "GA4", "GSC", "MANUAL"]),
  importIdempotencyKey: z.string().min(8).max(128),
  metrics: z.record(z.object({
    status: z.enum(["available", "unavailable", "delayed"]),
    value: z.number().optional(),
    unit: z.string().optional(),
    nativeName: z.string().optional(),
    normalizedName: z.string().optional(),
    observedAt: z.string().datetime().optional(),
  })),
});
// Unique (workspaceId, importIdempotencyKey) — AT-016
```

---

## 14. Integrations & settings (Screen 11)

| Method | Path | Permission |
|--------|------|------------|
| GET | `.../integrations` | ADMIN+ |
| POST | `.../integrations/:platform/connect` | ADMIN+ | returns OAuth URL |
| DELETE | `.../integrations/:connectionId` | ADMIN+ |
| GET | `.../audit-events` | ADMIN+ |
| GET/PATCH | `.../settings/ai` | ADMIN+ |

OAuth callbacks (no workspace in path):

| Method | Path |
|--------|------|
| GET | `/api/v1/oauth/meta/callback` |
| GET | `/api/v1/oauth/linkedin/callback` |
| ... | per platform |

**OAuth `state`:** HMAC-signed payload `{ workspaceId, userId, platform, nonce, exp }` verified server-side; reject expired or tampered state (see INTEGRATIONS § OAuth).

---

## 15. Webhooks (later)

Not MVP. Platforms may use polling + scheduled import instead.

---

## 16. Rate limiting (planned)

- Per-workspace AI generation: configurable daily cap in settings
- Per-connection API: respect platform limits in connector

Implementation: **database-backed atomic counters** per workspace/day for MVP (safe with multiple serverless instances). Redis optional later.

## 17. Phase 0 additions (2026-11-20)

The tables above are the original design; the built routes live under `/api/v1/workspaces/:workspaceId/brands/:brandId/`.

| Method | Path | Permission | Notes |
|--------|------|------------|-------|
| GET | `content` | `brand.read` | Open posts plus anything updated in the last 30 days, 200 rows. `?id=` returns one post of any age (404 if cancelled). Each item carries `owner: { id, name }` or null; `name` follows the name rule below. A story's `latest.body.frames[].rights` and its "Asset rights" check note are hidden from callers without `project.members.manage`. |
| GET | `content/owners` | `content.create` | `{ owners: [{ id, name }] }`, people on the brand, no emails, client reviewers left out (`setOwner` to one is 400). Nameless people read "A team member", "A team member (2)", ... unless the caller has `project.members.manage`. |
| POST | `content` | `content.create` | Optional `requestId` (uuid): a retry returns the first post before any rate limit is used. A post body may carry `pinLink` (max 2000). |
| POST | `content/:id` | by action | New actions `setOwner` (`{ userId }` or null, `content.create`) and `postedByHand` (`{ url? }`, `publish.execute`). A client reviewer's approval never auto-publishes; staff approvals behave as before. In the GET each decision carries `byClient`; `by` follows the name rule below; `accounts` is empty without `publish.execute`. `decision` takes a required `byClient` from the route. A client reviewer may send back (`CHANGES_REQUESTED`) or reopen only an approval they made themselves (`byClient` and their own user), else 409 "This post was approved by the team. Ask them to reopen it." (checked before and again inside the transaction); client send-backs are capped at 20 per brand per day (429), on top of 30 per person per hour. Posting by hand sets `scheduledFor` to now. |
| GET | `content/export` | `content.download` | CSV of posts scheduled in `?from..?to` (default 90 days each way, max 366 days, 5,000 rows, cancelled left out). Columns: Date, Channel, Status, Title, Owner, Campaign, Caption, Post link. 20 per hour per user; audited. |
| GET | `audit-reports/export` | `analytics.read` | CSV of the latest findings, `?kind=SEO` or `GEO`. 20 per hour per user. |
| GET | `members` | `brand.read` | Full list only with `project.members.manage`; others get names and role names (no emails, invitations or role permissions). |
| GET | `connections` | any of `CONNECTIONS_READ` | `inbox.read`, `publish.execute`, `integrations.manage` (`shared/permissions.ts`). |
| GET | `/workspaces/:workspaceId/credits?history=1` | `members.read` | The ledger lines need `members.read`; without it the call is refused. |
| GET | `agents` | `agents.read` | `{ agents: [{ key, name, description, enabled, lastRun }] }`; `lastRun` is the agent's newest run `{ id, status, startedAt, finishedAt, error }` (`error` only when FAILED, up to 300 chars) or null. One query, not every run. |
| GET | `agent-events` | `agents.read` | `?after=<id>&limit=` as before. New `?runId=<id>` (`[A-Za-z0-9_-]{1,40}`, else 400) returns that run's events oldest first, up to 200; `after` and `limit` are ignored. Events carry `runId`. `agentKey=<key>` is read only together with `runId`: it must be a known agent key (else 400) and narrows that run's events to that agent's; without `runId` it is ignored. |

New permission keys: `inbox.read` (customer inbox and Google reviews; Owner, Admin, Project admin, Manager, Approver and
custom roles with `publish.execute`) and `content.download` (CSV exports). New system project role `client-reviewer`:
`brand.read`, `analytics.read`, `content.approve`, `content.download`; its approval counts but never publishes.

Name rule (`server/content/person-name.ts`): the person's trimmed name; else the email's local part only for callers with
`project.members.manage`; else "A team member". The whole email is never returned. It applies to post owners, the CSV
Owner column, `content/owners`, decision and attempt `by`, `members` for non-managers and story rights.

## Google Ads (behind `GOOGLE_ADS_ENABLED`; 404 when off; `integrations.manage`)

- `GET /api/v1/workspaces/:w/brands/:b/google-ads/accounts?connectionId=…[&refresh=1]` → `GoogleAdAccountsDto`
  `{ accounts: { id, name, currency, timeZone, viaManager, testAccount }[] }`. 3 a minute per brand and person.
  409 reconnect / too many accounts (over 50), 503 not set up, 502 other Google errors.
- `PUT /api/v1/workspaces/:w/brands/:b/data-sources/google-ads` body `ChooseGoogleAdAccountBody`
  `{ connectionId, customerId }` (10 digits, from the list) → the source; queues a 180-day backfill.
- Ads DTO fields added: `AdsSummaryDto.byPlatform` (`{ platform, totals, previous }[]`), `AdsCampaignDto.platform`,
  the export's last column `Platform` ("Meta Ads" / "Google Ads"; Google ids hyphenated), pacing per platform
  (`google_later` removed), the digest ads section's `google` block and `hasMeta: false`.

## Post Preview (2026-12-08; the page is behind WEB_FEATURES=posteditor, the routes are not)

Under `/api/v1/workspaces/:w/brands/:b/`. Read only: nothing is saved, nothing is sent to a platform.

| Method | Path | Permission | Notes |
|--------|------|------------|-------|
| GET | `content/:id/preview` | `brand.read` | One saved version. `?v=` a positive integer (`^[1-9]\d{0,5}$`, else 400); left out, the latest. An unknown version is 404 `preview.noVersion`; another brand's post 404. |
| POST | `content/:id/preview` | `content.create` | The editor's unsaved draft, body `{ body: <the edit schema's post fields, keys only> }`. Merged over the latest saved body as saving would merge it, then rendered. |

Response (GET):

- `item`: `{ id, title, channel, status, studio, scheduledFor, connectionId, plannedBoardName }`; `connectionId` and `plannedBoardName` are null unless the caller has `publish.execute` or `content.approve`.
- `brandName`; `accounts`: `{ id, displayName, provider }[]`, the active accounts of the post's own platform, empty without `publish.execute` or `content.approve`.
- `versions`: `{ version, state }[]`, newest first, up to 50. `state`: `approvedCurrent` (the approval that publishes; latest version only), `approvedEarlier` (an older version whose last decision was an approval), `none`.
- `attempts`: `{ status, at, version }[]`, the scheduled, going-out or published attempts (up to 10) and the version each carries.
- `version`: `{ version, state, latest, quality, readiness, timeZone, text, fields, pictures, video, frames, story }` or null when the post has no draft. `readiness` (the drawer's own) only for the latest version, else null; `timeZone` is the brand's.
  - `text`: the posted text (`postText`). `fields`: `PlatformFields` (`shared/publish-content.ts`), what the platform receives, cut where the publisher cuts it (Pinterest).
  - `pictures`: `{ key, url }[]`, `url` signed for an hour, null for a key that isn't this brand's. `video`: `{ url }` or null. `frames` (a story): `{ n, url, kind, headline }[]` from that version's rendered frames. `story`: `{ cta, link }` or null.
  - Never the raw body: no hook, slide or script notes.

Response (POST): the same `item`, `brandName`, `accounts`; `versions: []`; `unsaved: { readiness, timeZone, text, fields, pictures, video, frames, story }`, readiness judged as if saved and waiting for approval.

The post view (`GET content/:id`) attempts now carry `contentVersionId` and `version` (that version's number, or null).

## Ads days (branch `ads-days-view`, 2026-12-08; `ads.read`)

Every ads read (summary, campaigns, export, days, digest) counts connected accounts only: `liveAds(scope)` (a source
not switched off, per platform, clipped at its `syncedThrough`). A platform in its first sync gives nothing.

- `GET /api/v1/workspaces/:w/brands/:b/ads/days?from&to[&platform&accountId&campaignId]` → `AdsDaysDto`
  `{ currencies: AdsDaysCurrency[], synced: Partial<Record<AdBudgetPlatform, { from, through } | null>> }`.
  Range at most 366 days (`ADS_MAX_DAYS`). The campaign filter needs all three ids (`platform` in
  `AD_BUDGET_PLATFORMS`, ids matching `AD_ID`), else 400 (validation problem). `Cache-Control: private, no-store`.
  - `AdsDaysCurrency` `{ currency, totals: AdsFigures, days: AdsGridDay[], weeks?: AdsGridWeek[] }`, the most spent
    currency first; Meta and Google added within a currency. `weeks` (Monday weeks, `days` = days in range) only
    when the range is over `ADS_WEEKS_AFTER` (92) days.
  - `AdsGridDay` `{ day, state: "full" | "partial" | "unsynced", missing: AdBudgetPlatform[], figures: AdsFigures | null }`:
    every day of the range; `partial` names the platforms not synced that day, `unsynced` has `figures: null`.
  - `AdsFigures`: the summary's figures plus `impressions`, `clicks`, `ctr` (a ratio, 4 places), `cpc`, `cpm`
    (strings, 2 places; null on a zero divisor).
  - `synced[platform]`: the days that platform has, `null` while its first sync runs.
- `GET …/ads/export?view=campaigns|days&format=csv|xlsx&from&to`: `view=days` gives one row per synced day and
  currency, in the Days table's order: Day, Currency, Spend, ROAS, CTR, CPC, CPM, Purchases, Purchase value, Cost per
  purchase, Impressions, Clicks, Note ("Partial: Google Ads not synced"). Always daily, also when the table shows weeks. Any other `view` is a 400. In xlsx, money is `#,##0.00` with the
  code in the Currency column, days are real dates, CTR a percent; the campaign-day export gets the same formats.
- Long ranges (owner, 2026-12-08): `SEARCH_RANGE_MAX_DAYS` and `POSTS_MAX_DAYS` are 366 (sales and ads already
  were), and the Performance filter has a "12 months" preset (365 days). No comparison against days before the data:
  `SearchSummaryDto` and `UrlHistoryDto.search` gain `dataFrom` (the site's first stored SITE day, or null) and
  `previousCovered` (`dataFrom <= previousRange.from`); `AdsSummaryDto.previousCovered` (every synced platform's
  history starts by the previous range's first day; first-sync platforms don't count) and the same per
  `byPlatform` entry. When false, the tabs hide the "was" figures and say why.
- `AdsCampaignDto` gains `ctr` and `cpc`. The digest ads section gains `through?: { META?: day, GOOGLE?: day }` when
  a platform is synced short of the week's end (with a null block: its sync stopped before the week, "no data yet").
- Digest "was" (owner 2026-12-08): the ads section gains `was?: { META?: DigestAds[] | null, GOOGLE?: … }` (the week
  before per platform with figures; null when its synced history doesn't cover that week), and the seo section's
  `data` gains `previousCovered` and, when false, `dataFrom` (`previous` only when covered). Older stored digests
  have neither, and show no "was".
