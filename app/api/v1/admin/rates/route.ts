import { adminOnly } from "@/server/api/admin-route";
import { problemResponse } from "@/server/api/http-error";
import { listCurrencyRates, rateProblem, setCurrencyRate } from "@/server/data/currency-rates";
import { dayOf } from "@/server/data/sources";
import type { AdminCurrencyRates } from "@/shared";

/**
 * Platform admin → Currency rates: the euro rates /ads converts with (owner 2026-12-14). GET lists every currency with
 * a rate or used by an ad account (INR always), with its history. POST sets 1 EUR = perEur of a currency from
 * effectiveFrom on (the same day again corrects it); audited. Anyone else gets the admin routes' 404.
 */
export async function GET(request: Request) {
  const admin = await adminOnly(request);
  if (admin instanceof Response) return admin;
  return Response.json({ currencies: await listCurrencyRates() } satisfies AdminCurrencyRates, { headers: { "Cache-Control": "private, no-store" } });
}

export async function POST(request: Request) {
  const admin = await adminOnly(request);
  if (admin instanceof Response) return admin;
  const body = (await request.json().catch(() => null)) as { currency?: unknown; perEur?: unknown; effectiveFrom?: unknown } | null;
  const problem = body && typeof body === "object" ? rateProblem(body, dayOf(new Date())) : "body must be JSON";
  if (problem) return problemResponse({ type: "https://api.brandpilot/errors/validation", title: "Bad Request", status: 400, detail: problem });
  const b = body as { currency: string; perEur: string; effectiveFrom: string };
  await setCurrencyRate(admin, { currency: b.currency, perEur: b.perEur, effectiveFrom: b.effectiveFrom });
  return Response.json({ currencies: await listCurrencyRates() } satisfies AdminCurrencyRates);
}
