import { beforeAll, beforeEach, expect, it, vi } from "vitest";

import { DATA_SYNC_JOB, enqueueDailyDataSyncs } from "@/server/data/sources";
import { prisma } from "@/server/db/prisma";
import { reconcileProblems } from "@/server/notifications/problems";
import { saveConnections } from "@/server/services/connections";

/**
 * A source of a kind this version doesn't know (a later version's migration, on the same database): Prisma throws on
 * reading such a row, so nothing here may read one.
 */
let ws: string;
let user: string;
const scope = (brandId: string) => ({ workspaceId: ws, brandId });
const state = async (id: string) => (await prisma.$queryRaw<{ status: string; reason: string | null }[]>`SELECT status::text, "lastResult"->>'reason' AS reason FROM "DataSource" WHERE id = ${id}`)[0];
const stopped = (connectionId: string | null) => ({ status: "ERROR" as const, connectionId, lastResult: { at: new Date().toISOString(), okAt: null, reason: "permission", cause: "meta-permission", count: 0, error: "x" } });

beforeAll(async () => {
  await prisma.$executeRaw`ALTER TYPE "DataSourceKind" ADD VALUE IF NOT EXISTS 'LATER_KIND'`;
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-later-kind" } })).id;
  user = (await prisma.user.create({ data: { email: "u@later-kind.test", name: "u" } })).id;
  for (const id of ["lk-a", "lk-b"]) {
    await prisma.brand.create({ data: { id, workspaceId: ws, slug: id, displayName: id } });
    await prisma.brandProfile.create({ data: scope(id) });
  }
});
beforeEach(async () => {
  await prisma.job.deleteMany();
  await prisma.$executeRaw`DELETE FROM "DataSource"`;
  await prisma.integrationConnection.deleteMany();
  await prisma.integrationConnection.create({ data: { id: "lk-ig", ...scope("lk-b"), provider: "INSTAGRAM", externalAccountId: "ig-1", displayName: "ig", scopes: [], credentialKeyVersion: 1, connectedByUserId: user } });
  await prisma.dataSource.create({ data: { id: "lk-known", ...scope("lk-b"), kind: "POST_METRICS", externalId: "", ...stopped(null) } });
  await prisma.dataSource.create({ data: { id: "lk-later", ...scope("lk-b"), kind: "META_ADS", externalId: "ig-1", ...stopped("lk-ig") } });
  await prisma.$executeRaw`UPDATE "DataSource" SET kind = 'LATER_KIND' WHERE id = 'lk-later'`;
});

it("the daily sweep queues every brand's known sources", async () => {
  await prisma.dataSource.create({ data: { id: "lk-other", ...scope("lk-a"), kind: "SEARCH_CONSOLE", externalId: "s" } });
  expect(await enqueueDailyDataSyncs()).toBe(2);
  const jobs = await prisma.job.findMany({ where: { type: DATA_SYNC_JOB } });
  expect(jobs.map((j) => (j.payload as { dataSourceId: string }).dataSourceId).sort()).toEqual(["lk-known", "lk-other"]);
});

it("the business's notices are still brought up to date", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  await reconcileProblems(scope("lk-b"));
  expect(error).not.toHaveBeenCalled();
  error.mockRestore();
});

it("a reconnect saves, clears the known source's stop and leaves the other to the version that reads it", async () => {
  await saveConnections({
    ...scope("lk-b"), userId: user, provider: "INSTAGRAM",
    accounts: [{ externalAccountId: "ig-1", displayName: "ig", scopes: [], credentials: { accessToken: "new" }, tokenExpiresAt: null }],
  } as never);
  expect(await state("lk-known")).toEqual({ status: "ACTIVE", reason: null });
  expect(await state("lk-later")).toEqual({ status: "ERROR", reason: "permission" });
});
