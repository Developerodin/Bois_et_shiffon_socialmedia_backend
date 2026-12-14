import { Prisma } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { addDays, dayOf } from "@/server/data/sources";
import { REPORT_CURRENCY, type CurrencyRateDto } from "@/shared";

/**
 * The admin-set euro rates /ads converts with (owner 2026-12-14; the ECB daily rates in fx.ts stay for budgets, the
 * shop ratio and the alerts). CurrencyRate: 1 EUR = perEur units from effectiveFrom on. A day takes the row with the
 * latest effectiveFrom on or before it, so a new rate applies from its date and earlier days keep theirs.
 * ponytail: the whole history of the asked currencies is read per request; a few rows per currency a year.
 */

/** One currency's rate history, oldest first. */
type Point = { from: string; perEur: Prisma.Decimal };

/** The rates of `currencies` as of each day: `rate(currency, day)` gives perEur and the effective day used, or null. */
export async function adminRates(currencies: Iterable<string>) {
  const wanted = [...new Set(currencies)].filter((c) => c !== REPORT_CURRENCY);
  const rows = wanted.length
    ? await prisma.currencyRate.findMany({ where: { currency: { in: wanted } }, orderBy: [{ currency: "asc" }, { effectiveFrom: "asc" }], select: { currency: true, perEur: true, effectiveFrom: true } })
    : [];
  const by = new Map<string, Point[]>();
  for (const r of rows) by.set(r.currency, [...(by.get(r.currency) ?? []), { from: dayOf(r.effectiveFrom), perEur: r.perEur }]);
  return {
    rate(currency: string, day: string): { perEur: Prisma.Decimal; from: string | null } | null {
      if (currency === REPORT_CURRENCY) return { perEur: new Prisma.Decimal(1), from: null };
      let found: Point | null = null;
      for (const p of by.get(currency) ?? []) if (p.from <= day) found = p;
      return found;
    },
  };
}

/** 3 capital letters, never EUR (it is the report currency, always 1). */
export const RATE_CURRENCY = /^[A-Z]{3}$/;
/** Sane bounds for 1 EUR in another currency (the IDR is ~17,000; the KWD ~0.33), within Decimal(18, 6). */
export const MIN_PER_EUR = 0.0001;
export const MAX_PER_EUR = 1_000_000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Checks an admin's new rate; the error text, shown as is on Admin → Currency rates, when it isn't one. `today`: "YYYY-MM-DD". */
export function rateProblem(body: { currency?: unknown; perEur?: unknown; effectiveFrom?: unknown }, today: string): string | null {
  const { currency, perEur, effectiveFrom } = body;
  if (typeof currency !== "string" || !RATE_CURRENCY.test(currency) || currency === REPORT_CURRENCY) return "The currency must be a three-letter code such as INR, not EUR.";
  if (typeof perEur !== "string" || !/^\d{1,7}(\.\d{1,6})?$/.test(perEur) || !(Number(perEur) >= MIN_PER_EUR && Number(perEur) <= MAX_PER_EUR)) {
    return `The rate must be a number from ${MIN_PER_EUR} to ${MAX_PER_EUR.toLocaleString("en")}, with at most 6 decimals.`;
  }
  if (typeof effectiveFrom !== "string" || !DAY.test(effectiveFrom) || Number.isNaN(Date.parse(`${effectiveFrom}T00:00:00Z`)) || dayOf(new Date(`${effectiveFrom}T00:00:00Z`)) !== effectiveFrom) {
    return "The day must be a date such as 2026-12-14.";
  }
  if (effectiveFrom < "2000-01-01" || effectiveFrom > addDays(today, 366)) return "The day must be from 2000-01-01 to a year from today.";
  return null;
}

/**
 * Admin → Rates: every currency with a rate or used by an ad account (INR always offered), each with its history,
 * newest first. `inUse`: the ad accounts' currencies (DataSource.settings.currency), so a missing rate shows.
 */
export async function listCurrencyRates(): Promise<CurrencyRateDto[]> {
  const [rates, sources] = await Promise.all([
    prisma.currencyRate.findMany({ orderBy: [{ currency: "asc" }, { effectiveFrom: "desc" }] }),
    prisma.dataSource.findMany({ where: { kind: { in: ["META_ADS", "GOOGLE_ADS"] } }, select: { settings: true } }),
  ]);
  const inUse = new Set(sources.flatMap((s) => {
    const c = (s.settings as { currency?: unknown } | null)?.currency;
    return typeof c === "string" && RATE_CURRENCY.test(c) && c !== REPORT_CURRENCY ? [c] : [];
  }));
  const ids = [...new Set(rates.flatMap((r) => (r.setBy ? [r.setBy] : [])))];
  const emails = new Map((ids.length ? await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, email: true } }) : []).map((u) => [u.id, u.email]));
  const currencies = [...new Set(["INR", ...inUse, ...rates.map((r) => r.currency)])].sort();
  return currencies.map((currency) => ({
    currency,
    inUse: inUse.has(currency),
    history: rates.filter((r) => r.currency === currency).map((r) => ({ perEur: r.perEur.toString(), effectiveFrom: dayOf(r.effectiveFrom), setBy: r.setBy ? (emails.get(r.setBy) ?? null) : null, createdAt: r.createdAt.toISOString() })),
  }));
}

/**
 * Saves an admin's rate (checked by rateProblem). The same currency and day again corrects that row; the audit event
 * keeps what it was (`previous`). Platform-wide, so the event has no workspace. Saves of one currency take turns
 * (a transaction-scoped advisory lock on its code).
 */
export async function setCurrencyRate(adminId: string, input: { currency: string; perEur: string; effectiveFrom: string }) {
  const effectiveFrom = new Date(`${input.effectiveFrom}T00:00:00Z`);
  return prisma.$transaction(async (tx) => {
    // One save per currency at a time, so two admins' saves can't both read the same `previous` (or race the upsert).
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${input.currency}))`;
    const before = await tx.currencyRate.findUnique({ where: { currency_effectiveFrom: { currency: input.currency, effectiveFrom } } });
    const row = await tx.currencyRate.upsert({
      where: { currency_effectiveFrom: { currency: input.currency, effectiveFrom } },
      create: { currency: input.currency, perEur: input.perEur, effectiveFrom, setBy: adminId },
      update: { perEur: input.perEur, setBy: adminId },
    });
    await tx.auditEvent.create({
      data: {
        actorUserId: adminId, action: "platform.currency_rate_set", entityType: "CurrencyRate", entityId: row.id,
        metadata: { currency: input.currency, perEur: row.perEur.toString(), effectiveFrom: input.effectiveFrom, previous: before ? before.perEur.toString() : null },
      },
    });
    return row;
  });
}
