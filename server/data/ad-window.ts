import type { AccountProblemId } from "@/shared";
import type { FaultId } from "@/server/services/our-faults";
import type { SyncStop } from "./sync-stop";

/**
 * What an ad platform's client returns for one window of account days (Meta: server/data/meta-ads.ts, Google:
 * server/data/google-ads.ts), and what server/data/ad-sync.ts writes into AdDay. Days are the ad account's own,
 * "YYYY-MM-DD"; `days` lists every day read in full (a day with no spend has no campaigns).
 */
export type StopReason = Exclude<SyncStop, "missing_scope">;

export type CampaignDay = {
  campaignId: string;
  name: string;
  /** Decimal strings, 2 places at most */
  spend: string;
  impressions: number;
  clicks: number;
  /** A decimal string: whole for Meta, fractional for Google (AdDay.purchases is Decimal(12,2)). */
  purchases: string;
  purchaseValue: string;
  /** Meta only: add-to-cart and add-payment-info actions (meta-ads.ts stepCount). Google: absent (AdDay null). */
  addsToCart?: number;
  paymentInfo?: number;
};
/** One Meta ad set's numbers for one day, in the same units as CampaignDay. */
export type AdSetDay = Omit<CampaignDay, "addsToCart" | "paymentInfo"> & { adSetId: string };
/**
 * `adSets`: Meta only, the day's ad sets, read in the same chunk as the campaigns (a chunk is kept only when both
 * levels were read in full). Google: absent. The writer replaces a Meta day's ad sets whole, even with none.
 */
export type AdDayResult = { day: string; campaigns: CampaignDay[]; adSets?: AdSetDay[] };
/** `busy`: the platform reported high usage on the last page read (Meta, USAGE_STOP_PCT); follow-up reads wait.
 * `refusedToken`: Meta, with "reconnect": the token it refused (markReconnect compares it; never logged or stored).
 * `refusal`: Meta, with "reconnect": why it refused the login, for the connection (markReconnect), not the sync's result.
 * `problem`: the known cause behind `stoppedReason` (shared/account-problems.ts); absent when the code says nothing we know.
 * `refusedDates`: Meta, with "failed": it refused the days asked for, not the read (older than it keeps).
 * `fault`: it stopped on a fault of ours (our-faults.ts), not the account's, whatever `stoppedReason` says. */
export type AdWindow = { days: AdDayResult[]; currency: string | null; timeZone: string | null; stoppedReason?: StopReason; problem?: AccountProblemId; disabled?: true; busy?: true; refusedDates?: true; fault?: FaultId; refusedToken?: string; refusal?: AccountProblemId };

/**
 * One campaign as a platform's campaign read returns it (fetchMetaCampaigns, fetchGoogleCampaigns), written into
 * AdCampaign by server/data/ad-campaigns.ts. `budget` is a decimal string in the account currency's major units, null
 * when the campaign has none of its own (Meta: set per ad set). `objective`: Meta's objective, Google's channel type
 * (SEARCH, SHOPPING …), so read it with the platform. `deliveryStatus`: Google's primary status; null for Meta.
 */
export type CampaignRead = {
  campaignId: string;
  name: string;
  status: "ACTIVE" | "PAUSED" | "REMOVED";
  platformStatus: string;
  deliveryStatus: string | null;
  objective: string | null;
  budget: string | null;
  budgetPeriod: "DAILY" | "LIFETIME" | null;
  budgetShared: boolean;
  startAt: Date | null;
  endAt: Date | null;
};
/** `campaigns` is null unless every page was read: a partial read writes nothing. */
export type CampaignsRead = { campaigns: CampaignRead[] | null; stoppedReason?: StopReason };
