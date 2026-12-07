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
};
export type AdDayResult = { day: string; campaigns: CampaignDay[] };
export type AdWindow = { days: AdDayResult[]; currency: string | null; timeZone: string | null; stoppedReason?: StopReason; disabled?: true };
