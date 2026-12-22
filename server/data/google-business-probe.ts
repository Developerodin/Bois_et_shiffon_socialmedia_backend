import type { IntegrationConnection, PrismaClient } from "@prisma/client";
import { decryptCredentials } from "@/server/crypto/credentials";
import { PROVIDERS, providerConfig, type ConnectedAccount } from "@/server/integrations/providers";
import { ReconnectNeeded } from "@/server/services/reconnect-needed";
import { BusinessStop, fetchDailyMetrics, fetchReviewPage } from "./google-business";
import type { GoogleAccess } from "./google-call";
import { addDays } from "./sources";

/**
 * The one-off probe of the real Business Profile APIs (scripts/probe-google-business.ts), run only with the owner's OK
 * once Basic API Access is approved. It answers what the docs don't: how far back the numbers go, how late they
 * settle, the page tokens, the star values. Read-only on our side:
 * - the database is read in one transaction that must report `transaction_read_only = on` before its one SELECT;
 * - the token is renewed in memory only (never stored, never `markReconnect`);
 * - it prints statuses, field names, counts, dates and latencies: never a token, a name or a text.
 */

/** The brand's oldest ACTIVE Business Profile connection, read inside a transaction that is read-only, or nothing. */
export async function readProbeConnection(db: Pick<PrismaClient, "$transaction">, brandId: string): Promise<IntegrationConnection | null> {
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    const [row] = await tx.$queryRaw<{ transaction_read_only: string }[]>`SHOW transaction_read_only`;
    if (row?.transaction_read_only !== "on") throw new Error("probe: the transaction isn't read-only; nothing was read");
    return tx.integrationConnection.findFirst({ where: { brandId, provider: "GOOGLE_BUSINESS", status: "ACTIVE" }, orderBy: { createdAt: "asc" } });
  });
}

/** Access from the stored envelope, renewed in memory only. */
export function memoryAccess(conn: Pick<IntegrationConnection, "encryptedCredentials">, refresh = PROVIDERS.GOOGLE_BUSINESS.refresh): GoogleAccess {
  if (!conn.encryptedCredentials) throw new ReconnectNeeded("probe: no stored access");
  let creds = decryptCredentials<ConnectedAccount["credentials"]>(conn.encryptedCredentials);
  return {
    current: async () => creds.accessToken,
    renew: async () => {
      const cfg = providerConfig("GOOGLE_BUSINESS");
      if (!cfg || !refresh) throw new ReconnectNeeded("probe: can't renew");
      try {
        creds = (await refresh({ credentials: creds, ...cfg })).credentials;
      } catch {
        throw new ReconnectNeeded("probe: renew refused");
      }
      return creds.accessToken;
    },
  };
}

type Print = (line: string) => void;

async function timed<T>(print: Print, what: string, f: () => Promise<T>): Promise<T | null> {
  const t = Date.now();
  try {
    const r = await f();
    print(`${what}: ok in ${Date.now() - t} ms`);
    return r;
  } catch (e) {
    print(`${what}: ${e instanceof BusinessStop ? `${e.reason} ${e.code ?? ""}` : e instanceof ReconnectNeeded ? "reconnect" : "error"} in ${Date.now() - t} ms`);
    return null;
  }
}

/** About 12 calls: three reviews pages, then numbers for the last 30 days, a year back, 18 months back and one long range. */
export async function runProbe(access: GoogleAccess, externalId: string, today: string, print: Print = console.log) {
  let token: string | null = null;
  for (let p = 1; p <= 3; p++) {
    const page = await timed(print, `reviews page ${p}`, () => fetchReviewPage(access, externalId, token));
    if (!page) break;
    const stars = [...new Set(page.reviews.map((r) => r.rating))].join(",");
    const times = page.reviews.map((r) => r.updateTime.toISOString().slice(0, 10)).sort();
    print(`  ${page.reviews.length} reviews (${page.skipped} unreadable), stars ${stars}, changed ${times[0] ?? "-"}..${times.at(-1) ?? "-"}, replied ${page.reviews.filter((r) => r.replied).length}, states ${[...new Set(page.reviews.map((r) => r.replyState))].join(",")}, token ${page.nextPageToken ? `${page.nextPageToken.length} chars` : "none"}`);
    if (!page.nextPageToken) break;
    token = page.nextPageToken;
  }
  for (const [what, from, to] of [
    ["numbers, last 30 days", addDays(today, -30), addDays(today, -1)],
    ["numbers, a year back", addDays(today, -372), addDays(today, -365)],
    ["numbers, 18 months back", addDays(today, -548), addDays(today, -540)],
    ["numbers, 25 months back", addDays(today, -760), addDays(today, -750)],
    ["numbers, 540 days in one call", addDays(today, -540), addDays(today, -1)],
  ] as const) {
    const days = await timed(print, what, () => fetchDailyMetrics(access, externalId, from, to));
    if (!days) continue;
    const zeros = days.filter((d) => Object.values(d.values).every((v) => v === 0)).map((d) => d.day);
    print(`  ${days.length} days returned of ${from}..${to}: first ${days[0]?.day ?? "-"}, last ${days.at(-1)?.day ?? "-"}, all-zero days ${zeros.slice(-5).join(",") || "none"}`);
  }
}
