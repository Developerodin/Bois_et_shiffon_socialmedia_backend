import type { AdsCampaignRef } from "@/server/data/ads-read";
import { adSettingsOf } from "@/server/data/ad-sync";
import { openGroup, type TargetingByCampaign } from "@/server/data/ads-targeting";
import { fetchGoogleTargeting, GoogleAdsStop, GoogleTargetingRefused, type GeoName } from "@/server/data/google-ads";
import { fetchMetaTargeting, MetaReadError } from "@/server/data/meta-ads";
import { prisma } from "@/server/db/prisma";
import { cachedRead, readKey } from "@/server/db/read-cache";
import { getTransient, getTransients, putTransient, putTransients } from "@/server/db/transient";
import { AdsPickerError, adsPickerLimit, brandReadLimit, googleReadError, metaReadError, refusedLogin } from "@/server/integrations/ads-picker";
import { chargeGoogleAds } from "@/server/integrations/google-ads-budget";
import { googleAdsEnabled } from "@/server/integrations/google-ads-api";
import { googleAccess } from "@/server/integrations/google-ads";
import { accessToken, ReconnectNeeded } from "@/server/services/connections";
import { AD_PLATFORMS, type AdsTargetingDto } from "@/shared";

const TTL_MS = 15 * 60_000;
const TOO_LARGE_MS = 6 * 60 * 60_000;
const GEO_TTL_MS = 7 * 24 * 60 * 60_000;
/** One deadline for the whole platform read, under the browser's 30 s (lib/net.ts on the web). */
const DEADLINE_MS = 25_000;
const MAX_BYTES = 1_000_000;
const READS_PER_MIN = 10;

/** The cached account read: every campaign's groups (reduced and capped), or the account was too large to read. */
type AccountRead = { readAt: string; byCampaign: TargetingByCampaign } | { readAt: string; tooLarge: true };

/**
 * The campaign panel's ownership prelude (targeting, products): the AdCampaign row of the scope's workspace and brand,
 * or a 404 before anything else (also for Google while GOOGLE_ADS_ENABLED is off: the Google tab is hidden then); then
 * "removed" for a removed campaign, and "not_connected" when the brand has no source on for the row's account. After
 * this only stored values (the row's account, the source's connection and settings) are used.
 */
export async function ownedAdCampaign(scope: { workspaceId: string; brandId: string }, ref: AdsCampaignRef) {
  const row = await prisma.adCampaign.findFirst({
    where: { workspaceId: scope.workspaceId, brandId: scope.brandId, platform: ref.platform, accountId: ref.accountId, campaignId: ref.campaignId },
    select: { status: true, objective: true, accountId: true, campaignId: true },
  });
  if (!row) throw new AdsPickerError("Not found", 404);
  if (ref.platform === "GOOGLE" && !googleAdsEnabled()) throw new AdsPickerError("Not found", 404);
  if (row.status === "REMOVED") return { reason: "removed" as const };
  const source = await prisma.dataSource.findFirst({
    where: { workspaceId: scope.workspaceId, brandId: scope.brandId, kind: AD_PLATFORMS[ref.platform].kind, externalId: row.accountId, status: { not: "OFF" } },
    select: { externalId: true, connectionId: true, settings: true, lastResult: true },
  });
  if (!source) return { reason: "not_connected" as const };
  return { row, source };
}

/**
 * Who one campaign is shown to (GET ads/targeting), read live from Meta or Google; never stored in a table.
 * - Ownership first: the AdCampaign row of the scope's workspace and brand, or a 404 before anything else. After that
 *   only stored values (the row's account, the source's connection and manager) reach a platform call or a cache key.
 * - One read per (brand, platform, account), cached 15 minutes, returning only the asked campaign's part. Concurrent
 *   opens in this process share one read, so a Retry after the browser gave up at 30 s joins the read still running.
 *   Two API instances may each read once (and Google charges twice): one container today.
 * - Limits inside the loader, so a cache hit costs nothing: 10 a minute per person, the brand's hourly live-read
 *   limit, and for Google the shared daily count ("targeting", charged per round as it runs).
 * - The token is read before anything is charged: a login that needs reconnecting costs nothing.
 * - Too large needs evidence of size: Meta asking to reduce, out of time after a full Meta page or after Google's
 *   round 1 returned rows, or over 1 MB. Then a marker for 6 hours, so the account isn't walked and charged again on
 *   every open. Never a partial answer. Out of time with nothing read is a 502; that and other failures aren't cached.
 * - A campaign removed since the last campaign read shows as "Everywhere" (Google) or "no ad sets" (Meta) until its
 *   row says REMOVED, at most a few hours: accepted.
 */
export async function adsTargeting(scope: { workspaceId: string; brandId: string; userId: string }, ref: AdsCampaignRef): Promise<AdsTargetingDto> {
  const owned = await ownedAdCampaign(scope, ref);
  if ("reason" in owned) return { targeting: null, reason: owned.reason };
  const { row, source } = owned;
  const platform = ref.platform;
  const conn = source.connectionId
    ? await prisma.integrationConnection.findFirst({ where: { id: source.connectionId, workspaceId: scope.workspaceId, brandId: scope.brandId, provider: AD_PLATFORMS[platform].kind, status: { not: "REVOKED" } } })
    : null;
  if (!conn) throw new ReconnectNeeded(`${AD_PLATFORMS[platform].label} isn't connected`);

  if (await getTransient(readKey.adsTargetingTooLarge(scope.brandId, platform, source.externalId)).catch(() => null)) return { targeting: null, reason: "too_large" };
  // Uses the unique index's prefix; a paused PMax campaign counts, as its signals still exist.
  const pmax = platform === "GOOGLE"
    ? (await prisma.adCampaign.count({ where: { brandId: scope.brandId, platform: "GOOGLE", accountId: source.externalId, objective: "PERFORMANCE_MAX", status: { not: "REMOVED" } } })) > 0
    : false;

  const label = platform === "META" ? "Meta" : "Google";
  const read = await cachedRead<AccountRead>(readKey.adsTargeting(scope.brandId, platform, source.externalId), TTL_MS, async () => {
    await adsPickerLimit(`ads-targeting:${scope.brandId}:${scope.userId}`, READS_PER_MIN, label);
    await brandReadLimit(`ads-targeting:${scope.brandId}`, label, `${label} has been asked too often for targeting. Try again in an hour.`);
    const deadline = Date.now() + DEADLINE_MS;
    const readAt = new Date().toISOString();
    let byCampaign: TargetingByCampaign | null = null;
    if (platform === "META") {
      const token = await accessToken(conn);
      try {
        byCampaign = await fetchMetaTargeting(token, source.externalId, deadline);
      } catch (e) {
        if (!(e instanceof MetaReadError)) throw e;
        // "capped" carries evidence of size (Meta asked to reduce, or the time ran out after a full page); out of time
        // before any page comes back as "failed" (fetchMetaTargeting), a 502 that isn't cached.
        if (e.reason !== "capped") metaReadError(e, source.lastResult);
      }
    } else {
      const access = googleAccess({ id: conn.id, workspaceId: scope.workspaceId, brandId: scope.brandId });
      await access.current(); // a login that needs reconnecting throws here, before anything is charged
      let refused = "";
      try {
        byCampaign = await fetchGoogleTargeting(access, { customerId: source.externalId, loginCustomerId: adSettingsOf(source).loginCustomerId ?? null }, {
          pmax,
          names: async (ids) => {
            const held = await getTransients<GeoName>(ids.map(readKey.googleGeo));
            return new Map(ids.flatMap((id) => (held.has(readKey.googleGeo(id)) ? [[id, held.get(readKey.googleGeo(id))!] as const] : [])));
          },
          remember: async (names) => {
            await putTransients([...names].map(([id, value]) => ({ key: readKey.googleGeo(id), value })), GEO_TTL_MS).catch((e: unknown) => console.error("[ads-targeting] geo names put", (e as Error)?.name ?? null));
          },
          charge: async (calls) => {
            const charged = await chargeGoogleAds("targeting", calls, { workspaceId: scope.workspaceId, brandId: scope.brandId });
            if (!charged.ok) refused = charged.message;
            return charged.ok;
          },
        }, AbortSignal.timeout(Math.max(1, deadline - Date.now())));
      } catch (e) {
        if (e instanceof GoogleTargetingRefused) throw new AdsPickerError(refused, 429, "google-ads-allowance");
        if (!(e instanceof GoogleAdsStop)) throw e;
        // Too large needs evidence of size: the time ran out after round 1 returned its rows. Out of time before that
        // is a slow Google: 502 "didn't answer", not cached, so the next open tries again. (A short marker would still
        // show "too large" wording for what is a hiccup, so no marker at all.)
        if (e.code !== "deadline_after_rows") googleReadError(e, source.lastResult);
      }
    }
    if (byCampaign && Buffer.byteLength(JSON.stringify(byCampaign)) <= MAX_BYTES) return { readAt, byCampaign };
    await putTransient(readKey.adsTargetingTooLarge(scope.brandId, platform, source.externalId), true, TOO_LARGE_MS).catch((e: unknown) => console.error("[ads-targeting] too-large put", (e as Error)?.name ?? null));
    return { readAt, tooLarge: true };
  }).catch(refusedLogin(conn));
  if ("tooLarge" in read) return { targeting: null, reason: "too_large" };

  const setByGoogle = platform === "GOOGLE" && row.objective === "PERFORMANCE_MAX";
  const entry = read.byCampaign[row.campaignId];
  if (!entry) {
    if (platform === "META") return { targeting: null, reason: "no_ad_sets" };
    // No criteria at all: Google shows the campaign everywhere, to all ages and genders.
    return { targeting: { readAt: read.readAt, groups: [openGroup()], more: 0, setByGoogle } };
  }
  return { targeting: { readAt: read.readAt, groups: entry.groups, more: entry.more, setByGoogle } };
}
