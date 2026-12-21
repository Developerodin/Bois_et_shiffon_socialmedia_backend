import "server-only";
import { AD_PLATFORMS, purchasesShown, type DigestAds, type DigestBody, type DigestSales, type DigestSection } from "@/shared";
import { appUrl } from "@/server/auth/tokens";
import { prisma } from "@/server/db/prisma";
import { readableDigest, readerAccess } from "@/server/digest/build";
import { unsubscribeUrl } from "@/server/digest/unsubscribe";

const n = (v: number) => v.toLocaleString("en-GB");
const pct = (v: number | null) => (v === null ? "–" : `${(v * 100).toFixed(1)}%`);

/** A currency's week: net without VAT when known; a digest built before that change still shows its VAT-included net. */
function salesLine(c: DigestSales) {
  const orders = `${n(c.orders)} orders`;
  if (c.netExVat === undefined) return c.netSales === undefined ? orders : `${orders}, ${c.netSales} ${c.currency} net`;
  if (c.netExVat === null) return orders;
  const missing = c.exVatMissing ? ` (${n(c.exVatMissing)} orders left out: their VAT couldn't be read)` : "";
  return `${orders}, ${c.netExVat} ${c.currency} net excl. VAT${c.exVatFrom ? ` from ${c.exVatFrom}` : ""}${missing}`;
}

const DAY = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const adsFigures = (rows: DigestAds[]) => (rows.length ? rows.map((c) => `${c.spend} ${c.currency} spent, ${n(purchasesShown(c.purchases))} purchases`).join("; ") : "no spend");
const daysBefore = (days: number) => (days === 1 ? "day before" : `${days} days before`);
/**
 * One platform's week, currencies kept apart; `through` when it is synced only part of the week (owner N5); `was`:
 * the week before (or as many days as are synced, `days`) when its history covers it, null for a line saying why not
 * (owner 2026-12-08).
 */
const adsLines = (label: string, rows: DigestAds[] | null, through?: string, was?: DigestAds[] | null, days?: number): string[] => {
  const name = through && rows ? `${label} (through ${DAY.format(new Date(`${through}T00:00:00Z`))})` : label;
  if (!rows) return [through ? `${label}: no data for this week yet (synced through ${DAY.format(new Date(`${through}T00:00:00Z`))})` : `${label}: no data yet`];
  return [
    `${name}: ${adsFigures(rows)}${was ? ` (was ${adsFigures(was)}${days ? ` in the ${daysBefore(days)}` : ""})` : ""}`,
    ...(was === null ? [`  - no comparison: the ${days ? `${daysBefore(days)} ${days === 1 ? "is" : "are"}` : "week before is"} before the synced ad history`] : []),
  ];
};
const searchFigures = (m: { clicks: number; impressions: number; ctr: number | null }) => `${n(m.clicks)} clicks, ${n(m.impressions)} impressions, CTR ${pct(m.ctr)}`;

function sectionLines(s: DigestSection): string[] {
  switch (s.kind) {
    case "content":
      return [`Posts: ${n(s.published)} published, ${n(s.scheduled)} scheduled, ${n(s.awaitingApproval)} waiting for approval`];
    case "tasks":
      return [`Tasks: ${n(s.done)} done, ${n(s.open)} open, ${n(s.overdue)} overdue`, ...s.overdueTasks.map((t) => `  - overdue: ${t.title}`)];
    case "seo":
      return [
        s.data
          ? `Search (${s.data.range.from} to ${s.data.range.to}): ${searchFigures(s.data.totals)}${s.data.previousCovered && s.data.previous ? ` (was ${searchFigures(s.data.previous)})` : ""}`
          : "Search: no data yet",
        // "was" only on digests that know their week before is covered; else one line saying why (owner 2026-12-08).
        ...(s.data?.previousCovered === false ? [`  - no comparison: Search Console data starts ${s.data.dataFrom ?? s.data.range.from}`] : []),
        // Paths were cleaned when the digest was built (one line, no host or query text).
        ...(s.declines?.count ? [`  - losing search traffic: ${n(s.declines.count)}${s.declines.pages.length ? ` (${s.declines.pages.join(", ")})` : ""}`] : []),
      ];
    case "posts":
      return [s.published ? "Top posts:" : "Top posts: none published",...s.top.map((p) => `  - ${p.title ?? "Untitled"} (${p.channel}): ${p.reach === null ? "reach not read yet" : `${n(p.reach)} reach`}`)];
    case "sales":
      return s.data ? [`Sales: ${s.data.length ? s.data.map(salesLine).join("; ") : "no orders"}`] : ["Sales: no data yet"];
    case "ads":
      return [
        // Without a Google Ads account (and on digests built before it) the one block reads "Ads" as before.
        ...(s.google === undefined
          ? adsLines("Ads", s.data, s.through?.META, s.was?.META, s.previousDays?.META)
          : [...(s.hasMeta === false ? [] : adsLines(AD_PLATFORMS.META.label, s.data, s.through?.META, s.was?.META, s.previousDays?.META)), ...adsLines(AD_PLATFORMS.GOOGLE.label, s.google, s.through?.GOOGLE, s.was?.GOOGLE, s.previousDays?.GOOGLE)]),
        // One line each: adAlertText cleaned the text (no line breaks, control or bidi characters) when it was built.
        ...(s.alerts ?? []).map((a) => `  - alert: ${a.text}`),
        ...(s.moreAlerts ? [`  - ${n(s.moreAlerts)} more alerts in the app`] : []),
      ];
  }
}

/** The digest as plain text: one block per brand, then the page and the unsubscribe link. */
export function digestText(body: DigestBody, unsubscribe: string) {
  const blocks = body.brands.map((b) => [`${b.brandName} (${b.week.from} to ${b.week.to})`, ...b.sections.flatMap(sectionLines)].join("\n"));
  return [...blocks, `Open it in the app: ${appUrl("/digest")}`, `Stop these emails: ${unsubscribe}`].join("\n\n");
}

/**
 * The email for outbox ref "digest:<id>", built at send time: null (skip) when the digest is gone, the reader opted out,
 * is no longer a member, or nothing they may still see is left. Sections are re-filtered by their CURRENT permissions
 * and the address is read now, so a changed email or a removed key is honoured even for a queued send.
 */
export async function digestEmailFor(digestId: string) {
  const d = await prisma.digest.findUnique({
    where: { id: digestId },
    include: { user: { select: { email: true, digestEmail: true, status: true, deletedAt: true } } },
  });
  if (!d || !d.user.digestEmail || d.user.status !== "ACTIVE" || d.user.deletedAt) return null;
  const access = await readerAccess(d.userId, d.workspaceId);
  if (!access) return null;
  const body = await readableDigest(d.body as DigestBody, d.userId, d.workspaceId, access);
  if (!body.brands.length) return null;
  const url = unsubscribeUrl(d.userId, d.workspaceId);
  return {
    to: d.user.email,
    // Each brand's own week (zones can put brands a week apart).
    subject: `Your weekly digest: ${[...new Set(body.brands.map((b) => `${b.week.from} to ${b.week.to}`))].join(", ")}`,
    text: digestText(body, url),
    headers: { "List-Unsubscribe": `<${url}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
  };
}
