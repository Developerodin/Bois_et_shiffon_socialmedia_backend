/**
 * Live read-only probe of the campaign targeting readers (plan 2026-12-14-ads-targeting, Task 9). RUN ONLY WITH THE
 * OWNER'S OK. It calls the real fetchMetaTargeting / fetchGoogleTargeting once and prints only statuses, field names,
 * counts and timings: never a value, a name, an id or a token (Meta's targeting_automation 0/1 settings are counted,
 * as they are flags). No database: the database variables point at an address nothing listens on before anything
 * loads (deleting them would let Prisma fill them back from server/.env), the Google geo-name cache is an empty
 * stand-in and its charge only counts the calls.
 *
 * Read the token without echo, so it stays out of the shell history, run, then unset it:
 *   bash:          read -rs META_PROBE_TOKEN && export META_PROBE_TOKEN
 *   PowerShell 7:  $env:META_PROBE_TOKEN = Read-Host -AsSecureString | ConvertFrom-SecureString -AsPlainText
 *   npx tsx --conditions=react-server scripts/probe-ads-targeting.ts meta <act_id>
 *   npx tsx --conditions=react-server scripts/probe-ads-targeting.ts google <customerId> [loginCustomerId] [pmax]   (GOOGLE_PROBE_TOKEN)
 *   npx tsx --conditions=react-server scripts/probe-ads-targeting.ts report <act_id>   (META_PROBE_TOKEN, an ads_read token)
 *   bash: unset META_PROBE_TOKEN GOOGLE_PROBE_TOKEN   PowerShell: Remove-Item Env:META_PROBE_TOKEN, Env:GOOGLE_PROBE_TOKEN
 *
 * The token is read from the environment for this run only; it is never saved or logged. Don't pass --env-file.
 * What it answers (each becomes a fixture or code change before merge):
 * - Meta: how advantage_audience combines with individual_setting.{age, gender, geo} per ad set (decides whether
 *   individual_setting 0 keeps a limit under Advantage+, still open after the 2026-12-14 run); is the targeting{…}
 *   expansion accepted; is targeting_automation.advantage_audience always there; is age_range
 *   there; which effective_status values come back (the explicit filter includes ADSET_PAUSED); pages, seconds per page,
 *   the usage headers.
 * - Google: the audience.dimensions shape; how demographic negatives come back; whether IN (…) is accepted; query 2's
 *   row count on the largest account.
 * - report (ads report redesign R3, plan Task 16; about 10 GET calls, on the owner's machine, never on EC2): which
 *   add-to-cart and payment-info action types appear; ad set rows and pages for 7 days; for those 7 days how many
 *   campaign days' ad set sums differ from the campaign level (spend, clicks, impressions, orders, value); how many
 *   campaign days differ in spend with the ARCHIVED/DELETED filter against without it (the re-read's filter; Meta
 *   against Meta, as this probe has no database); seconds for ad set reach over 30 and 366 days; the usage and
 *   insights throttle percentages after the run. Counts, names of fields and action types (digit runs of 6 or more
 *   become <id>), pages and seconds only. A fetch guard refuses anything but a GET of /vNN.N/act_<digits>[/insights].
 */
for (const k of ["DATABASE_URL", "DATABASE_URL_UNPOOLED"]) process.env[k] = "postgresql://probe-no-db@127.0.0.1:1/none";

const [platform, account, login, pmaxArg] = process.argv.slice(2);
if (!platform || !account || !["meta", "google", "report"].includes(platform)) {
  console.error("usage: probe-ads-targeting.ts meta <act_id> | google <customerId> [loginCustomerId] [pmax] | report <act_id>");
  process.exit(2);
}

/** Every key path in a JSON value, values never kept: "data[].targeting.geo_locations.countries[]". */
function shape(v: unknown, path = "", out = new Map<string, number>()): Map<string, number> {
  if (Array.isArray(v)) for (const x of v) shape(x, `${path}[]`, out);
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) shape(x, path ? `${path}.${k}` : k, out);
  else out.set(path, (out.get(path) ?? 0) + 1);
  return out;
}
/** Only these values are printed: platform enum words, never free text. */
const ENUM = /^[A-Z][A-Z0-9_]{1,40}$/;

type Seen = { ms: number; status: number; usage: string | null; shape: Map<string, number>; enums: Map<string, Map<string, number>>; label: string };
const seen: Seen[] = [];
const realFetch = globalThis.fetch;
if (platform !== "report") globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const started = Date.now();
  const res = await realFetch(input, init);
  const body = await res.clone().json().catch(() => null);
  const url = new URL(String(input));
  const query = typeof init?.body === "string" ? (JSON.parse(init.body) as { query?: string }).query ?? "" : "";
  const label = platform === "meta" ? `${url.pathname.replace(/\d{6,}/g, "<id>")} page ${url.searchParams.has("after") ? "n" : "1"}` : `FROM ${/FROM (\w+)/.exec(query)?.[1] ?? "?"}`;
  const enums = new Map<string, Map<string, number>>();
  const visit = (v: unknown, path: string) => {
    if (Array.isArray(v)) v.forEach((x) => visit(x, `${path}[]`));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) visit(x, path ? `${path}.${k}` : k);
    else if ((typeof v === "string" && ENUM.test(v) && /status|type|Status|Type|gender|genders/.test(path)) || ((v === 0 || v === 1) && /targeting_automation/.test(path))) {
      const m = enums.get(path) ?? new Map<string, number>();
      m.set(String(v), (m.get(String(v)) ?? 0) + 1);
      enums.set(path, m);
    }
  };
  visit(body, "");
  // Meta: how advantage_audience and individual_setting combine per ad set (flags only), e.g. "aa=1 age=0 gender=1 geo=-".
  if (platform === "meta" && Array.isArray((body as { data?: unknown })?.data)) {
    const m = new Map<string, number>();
    for (const a of (body as { data: { targeting?: { targeting_automation?: { advantage_audience?: unknown; individual_setting?: Record<string, unknown> } } }[] }).data) {
      const t = a?.targeting?.targeting_automation;
      const flag = (v: unknown) => (v === 0 || v === 1 ? String(v) : "-");
      const key = `aa=${flag(t?.advantage_audience)} age=${flag(t?.individual_setting?.age)} gender=${flag(t?.individual_setting?.gender)} geo=${flag(t?.individual_setting?.geo)}`;
      m.set(key, (m.get(key) ?? 0) + 1);
    }
    enums.set("automation combinations", m);
  }
  const usage = ["x-ad-account-usage", "x-business-use-case-usage"].map((h) => (res.headers.get(h) ? h : null)).filter(Boolean).join(",") || null;
  seen.push({ ms: Date.now() - started, status: res.status, usage, shape: shape(body), enums, label });
  return res;
}) as typeof fetch;

// ---- report: the R3 questions ------------------------------------------------------------------------------------

/** Digit runs of 6 or more (ids) become <id>: field and action-type names only ever print through this. */
const redactIds = (s: string) => s.replace(/\d{6,}/g, "<id>");
type Call = { label: string; status: number; ms: number; rows: number; fields: Set<string>; actions: Set<string>; usage: Map<string, number> };

/** Every call of the report probe: GET only, and only an ad account or its insights; counts and names kept, never values. */
function reportFetch(calls: Call[]) {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if ((init?.method ?? "GET") !== "GET" || !/^\/v\d+\.\d\/act_\d+(\/insights)?$/.test(url.pathname)) throw new Error("probe guard: only GET of an ad account or its insights");
    const started = Date.now();
    const res = await realFetch(input, init);
    const body = (await res.clone().json().catch(() => null)) as { data?: Record<string, unknown>[] } | null;
    const rows = Array.isArray(body?.data) ? body.data : [];
    const fields = new Set(rows.flatMap((r) => Object.keys(r ?? {})).map(redactIds));
    const actions = new Set(rows.flatMap((r) => (Array.isArray(r?.actions) ? (r.actions as { action_type?: unknown }[]) : [])).flatMap((a) => (typeof a?.action_type === "string" ? [redactIds(a.action_type)] : [])));
    const usage = new Map<string, number>();
    for (const h of ["x-business-use-case-usage", "x-ad-account-usage", "x-fb-ads-insights-throttle"]) {
      const raw = res.headers.get(h);
      if (!raw) continue;
      const visit = (v: unknown, key: string) => {
        if (typeof v === "number" && /call_count|total_cputime|total_time|util_pct/.test(key)) usage.set(`${h} ${key}`, Math.max(usage.get(`${h} ${key}`) ?? 0, v));
        else if (Array.isArray(v)) v.forEach((x) => visit(x, key));
        else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) visit(x, k);
      };
      try { visit(JSON.parse(raw), ""); } catch { usage.set(`${h} unreadable`, 1); }
    }
    const level = url.searchParams.get("level");
    const label = `${url.pathname.endsWith("/insights") ? `insights ${level ?? "?"}` : "account"}${url.searchParams.has("filtering") ? " filtered" : ""}${url.searchParams.has("time_increment") ? " daily" : ""} page ${url.searchParams.has("after") ? "n" : "1"}`;
    calls.push({ label, status: res.status, ms: Date.now() - started, rows: rows.length, fields, actions, usage });
    return res;
  }) as typeof fetch;
}

async function reportProbe(token: string, act: string) {
  const calls: Call[] = [];
  globalThis.fetch = reportFetch(calls);
  const { fetchAdReach, fetchAdWindow } = await import("@/server/data/meta-ads");
  const day = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
  const lines: string[] = [];
  const timed = async <T,>(what: string, read: () => Promise<T>) => {
    const t = Date.now();
    try {
      const r = await read();
      lines.push(`${what}: ok in ${((Date.now() - t) / 1000).toFixed(1)} s`);
      return r;
    } catch (e) {
      const err = e as { name?: string; reason?: string };
      lines.push(`${what}: stopped (${err.name ?? "Error"} ${err.reason ?? ""}) after ${((Date.now() - t) / 1000).toFixed(1)} s`);
      return null;
    }
  };
  // 7 days ending yesterday (UTC; the account's own days differ by hours at most).
  const week = await timed("7 days, both levels", () => fetchAdWindow(token, act, day(7), day(1)));
  const filtered = await timed("7 days, ARCHIVED/DELETED filter", () => fetchAdWindow(token, act, day(7), day(1), { withDeleted: true }));
  await timed("ad set reach, 30 days", () => fetchAdReach(token, act, { from: day(30), to: day(1) }, Date.now() + 25_000));
  await timed("ad set reach, 366 days", () => fetchAdReach(token, act, { from: day(366), to: day(1) }, Date.now() + 60_000));
  globalThis.fetch = realFetch;

  const key = (d: string, c: string) => `${d}|${c}`;
  if (week) {
    lines.push(`window stop: ${week.stoppedReason ?? "none"}; days ${week.days.length}; campaign days ${week.days.reduce((n, d) => n + d.campaigns.length, 0)}; ad set days ${week.days.reduce((n, d) => n + (d.adSets?.length ?? 0), 0)}`);
    // Ad set sums against the campaign level, per campaign day, on every figure the report shows.
    let differ = 0;
    let onlyCampaign = 0;
    for (const d of week.days) {
      for (const c of d.campaigns) {
        const sets = (d.adSets ?? []).filter((a) => a.campaignId === c.campaignId);
        if (!sets.length) { onlyCampaign++; continue; }
        const sum = (f: (a: (typeof sets)[number]) => number) => sets.reduce((n, a) => n + f(a), 0);
        const close = (a: number, b: number) => Math.abs(a - b) < 0.005;
        if (!close(sum((a) => Number(a.spend)), Number(c.spend)) || sum((a) => a.clicks) !== c.clicks || sum((a) => a.impressions) !== c.impressions
          || !close(sum((a) => Number(a.purchases)), Number(c.purchases)) || !close(sum((a) => Number(a.purchaseValue)), Number(c.purchaseValue))) differ++;
      }
    }
    lines.push(`campaign days whose ad set sums differ: ${differ}; campaign days with no ad set rows: ${onlyCampaign}`);
    lines.push(`campaign days with no funnel action at all: ${week.days.reduce((n, d) => n + d.campaigns.filter((c) => !c.addsToCart && !c.paymentInfo).length, 0)}`);
  }
  if (week && filtered) {
    const spend = (w: NonNullable<typeof week>) => new Map(w.days.flatMap((d) => d.campaigns.map((c) => [key(d.day, c.campaignId), Number(c.spend)] as const)));
    const [a, b] = [spend(week), spend(filtered)];
    const keys = new Set([...a.keys(), ...b.keys()]);
    lines.push(`filter: campaign days differing in spend ${[...keys].filter((k) => Math.abs((a.get(k) ?? 0) - (b.get(k) ?? 0)) >= 0.005).length}; only with the filter ${[...b.keys()].filter((k) => !a.has(k)).length}`);
  }
  const actionNames = new Set(calls.flatMap((c) => [...c.actions]));
  lines.push(`add-to-cart action types: ${[...actionNames].filter((n) => /cart/i.test(n)).sort().join(", ") || "none"}`);
  lines.push(`payment-info action types: ${[...actionNames].filter((n) => /payment/i.test(n)).sort().join(", ") || "none"}`);
  lines.push(`every action type seen: ${[...actionNames].sort().join(", ") || "none"}`);
  console.log(`report: ${calls.length} calls`);
  for (const l of lines) console.log(`  ${l}`);
  for (const c of calls) {
    console.log(`\n${c.label}: HTTP ${c.status}, ${(c.ms / 1000).toFixed(2)} s, rows ${c.rows}`);
    if (c.fields.size) console.log(`  fields: ${[...c.fields].sort().join(", ")}`);
    for (const [k, v] of c.usage) console.log(`  usage ${k}: ${v}`);
  }
}

async function main() {
  if (platform === "report") {
    const token = process.env.META_PROBE_TOKEN;
    if (!token) return console.error("set META_PROBE_TOKEN (an ads_read token, read without echo)");
    return reportProbe(token, account);
  }
  const started = Date.now();
  let outcome = "ok";
  let summary = "";
  try {
    if (platform === "meta") {
      const token = process.env.META_PROBE_TOKEN;
      if (!token) throw new Error("set META_PROBE_TOKEN");
      const { fetchMetaTargeting } = await import("@/server/data/meta-ads");
      const r = await fetchMetaTargeting(token, account, Date.now() + 25_000);
      const groups = Object.values(r).flatMap((c) => c.groups);
      summary = `campaigns ${Object.keys(r).length}, groups ${groups.length}, suggested ${groups.filter((g) => g.suggested).length}, with other places ${groups.filter((g) => g.places.other).length}`;
    } else {
      const token = process.env.GOOGLE_PROBE_TOKEN;
      if (!token) throw new Error("set GOOGLE_PROBE_TOKEN");
      const { fetchGoogleTargeting } = await import("@/server/data/google-ads");
      let calls = 0;
      const access = { current: async () => token, renew: async () => token };
      const r = await fetchGoogleTargeting(access, { customerId: account, loginCustomerId: login && login !== "-" ? login : null }, {
        pmax: pmaxArg === "pmax",
        names: async () => new Map(),
        remember: async () => {},
        charge: async (n) => ((calls += n), true),
      }, AbortSignal.timeout(25_000));
      const groups = Object.values(r).flatMap((c) => c.groups);
      summary = `calls charged ${calls}, campaigns ${Object.keys(r).length}, groups ${groups.length}, signal groups ${groups.filter((g) => g.signals).length}, unnamed places ${groups.reduce((n, g) => n + g.places.other, 0)}`;
    }
  } catch (e) {
    // Our reason and code only (MetaReadError.reason, GoogleAdsStop.reason/code): never the platform's text.
    const err = e as { reason?: string; code?: string | null; name?: string };
    outcome = `stopped: ${err.name ?? "Error"} ${err.reason ?? ""} ${err.code ?? ""}`.trim();
  }
  globalThis.fetch = realFetch;
  console.log(`${platform}: ${outcome} in ${((Date.now() - started) / 1000).toFixed(1)} s${summary ? `; ${summary}` : ""}`);
  for (const s of seen) {
    console.log(`\n${s.label}: HTTP ${s.status}, ${(s.ms / 1000).toFixed(2)} s, usage headers: ${s.usage ?? "none"}`);
    for (const [path, n] of [...s.shape].sort()) console.log(`  ${path}  ×${n}`);
    for (const [path, m] of s.enums) console.log(`  values of ${path}: ${[...m].map(([v, n]) => `${v}×${n}`).join(", ")}`);
  }
}

void main();
