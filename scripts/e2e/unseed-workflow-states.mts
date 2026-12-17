// Removes what scripts/e2e/seed-workflow-states.mts made (and any run, post or idea a Try again started from its
// workflows), by id and workflowId, never by name, on the database it was seeded on:
//   DATABASE_URL=postgresql://postgres:test@localhost:55432/sma_local SEED_ALLOW_DB_HOSTS=localhost npx tsx scripts/e2e/unseed-workflow-states.mts <ids.json> [--dry]
import { readFileSync } from "node:fs";
import { PrismaClient } from "@prisma/client";

// Only a database whose host is listed in SEED_ALLOW_DB_HOSTS (comma-separated host names), never NODE_ENV=production,
// as scripts/seed-story.ts.
if (process.env.NODE_ENV === "production") throw new Error("Refusing to run with NODE_ENV=production.");
const dbHost = new URL(process.env.DATABASE_URL ?? "postgres://none").hostname;
if (!(process.env.SEED_ALLOW_DB_HOSTS ?? "").split(",").map((h) => h.trim()).filter(Boolean).includes(dbHost)) {
  throw new Error(`Refusing: database host ${dbHost} is not in SEED_ALLOW_DB_HOSTS.`);
}

const p = new PrismaClient();
const dry = process.argv.includes("--dry");
const s = JSON.parse(readFileSync(process.argv[2]!, "utf8")) as { workflows: Record<string, string>; runs: string[]; items: string[]; opps: string[] };
const B = process.env.E2E_WF_BRAND?.split("/")[1] ?? "cmwn8u9an0001v6a07mdlu6w8"; // the seed's brand
const wfs = Object.values(s.workflows);
const extra: string[] = (s as { extraRunIds?: string[] }).extraRunIds ?? [];
const runs = [...extra, ...(await p.agentRun.findMany({ where: { OR: [{ workflowId: { in: wfs } }, { id: { in: s.runs } }] }, select: { id: true } })).map((r) => r.id)];
const where = {
  items: { brandId: B, OR: [{ workflowId: { in: wfs } }, { id: { in: s.items } }] },
  opps: { brandId: B, OR: [{ workflowId: { in: wfs } }, { id: { in: s.opps } }] },
  runs: { id: { in: runs } },
  jobs: { idempotencyKey: { in: runs.map((r) => `agent-run:${r}`) } },
  audit: { entityType: "AgentRun", entityId: { in: runs } },
  credits: { OR: wfs.map((w) => ({ refId: { startsWith: `workflow:${w}` } })) },
  notices: { workflowId: { in: wfs } },
  wfs: { id: { in: wfs }, brandId: B },
};
const counts = {
  items: await p.contentItem.count({ where: where.items }),
  opps: await p.opportunity.count({ where: where.opps }),
  runs: runs.length,
  events: await p.agentEvent.count({ where: { runId: { in: runs } } }),
  jobs: await p.job.count({ where: where.jobs }),
  audit: await p.auditEvent.count({ where: where.audit }),
  credits: await p.creditEntry.count({ where: where.credits }),
  notices: await p.notification.count({ where: where.notices }),
  workflows: await p.contentWorkflow.count({ where: where.wfs }),
};
console.log(dry ? "would delete" : "deleting", JSON.stringify(counts));
if (!dry) {
  // Posts first (their versions/checks cascade), then ideas, runs (events cascade), the jobs, audit and credit rows of
  // these runs, and the workflows (their notices cascade).
  await p.contentItem.deleteMany({ where: where.items });
  await p.opportunity.deleteMany({ where: where.opps });
  await p.job.deleteMany({ where: where.jobs });
  await p.auditEvent.deleteMany({ where: where.audit });
  await p.creditEntry.deleteMany({ where: where.credits });
  await p.agentRun.deleteMany({ where: where.runs });
  await p.contentWorkflow.deleteMany({ where: where.wfs });
  const left = {
    workflows: await p.contentWorkflow.count({ where: where.wfs }),
    items: await p.contentItem.count({ where: { brandId: B, title: { startsWith: "TEST " } } }),
    opps: await p.opportunity.count({ where: { brandId: B, dedupeKey: { startsWith: "TEST-e2e1203" } } }),
    notices: await p.notification.count({ where: where.notices }),
    runs: await p.agentRun.count({ where: where.runs }),
  };
  console.log("left", JSON.stringify(left));
}
await p.$disconnect();
