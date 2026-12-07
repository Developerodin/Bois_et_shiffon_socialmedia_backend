/**
 * The labels an idea card shows instead of a score: each one is a stored fact, with a "because" a person can check.
 * Pure (no Prisma), shared with the web. Plan: docs/superpowers/plans/2026-12-04-scout-ideas.md.
 * Timely, Campaign relevance and Underused theme arrive with the data they need (Phase 2 dates, a campaign link, coverage).
 */

export type IdeaSignalKey = "product_fit" | "timely" | "evergreen" | "needs_verification" | "campaign" | "underused_theme";
export type IdeaSignal = { key: IdeaSignalKey; because: string };

/** A catalogue product an idea features: in this brand's catalogue now and not archived. */
export type IdeaProduct = { id: string; title: string; sku: string | null; imageUrl: string | null; reason: string | null };

/**
 * Words Scout writes for "any time of year" in the brand languages it posts in. One test for the chip and the filter
 * (the SQL side ORs these as case-insensitive contains). The lifecycle migration set Opportunity.timingKind EVERGREEN
 * once from these words (as of 2026-12-04); the chip and timing=evergreen still read the free text, until Scout writes
 * timingKind itself (scout-smart) and they move to it.
 */
export const EVERGREEN_WORDS = ["evergreen", "any time", "anytime", "toujours", "toute l'année", "all year"] as const;
export const isEvergreenTiming = (timing: string | null | undefined) => !!timing && EVERGREEN_WORDS.some((w) => timing.toLowerCase().includes(w));

type SignalInput = { decision: "RECOMMEND" | "HOLD" | "REJECT"; timing: string | null; products: readonly Pick<IdeaProduct, "title">[] };

/** The idea's signals, strongest first. */
export function ideaSignals(o: SignalInput): IdeaSignal[] {
  const out: IdeaSignal[] = [];
  if (o.products.length) {
    const names = o.products.slice(0, 2).map((p) => p.title).join(", ");
    out.push({ key: "product_fit", because: `Features ${o.products.length > 2 ? `${names} and ${o.products.length - 2} more` : names} from your catalogue.` });
  }
  if (isEvergreenTiming(o.timing)) out.push({ key: "evergreen", because: "Scout says this works any time of year." });
  if (o.decision === "HOLD") out.push({ key: "needs_verification", because: "Scout advised holding it: check the facts before planning." });
  return out;
}

export const IDEA_SIGNAL_LABEL: Record<IdeaSignalKey, string> = {
  product_fit: "Strong product fit",
  timely: "Timely",
  evergreen: "Evergreen",
  needs_verification: "Needs verification",
  campaign: "Campaign relevance",
  underused_theme: "Underused theme",
};
