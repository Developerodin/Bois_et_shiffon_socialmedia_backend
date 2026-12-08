import { beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Measures GET opportunities?sort=fit end to end (the route handler, auth and read limit included) on 5,000 ideas a
 * brand (plan Phase 3, "Measure, then decide on indexes"). Opt-in: MEASURE_FIT=1 npm run test:db -- idea-list-fit-measure.
 * Prints each case's handler time (median of 5 after a warm-up) and its query count; the numbers go in the route's comment.
 */
const on = process.env.MEASURE_FIT === "1";
const who = vi.hoisted(() => ({ userId: "", queries: 0, log: [] as { ms: number; sql: string }[] }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));
vi.mock("@/server/db/prisma", async () => {
  const { PrismaClient } = await import("@prisma/client");
  const prisma = new PrismaClient({ log: [{ emit: "event", level: "query" }] });
  prisma.$on("query", (e) => {
    who.queries++;
    who.log.push({ ms: Number(e.duration), sql: e.query });
  });
  return { prisma };
});

import { limitKey, resetRateLimit } from "@/server/auth/rate-limit";
import { prisma } from "@/server/db/prisma";
import { GET } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/opportunities/route";

let ws: string;
let brand: string;
const DAY = 86_400_000;
const NOW = Date.now();
const N = 5_000;

beforeAll(async () => {
  if (!on) return;
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-fit-measure" } })).id;
  const reader = await prisma.role.create({ data: { workspaceId: ws, slug: "viewer", name: "viewer", permissions: ["brand.read"] } });
  const u = await prisma.user.create({ data: { email: "reader@fit-measure.test", name: "reader" } });
  await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: u.id, roleId: reader.id } });
  who.userId = u.id;
  // Two brands of 5,000 ideas each; the measured one has 200 products, a tenth archived.
  for (const slug of ["m", "n"]) {
    const b = (await prisma.brand.create({ data: { workspaceId: ws, slug, displayName: slug } })).id;
    if (slug === "m") brand = b;
    const products: string[] = [];
    for (let i = 0; i < 200; i++) {
      products.push((await prisma.product.create({ data: { workspaceId: ws, brandId: b, source: "MANUAL", title: `P${i}`, inStock: true, archivedAt: i % 10 === 0 ? new Date() : null } })).id);
    }
    // Statuses roughly as a busy brand: half to review, then shortlisted, history (dismissed, expired, past window), snoozed, archived.
    const status = (i: number) => (["NEW", "NEW", "NEW", "NEW", "NEW", "SHORTLISTED", "SHORTLISTED", "DISMISSED", "EXPIRED", "SNOOZED", "ARCHIVED", "NEW"] as const)[i % 12]!;
    for (let start = 0; start < N; start += 1000) {
      await prisma.opportunity.createMany({
        data: Array.from({ length: 1000 }, (_, k) => {
          const i = start + k;
          return {
            workspaceId: ws, brandId: b, dedupeKey: `${slug}${i}`, title: `Idea ${i}`, summary: "s", angle: "a", reason: "r",
            decision: (["RECOMMEND", "HOLD", "REJECT", "RECOMMEND"] as const)[i % 4]!, status: status(i), channels: ["INSTAGRAM_POST"],
            score: (i * 37) % 101, createdAt: new Date(NOW - (i % 90) * DAY), evidenceAt: new Date(NOW - (i % 60) * DAY),
            productIds: i % 5 < 2 ? [products[i % 200]!] : [],
            validUntil: i % 12 === 11 ? new Date(NOW - DAY) : null, // a NEW idea past its window: History
            snoozedUntil: status(i) === "SNOOZED" ? new Date(NOW + 3 * DAY) : null,
          };
        }),
      });
    }
  }
}, 300_000);

async function call(query: string) {
  await resetRateLimit(limitKey("ideas-read", who.userId));
  const before = who.queries;
  who.log = [];
  const t0 = performance.now();
  const res = await GET(new Request(`http://x/api?${query}`), { params: Promise.resolve({ workspaceId: ws, brandId: brand }) });
  const body = (await res.json()) as { opportunities: { decision: string; productIds: string[] }[]; nextCursor: string | null; detail?: string };
  const ms = performance.now() - t0;
  expect(res.status, body.detail).toBe(200);
  // The reset above is one query of its own, not the route's.
  const slowest = [...who.log].sort((a, b) => b.ms - a.ms)[0];
  return { ms, queries: who.queries - before, body, slowest: slowest ? `${slowest.ms} ms: ${slowest.sql.slice(0, 60)}` : "", inQueries: who.log.reduce((n, q) => n + q.ms, 0), tierReads: who.log.filter((q) => /FROM "public"\."Opportunity" WHERE[\s\S]*ORDER BY/.test(q.sql)).length };
}
async function median(query: string) {
  await call(query);
  const runs = [];
  for (let i = 0; i < 5; i++) runs.push(await call(query));
  const sorted = [...runs].sort((a, b) => a.ms - b.ms);
  return { ms: Math.round(sorted[2]!.ms * 10) / 10, queries: runs[0]!.queries, tierReads: runs[0]!.tierReads, inDb: sorted[2]!.inQueries, slowest: sorted[2]!.slowest.slice(0, 5) };
}

describe.runIf(on)("sort=fit measured on 5,000 ideas a brand", () => {
  it("first page, a middle page, a page crossing a tier boundary and the last page, per tab", async () => {
    const table: Record<string, unknown>[] = [];
    for (const tab of ["review", "history", "shortlisted"]) {
      const base = `status=${tab}&sort=fit&limit=20`;
      // Walk every page once to find the middle, a tier crossing and the last.
      const cursors: (string | null)[] = [null];
      const crossings: number[] = [];
      for (let p = 0; ; p++) {
        const r = await call(`${base}&facets=0${cursors[p] ? `&cursor=${cursors[p]}` : ""}`);
        const tiers = new Set(r.body.opportunities.map((o) => o.decision));
        if (tiers.size > 1) crossings.push(p);
        if (!r.body.nextCursor) break;
        cursors.push(r.body.nextCursor);
      }
      const at = (p: number) => `${base}&facets=0${cursors[p] ? `&cursor=${cursors[p]}` : ""}`;
      const last = cursors.length - 1;
      table.push({ tab, page: "first (total + facets)", pages: cursors.length, ...(await median(base)) });
      table.push({ tab, page: "first, poll (facets=0)", ...(await median(`${base}&facets=0`)) });
      table.push({ tab, page: `middle (${Math.floor(last / 2)})`, ...(await median(at(Math.floor(last / 2)))) });
      if (crossings.length) table.push({ tab, page: `tier crossing (${crossings[0]})`, ...(await median(at(crossings[0]!))) });
      table.push({ tab, page: `last (${last})`, ...(await median(at(last))) });
      table.push({ tab, page: "first, sort=best (today)", ...(await median(`status=${tab}&limit=20`)) });
    }
    console.table(table);
  }, 600_000);
});
