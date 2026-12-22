import type { IntegrationConnection, IntegrationProvider, Prisma } from "@prisma/client";
import { problemNoticeKeys } from "@/server/auth/permissions";
import { hashToken } from "@/server/auth/tokens";
import { prisma } from "@/server/db/prisma";
import { alertRecipients } from "@/server/notifications/ads";
import { googleAdsEnabled } from "@/server/integrations/google-ads-api";
import { channelsOff } from "@/server/services/x-allowed";
import { noRefreshProviders, type OAuthProvider } from "@/server/integrations/providers";
import { causeOf, endingProblem, loginProblem } from "@/server/services/reconnect-needed";
import { isAskCart } from "@/server/shopify/askcart";
import { ACCOUNT_PROBLEMS, CONNECT_PROBLEMS, DATA_SOURCE_KINDS, problemText, SYNC_PROVIDER, type AccountProblemId, type CatalogSync, type ConnectFailureId, type DataSourceKind, type DataSyncResult, type NotificationDto, type ProblemPlace } from "@/shared";

/**
 * The bell's ACCOUNT_PROBLEM notices: a connection or a sync that doesn't work, one notice per cause and provider on a
 * business (five accounts with one cause are one), for the people who can fix it (problemNoticeKeys) and haven't
 * turned these notices off (User.problemNotices). Rows hold our own ids only: no account name, address or provider text.
 *
 * reconcileProblems compares what is wrong now with the open notices, so it can run twice, late or after a crash:
 * - opens one at once for a `now` cause, and for a `lasting` one when a second daily sync in a row was missed (lasted);
 * - every 7 days after that, while the problem is still seen, writes it again as unread in place of last week's;
 * - closes it only on proof (see `past`), for every account that had it: `fixedAt` set and the row read. One whose
 *   accounts now have another problem is deleted instead: the new notice says what is wrong, and nothing was "fixed".
 * What says nothing (a failure without a known cause, one of ours, a sync that only stopped partway) does neither.
 *
 * Limits: a first try that fails on the second day rings even if its retry works a minute later (the notice is then
 * closed); a problem fixed and back on the same UTC day rings again the next day (dedupeKey); an account switched off
 * or replaced in a picker is noticed by the next sync or sweep.
 */

/** Notification.data. `accounts`: our id of each connection or source that has it, and when that was first seen. */
export type ProblemNoticeData = {
  provider: IntegrationProvider; cause: ConnectFailureId; place: ProblemPlace; since: string;
  week?: number; accounts?: Record<string, string>; until?: string; attempt?: true; fixedAt?: string;
};
type Scope = { workspaceId: string; brandId: string };

const HOUR = 3_600_000;
const WEEK = 7 * 24 * HOUR;
/** Under 48 and 24: the second missed daily run counts even when it starts a little early. */
const MISSED_TWO_MS = 47 * HOUR;
const MISSED_ONE_MS = 23 * HOUR;
const ENDING_MS = WEEK;
const CATALOGUE = "catalogue";

const SOURCE_PROVIDER = {
  SEARCH_CONSOLE: "GOOGLE", POST_METRICS: "META", SHOPIFY_ORDERS: "SHOPIFY", META_ADS: "META_ADS", SHOPIFY_QUOTES: "SHOPIFY", GOOGLE_ADS: "GOOGLE_ADS", GOOGLE_BUSINESS: "GOOGLE_BUSINESS",
} as const satisfies Record<DataSourceKind, IntegrationProvider>;

const known = (id: unknown): id is AccountProblemId => typeof id === "string" && Object.hasOwn(ACCOUNT_PROBLEMS, id);
const bellOf = (cause: AccountProblemId) => ACCOUNT_PROBLEMS[cause].bell;
/** One notice's problem. Busy and down are one: a provider that is the one today and the other tomorrow rings once. */
const keyOf = (provider: IntegrationProvider, cause: ConnectFailureId) => `${provider}:${known(cause) && bellOf(cause) === "lasting" ? "lasting" : cause}`;

/** An account, source or the catalogue as it is now. `past`: what that says of a problem it had, first seen at `seen`. */
type Account = {
  provider: IntegrationProvider;
  now?: { cause: AccountProblemId; at: string; place: ProblemPlace; until?: string };
  past: (key: string, seen: string) => "fixed" | "changed" | "unknown";
};

/**
 * A connection. Marked by an older server, or before causes were kept: the cause of the notice it is already in, else
 * its provider's general one. A cause counts only beside its own sentence (markedWith).
 */
function connectionAccount(c: IntegrationConnection, noticed: AccountProblemId | undefined, now: Date): Account {
  const ends = noRefreshProviders().includes(c.provider as OAuthProvider) ? c.tokenExpiresAt?.getTime() : undefined;
  const ending = endingProblem(c.provider);
  let cause: AccountProblemId | undefined;
  if (c.status !== "ACTIVE") {
    cause = causeOf(c) ?? noticed ?? (isAskCart(c) ? "askcart-access-ended" : loginProblem(c.provider));
  } else if (ends && ends > now.getTime() && ends < now.getTime() + ENDING_MS) cause = ending;
  return {
    provider: c.provider,
    now: cause && bellOf(cause) !== "never" ? { cause, at: now.toISOString(), place: "CONNECTIONS", ...(cause === ending && { until: c.tokenExpiresAt!.toISOString() }) } : undefined,
    // Ended but not marked yet (the next read marks it): not renewed, so not fixed.
    past: (key) => (c.status !== "ACTIVE" ? "changed" : key === keyOf(c.provider, ending) && ends && ends <= now.getTime() ? "unknown" : "fixed"),
  };
}

type Result = Pick<DataSyncResult, "at"> & { okAt?: string | null; reason?: string | null; cause?: unknown };

/**
 * A source's last result, or the catalogue's. `failing`: since when it has had a lasting cause without an answer in
 * between, kept by reconcileProblems. `okAt` alone can't say that: a source that is always partial never moves it, and
 * one "didn't answer" would ring. `start`: what to count from when it never synced well; null when that isn't known
 * (the catalogue), and then only `failing` counts, so the notice comes late, never early.
 */
function syncAccount(provider: IntegrationProvider, place: ProblemPlace, last: Result, failing: string | undefined, start: Date | null, connection: IntegrationConnection | undefined): Account {
  // A connection that doesn't work says it for its syncs.
  if (connection && connection.status !== "ACTIVE") return { provider, past: () => "changed" };
  // The login's own refusal, though the connection works: it was reconnected since.
  const stale = (c: AccountProblemId) => (last.reason === "reconnect" || last.reason === "shopify-refused") && (ACCOUNT_PROBLEMS[c].buttons as readonly string[]).includes("reconnect");
  const cause = last.reason && known(last.cause) && !stale(last.cause) ? last.cause : undefined;
  const bell = cause && bellOf(cause);
  // Measured to the last run, not to now: the sweep comes before the day's syncs and must not count one not yet missed.
  const since = (from: string) => Date.parse(last.at) - Date.parse(from);
  const lasted = bell === "lasting" && !!failing && since(failing) > MISSED_ONE_MS && since(last.okAt ?? start?.toISOString() ?? failing) > MISSED_TWO_MS;
  return {
    provider,
    now: cause && (bell === "now" || lasted) ? { cause, at: last.at, place } : undefined,
    past: (key, seen) => {
      if (last.okAt && last.okAt > seen) return "fixed";
      if (bell === "now") return "changed";
      // A run that stopped partway did get an answer, and some sources are always partial. One that skipped the account,
      // or couldn't read its access, only answers for the provider.
      return last.reason === "partial" && (key.endsWith(":lasting") || (last.cause !== "account-skipped" && last.cause !== "ours")) ? "fixed" : "unknown";
    },
  };
}

/** `failing` (syncAccount) after this result: kept through runs that say nothing, dropped by any answer. */
function failingSince(last: Result, was: string | undefined): string | undefined {
  const bell = last.reason && known(last.cause) ? bellOf(last.cause) : undefined;
  const answered = !last.reason || last.reason === "partial" || bell === "now" || (was && last.okAt && last.okAt > was);
  return (answered ? undefined : was) ?? (bell === "lasting" ? last.at : undefined);
}

type OpenRow = { id: string; userId: string; data: ProblemNoticeData & { cause: AccountProblemId; week: number; accounts: Record<string, string> } };
/** Still open: not fixed, and not a failed attempt (those are never repeated). Reading one doesn't close it. */
const openRows = (tx: Prisma.TransactionClient, { workspaceId, brandId }: Scope) => tx.$queryRaw<OpenRow[]>`
  SELECT id, "userId", data FROM "Notification"
  WHERE "brandId" = ${brandId} AND "workspaceId" = ${workspaceId} AND kind = 'ACCOUNT_PROBLEM' AND NOT data ? 'fixedAt' AND NOT data ? 'attempt'
  ORDER BY "createdAt", id`;

/**
 * Brings the business's notices in line with its connections, sources and product sync. Call it after the change is
 * saved, outside its transaction. `connected`: a login that was just saved, which also closes the failed attempts at
 * that provider. Never throws: the sync, the mark or the save it follows always stands, and the daily sweep catches up.
 * One at a time per business (the lock), everything read under it: two runs write one notice, and a run that read a
 * broken account can't write after the one that closes it.
 */
export async function reconcileProblems({ workspaceId, brandId }: Scope, opts: { connected?: IntegrationProvider; now?: Date } = {}): Promise<void> {
  const now = opts.now ?? new Date();
  const scope = { workspaceId, brandId };
  try {
    if (opts.connected) {
      await prisma.$executeRaw`
        UPDATE "Notification" SET data = data || jsonb_build_object('fixedAt', ${now.toISOString()}::text), "readAt" = COALESCE("readAt", ${now.toISOString()}::timestamp(3))
        WHERE "brandId" = ${brandId} AND "workspaceId" = ${workspaceId} AND kind = 'ACCOUNT_PROBLEM' AND data ? 'attempt' AND NOT data ? 'fixedAt' AND data->>'provider' = ${opts.connected}`;
    }
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('problems:' || ${brandId}))`;
      const rows = await openRows(tx, scope);
      // Switched off, nothing reads Google Ads and no page shows it: as if it weren't there. LinkedIn and X the same, left out
      // after the read: a database without its enum value refuses a query that names it.
      const off = googleAdsEnabled() ? [] : (["GOOGLE_ADS"] as const);
      const hidden = await channelsOff(workspaceId, tx);
      const connections = (await tx.integrationConnection.findMany({ where: { ...scope, status: { not: "REVOKED" }, provider: { notIn: [...off] } } })).filter((c) => !hidden(c.provider));
      // Known kinds only: Prisma throws on a row of another (a later version's migration on the same database).
      const sources = await tx.dataSource.findMany({ where: { ...scope, status: { not: "OFF" }, kind: { in: DATA_SOURCE_KINDS.filter((k) => !off.some((o) => o === k)) } }, orderBy: { createdAt: "asc" } });
      const catalogue = (await tx.brandProfile.findFirst({ where: scope, select: { catalogSync: true } }))?.catalogSync as (CatalogSync & { connectionId?: string }) | null | undefined;
      const failingKey = `problems-failing:${brandId}`;
      const failing = ((await tx.transientEntry.findUnique({ where: { key: failingKey } }))?.value ?? {}) as Record<string, string>;

      // What is there now. An id that isn't: disconnected, switched off or gone.
      const accounts = new Map<string, Account>();
      const stillFailing: Record<string, string> = {};
      for (const c of connections) {
        const noticed = rows.find((r) => r.data.place === "CONNECTIONS" && r.data.cause !== endingProblem(c.provider) && c.id in r.data.accounts)?.data.cause;
        accounts.set(c.id, connectionAccount(c, noticed, now));
      }
      const addSync = (id: string, provider: IntegrationProvider, place: ProblemPlace, last: Result, start: Date | null, connection?: IntegrationConnection) => {
        const since = failingSince(last, failing[id]);
        if (since) stillFailing[id] = since;
        accounts.set(id, syncAccount(provider, place, last, since, start, connection));
      };
      for (const s of sources) {
        const connection = connections.find((c) => c.id === s.connectionId);
        const last = s.lastResult as DataSyncResult | null;
        if (s.connectionId && !connection) continue;
        addSync(s.id, SOURCE_PROVIDER[s.kind], s.kind, last?.at ? last : { at: s.createdAt.toISOString() }, s.createdAt, connection);
      }
      // Only a store's: a website's product feed has no causes. An older result doesn't say which store it read.
      const store = connections.find((c) => c.provider === "SHOPIFY" && (!catalogue?.connectionId || c.id === catalogue.connectionId));
      if (catalogue?.source === "SHOPIFY" && store) addSync(CATALOGUE, "SHOPIFY", "PRODUCTS", catalogue, null, store);

      if (JSON.stringify(stillFailing) !== JSON.stringify(failing)) {
        const entry = { value: stillFailing, expiresAt: new Date(now.getTime() + 30 * 24 * HOUR) };
        if (Object.keys(stillFailing).length) await tx.transientEntry.upsert({ where: { key: failingKey }, create: { key: failingKey, ...entry }, update: entry });
        else await tx.transientEntry.deleteMany({ where: { key: failingKey } });
      }

      type Current = NonNullable<Account["now"]> & { provider: IntegrationProvider; accounts: Record<string, string> };
      const current = new Map<string, Current>();
      for (const [id, a] of accounts) {
        if (!a.now) continue;
        const key = keyOf(a.provider, a.now.cause);
        const same = current.get(key);
        if (!same) current.set(key, { ...a.now, provider: a.provider, accounts: { [id]: a.now.at } });
        else {
          same.accounts[id] = a.now.at;
          if (a.now.until && a.now.until < same.until!) same.until = a.now.until;
        }
      }
      const open = Map.groupBy(rows, (r) => keyOf(r.data.provider, r.data.cause));
      if (!current.size && !open.size) return;

      // Before any notice is written, so it can't deadlock with the switch (setProblemNotices), which takes the same
      // rows first: whoever turns the notices off either is left out here, or waits and then clears what was written.
      const to = new Map<ProblemPlace, string[]>();
      for (const { place } of current.values()) if (!to.has(place)) to.set(place, await alertRecipients(scope, problemNoticeKeys(place), tx));
      const all = [...new Set([...to.values()].flat())];
      const people = all.length ? (await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "User" WHERE id = ANY(${all}::text[]) AND "problemNotices" ORDER BY id FOR SHARE`).map((u) => u.id) : [];

      for (const [key, group] of open) {
        const had = group[0].data.accounts;
        const cur = current.get(key);
        const left: Record<string, string> = {};
        let changed = false;
        for (const [id, seen] of Object.entries(had)) {
          if (cur && id in cur.accounts) continue;
          const past = accounts.get(id)?.past(key, seen) ?? "changed"; // not there any more: gone, not fixed
          if (past === "unknown") left[id] = seen;
          if (past === "changed") changed = true;
        }
        const ids = group.map((r) => r.id);
        if (!cur && !Object.keys(left).length) {
          if (changed) await tx.notification.deleteMany({ where: { id: { in: ids } } });
          else await tx.$executeRaw`
            UPDATE "Notification" SET data = data || jsonb_build_object('fixedAt', ${now.toISOString()}::text), "readAt" = COALESCE("readAt", ${now.toISOString()}::timestamp(3)) WHERE id = ANY(${ids}::text[])`;
          continue;
        }
        const have = { ...left, ...cur?.accounts };
        for (const id of Object.keys(have)) have[id] = had[id] ?? have[id];
        if (Object.keys(have).sort().join() !== Object.keys(had).sort().join()) {
          await tx.$executeRaw`UPDATE "Notification" SET data = data || ${JSON.stringify({ accounts: have, ...(cur && { place: cur.place }) })}::jsonb WHERE id = ANY(${ids}::text[])`;
        }
        if (cur) cur.accounts = have;
      }

      for (const [key, cur] of current) {
        const group = open.get(key) ?? [];
        const since = group.map((r) => r.data.since).sort()[0] ?? now.toISOString();
        const week = bellOf(cur.cause) === "once" ? 0 : Math.max(0, Math.floor((now.getTime() - Date.parse(since)) / WEEK));
        const missing = people.filter((id) => to.get(cur.place)!.includes(id) && !group.some((r) => r.userId === id && r.data.week === week));
        const { provider, cause, place, until } = cur;
        const data = { provider, cause, place, since, week, accounts: cur.accounts, ...(until && { until }) } satisfies ProblemNoticeData;
        if (missing.length) {
          await tx.notification.createMany({
            data: missing.map((userId) => ({ kind: "ACCOUNT_PROBLEM" as const, ...scope, userId, data, dedupeKey: `ACCOUNT_PROBLEM:${userId}:${brandId}:${key}:${since.slice(0, 10)}:w${week}` })),
            skipDuplicates: true,
          });
        }
        const before = group.filter((r) => r.data.week !== week).map((r) => r.id);
        if (before.length) await tx.notification.deleteMany({ where: { id: { in: before } } });
      }
    }, { timeout: 20_000, maxWait: 10_000 });
  } catch (e) {
    console.error("[notifications] account problems not updated", brandId, e);
  }
}

/** A source's result was saved. Nothing is asked of the database when both it and the one before are good. */
export async function sourceSynced(source: Scope & { lastResult: unknown }, reason: string | null) {
  const before = source.lastResult as DataSyncResult | null;
  // Not `reason`: a reconnect blanks it (clearStops) while the notice waits for this very run.
  if (reason || !before?.at || before.okAt !== before.at) await reconcileProblems(source);
}

/** The product sync's job, then its notices. One query after a good run: only `record` sees the result before it. */
export const catalogueSynced = (run: (payload: unknown) => Promise<void>) => async (payload: unknown) => {
  try {
    await run(payload);
  } finally {
    const { workspaceId, brandId } = payload as Scope;
    const [due] = await prisma.$queryRaw<unknown[]>`
      SELECT 1 FROM "BrandProfile" p WHERE p."workspaceId" = ${workspaceId} AND p."brandId" = ${brandId} AND (
        (p."catalogSync"->>'source' = 'SHOPIFY' AND p."catalogSync"->>'reason' IS NOT NULL)
        OR EXISTS (SELECT 1 FROM "Notification" n WHERE n."brandId" = p."brandId" AND n."workspaceId" = p."workspaceId" AND n.kind = 'ACCOUNT_PROBLEM' AND NOT n.data ? 'fixedAt' AND NOT n.data ? 'attempt'))`
      .catch((e) => (console.error("[notifications] account problems not read", brandId, e), []));
    if (due) await reconcileProblems({ workspaceId, brandId });
  }
};

/**
 * Daily sweep step: the week's reminders, an access that ends soon, and whatever a missed or older server's run left.
 * One statement finds the businesses with a problem or an open notice; only those are visited, one by one.
 * ponytail: it reads each of the four tables once (no index on a result's reason or a notice's kind), and a business
 * costs about ten short queries. Fine to a few thousand with a problem; past that add partial indexes and batch them.
 */
export async function sweepProblems(now: Date): Promise<number> {
  const brands = await prisma.$queryRaw<Scope[]>`
    SELECT b.id AS "brandId", b."workspaceId" FROM "Brand" b WHERE b.status <> 'ARCHIVED' AND b.id IN (
      SELECT "brandId" FROM "IntegrationConnection" WHERE status = 'ERROR' OR (provider::text = ANY(${noRefreshProviders()}::text[]) AND status = 'ACTIVE' AND "tokenExpiresAt" < ${new Date(now.getTime() + ENDING_MS).toISOString()}::timestamp(3))
      UNION SELECT "brandId" FROM "DataSource" WHERE status <> 'OFF' AND "lastResult"->>'reason' IS NOT NULL
      UNION SELECT "brandId" FROM "BrandProfile" WHERE "catalogSync"->>'source' = 'SHOPIFY' AND "catalogSync"->>'reason' IS NOT NULL
      UNION SELECT "brandId" FROM "Notification" WHERE kind = 'ACCOUNT_PROBLEM' AND NOT data ? 'fixedAt' AND NOT data ? 'attempt')`;
  for (const b of brands) await reconcileProblems(b, { now });
  return brands.length;
}

/**
 * A connect that failed: one notice a day per cause, for the person who tried, once (no reminder). Closed by the next
 * good connect of that provider (reconcileProblems' `connected`) or by opening it. `state`: from a callback, whose
 * business comes from the state's own row, only when that is this person's; anyone else's, or none, writes nothing.
 * A cancel, a fault of ours and a form that was mistyped don't ring (`bell`, and no `problem`). Never throws.
 */
export async function connectFailed(
  input: { userId: string | undefined; provider: IntegrationProvider; problem: ConnectFailureId | undefined } & (Scope | { state: string | null }),
): Promise<void> {
  const { userId, provider, problem } = input;
  try {
    if (!userId || !problem || { ...ACCOUNT_PROBLEMS, ...CONNECT_PROBLEMS }[problem].bell === "never") return;
    let scope: Scope;
    if ("state" in input) {
      const row = input.state ? await prisma.oAuthStateTransaction.findFirst({ where: { stateHash: hashToken(input.state), userId, provider }, select: { workspaceId: true, brandId: true, consumedAt: true } }) : null;
      // A used link is a repeat (Back, a double redirect): the first one connected, or rang for itself.
      if (!row || (problem === "connect-expired" && row.consumedAt)) return;
      scope = { workspaceId: row.workspaceId, brandId: row.brandId };
    } else scope = { workspaceId: input.workspaceId, brandId: input.brandId };
    if (!(await prisma.user.count({ where: { id: userId, problemNotices: true } }))) return;
    const since = new Date().toISOString();
    const data = { provider, cause: problem, place: "CONNECTIONS", since, attempt: true } satisfies ProblemNoticeData;
    await prisma.notification.createMany({
      data: [{ kind: "ACCOUNT_PROBLEM", ...scope, userId, data, dedupeKey: `ACCOUNT_PROBLEM:${userId}:${scope.brandId}:connect:${provider}:${problem}:${since.slice(0, 10)}` }],
      skipDuplicates: true,
    });
  } catch (e) {
    console.error("[notifications] failed connect not noticed", provider, (e as Error)?.name ?? null);
  }
}

/** A notice's problem for the bell, worded here so the web needs no list of causes to show it; null for a cause this server doesn't know. */
export function problemOfNotice(stored: unknown): NotificationDto["problem"] {
  const d = stored as ProblemNoticeData | null;
  if (!d) return null;
  const kind = d.place in SOURCE_PROVIDER ? (d.place as DataSourceKind) : "SHOPIFY_ORDERS"; // only a sync's sentence names the provider
  // The day in UTC, so it can be one off near midnight: `until` lets the web say it in its own zone, as Connections does.
  const day = d.until && new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", timeZone: "UTC" }).format(new Date(d.until));
  const text = problemText(d.cause, SYNC_PROVIDER[kind], day || undefined);
  return text ? { provider: d.provider, cause: d.cause, text, place: d.place, since: d.since, attempt: !!d.attempt, until: d.until ?? null, fixedAt: d.fixedAt ?? null } : null;
}

/**
 * The person's own switch, for every business they are in. Off also removes their open notices, read or not, so the
 * daily sweep can write what is still broken when it is on again (a kept row would hold back this week's dedupeKey).
 */
export async function setProblemNotices(userId: string, on: boolean) {
  await prisma.$transaction(async (tx) => {
    await tx.user.update({ where: { id: userId }, data: { problemNotices: on } });
    if (!on) await tx.$executeRaw`DELETE FROM "Notification" WHERE "userId" = ${userId} AND kind = 'ACCOUNT_PROBLEM' AND NOT data ? 'fixedAt'`;
  });
}
