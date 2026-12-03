// Removes what scripts/e2e/seed-workflow-states.mts made (and any run, post or idea a Try again started from its
// workflows), by id and workflowId, never by name: npx tsx --env-file=.env scripts/e2e/unseed-workflow-states.mts <ids.json> [--dry]
import { readFileSync } from "node:fs";
import { PrismaClient } from "@prisma/client";

const p = new PrismaClient();
const dry = process.argv.includes("--dry");
const s = JSON.parse(readFileSync(process.argv[2]!, "utf8")) as { workflows: Record<string, string>; runs: string[]; items: string[]; opps: string[] };
const B = "cmwn8u9an0001v6a07mdlu6w8";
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
