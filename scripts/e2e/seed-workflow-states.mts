// TEST workflows in every state of the "Create with agents" dialog, for web e2e/workflow-states.spec.ts, on the dev
// Bois & Chiffons brand (ids below), with the workflow notices the engine would write for them (the bell).
//   DATABASE_URL=postgresql://postgres:test@localhost:55432/sma_local SEED_ALLOW_DB_HOSTS=localhost npx tsx --conditions=react-server scripts/e2e/seed-workflow-states.mts <out.json>
// A local database only: not --env-file=.env, whose DATABASE_URL is the shared one.
// Writes <out.json> (E2E_WF_SEED for the spec) with every id it made; scripts/e2e/unseed-workflow-states.mts removes them.
// Another database: E2E_WF_BRAND=<workspaceId>/<brandId> (as the spec reads it), with E2E_WF_OWNER, E2E_WF_THREADS and
// E2E_WF_IG for a user of it and its two accounts (unseed takes the same E2E_WF_BRAND).
// No Job rows: nothing here ever runs. All titles start with TEST. The "live" workflow is for moving by hand.
import { writeFileSync } from "node:fs";
import { notifyWorkflowCancelled, notifyWorkflowSettled } from "@/server/notifications/workflow";
import { PrismaClient, type AgentRunStatus, type ContentStatus, type ContentWorkflowStatus } from "@prisma/client";

// Only a database whose host is listed in SEED_ALLOW_DB_HOSTS (comma-separated host names), never NODE_ENV=production,
// as scripts/seed-story.ts.
if (process.env.NODE_ENV === "production") throw new Error("Refusing to run with NODE_ENV=production.");
const dbHost = new URL(process.env.DATABASE_URL ?? "postgres://none").hostname;
if (!(process.env.SEED_ALLOW_DB_HOSTS ?? "").split(",").map((h) => h.trim()).filter(Boolean).includes(dbHost)) {
  throw new Error(`Refusing: database host ${dbHost} is not in SEED_ALLOW_DB_HOSTS.`);
}

const p = new PrismaClient();
const [WS, B] = (process.env.E2E_WF_BRAND ?? "cmwkc3xvj000vv6xouq8i7kss/cmwn8u9an0001v6a07mdlu6w8").split("/") as [string, string];
const OWNER = process.env.E2E_WF_OWNER ?? "cmvtcyxoc0000v614b069t9nj";
const THREADS = process.env.E2E_WF_THREADS ?? "cmx2uy526001lqli9dcqmak09";
const IG = process.env.E2E_WF_IG ?? "cmx2uxpfs001gqli9y879qi70";
const NAME: Record<string, string> = { scout: "Opportunities", planner: "Planner", brief: "Brief writer", creator: "Creator", quality: "Quality check" };

const out = { workflows: {} as Record<string, string>, runs: [] as string[], items: [] as string[], opps: [] as string[] };
let clock = Date.now() - 60 * 60_000;
const tick = () => new Date((clock += 1000));

type Run = { agent: string; status: AgentRunStatus; events?: { level?: "INFO" | "SUCCESS" | "WARN" | "ERROR"; message: string }[]; error?: string };
type Post = { status: ContentStatus; n?: number; brief?: boolean };

async function workflow(key: string, stored: ContentWorkflowStatus, runs: Run[], posts: Post[] = [], ideas = 0, opts: { start?: string } = {}) {
  const requestId = `TEST-e2e1203-${key}-${Date.now()}`;
  const ideaIds: string[] = [];
  const wf = await p.contentWorkflow.create({
    data: {
      workspaceId: WS, brandId: B, requestId, source: "web-wizard", status: stored, createdByUserId: OWNER, createdAt: tick(),
      input: {
        start: opts.start ?? "scout", source: "web-wizard", ideaIds: [], requestId, productIds: [], productMode: "none",
        targets: [{ channel: "THREADS_POST", connectionId: THREADS }, { channel: "INSTAGRAM_POST", connectionId: IG }],
        schedule: { from: "2026-12-10", postsPerDestination: 2 },
      },
    },
  });
  out.workflows[key] = wf.id;
  for (let i = 0; i < ideas; i++) {
    const o = await p.opportunity.create({
      data: {
        workspaceId: WS, brandId: B, dedupeKey: `TEST-e2e1203-${wf.id}-${i}`, title: `TEST idea ${i + 1}: oak stool for winter gifting`,
        summary: "TEST summary", angle: "TEST angle: a handmade piece for the holidays", channels: ["THREADS_POST", "INSTAGRAM_POST"],
        decision: i === 2 ? "HOLD" : i === 3 ? "REJECT" : "RECOMMEND", reason: "TEST reason: seasonal demand", score: 90 - i * 10,
        timing: "before 20 Dec", workflowId: wf.id,
      },
    });
    out.opps.push(o.id);
    ideaIds.push(o.id);
  }
  if (ideaIds.length) await p.contentWorkflow.update({ where: { id: wf.id }, data: { input: { ...(wf.input as object), ideaIds } } });
  for (const r of runs) {
    const at = tick();
    const run = await p.agentRun.create({
      data: {
        workspaceId: WS, brandId: B, agentKey: r.agent, trigger: r.agent === "scout" ? "manual" : "event", status: r.status, workflowId: wf.id,
        input: { workflowId: wf.id, chain: true }, triggeredByUserId: OWNER, createdAt: at, startedAt: at,
        finishedAt: r.status === "SUCCEEDED" || r.status === "FAILED" ? tick() : null, error: r.error ?? null,
      },
    });
    out.runs.push(run.id);
    const events = r.events ?? [
      { message: `${NAME[r.agent]} started` },
      ...(r.status === "SUCCEEDED" ? [{ level: "SUCCESS" as const, message: `${NAME[r.agent]} finished` }] : []),
    ];
    for (const e of events) {
      await p.agentEvent.create({ data: { workspaceId: WS, brandId: B, runId: run.id, agentKey: r.agent, level: e.level ?? "INFO", message: e.message } });
    }
  }
  let n = 0;
  for (const post of posts) {
    for (let i = 0; i < (post.n ?? 1); i++) {
      n++;
      const item = await p.contentItem.create({
        data: {
          workspaceId: WS, brandId: B, title: `TEST ${key} post ${n} (${post.status.toLowerCase()})`, channel: n % 2 ? "THREADS_POST" : "INSTAGRAM_POST",
          status: post.status, scheduledFor: new Date(Date.UTC(2026, 11, 10 + (n % 5), 9)), workflowId: wf.id, connectionId: null, ownerId: OWNER,
          brief: post.brief ? { goal: "TEST goal", keyMessage: "TEST key message: handmade in France", cta: "Shop the collection", audience: "TEST" } : undefined,
        },
      });
      out.items.push(item.id);
    }
  }
  return wf.id;
}

const ok = (agent: string): Run => ({ agent, status: "SUCCEEDED" });
const failed = (agent: string): Run => ({ agent, status: "FAILED", error: "TEST failure", events: [{ message: `${NAME[agent]} started` }, { level: "ERROR", message: "Failed: TEST seeded failure" }] });
const running = (agent: string, lines: string[]): Run => ({ agent, status: "RUNNING", events: [{ message: `${NAME[agent]} started` }, ...lines.map((message) => ({ message }))] });

await workflow("scouting", "SCOUTING", [running("scout", ["Analysing business context", "Looking for seasonal moments, trends and customer questions", "Evaluating content opportunities"])]);
await workflow("planning", "PLANNING", [ok("scout"), running("planner", ["Planning 3 idea(s)", "Planned threads post for 2026-12-10: TEST oak stool for winter gifting"])], [], 3);
await workflow("briefing", "RUNNING", [ok("scout"), ok("planner"), running("brief", ["Brief ready: TEST oak stool for winter gifting with a very long title that goes on and on past sixty characters"])], [{ status: "PLANNED", n: 2 }, { status: "BRIEF_READY", n: 1, brief: true }], 3);
await workflow("creating", "RUNNING", [ok("scout"), ok("planner"), ok("brief"), running("creator", ["Writing the threads post: TEST oak stool", "Drafted v1: TEST oak stool"])], [{ status: "BRIEF_READY", n: 1, brief: true }, { status: "DRAFT_REVIEW", n: 2, brief: true }], 3);
await workflow("checking", "RUNNING", [ok("scout"), ok("planner"), ok("brief"), ok("creator"), running("quality", ["Checking product claims: TEST oak stool", "Ready for approval (v1, 0 notes): TEST oak stool"])], [{ status: "DRAFT_REVIEW", n: 1, brief: true }, { status: "AWAITING_APPROVAL", n: 2, brief: true }], 3);
await workflow("review-ideas", "REVIEW_IDEAS", [ok("scout")], [], 4);
await workflow("review-plan", "REVIEW_PLAN", [ok("scout"), ok("planner")], [{ status: "PLANNED", n: 3 }], 3);
await workflow("review-briefs", "REVIEW_BRIEFS", [ok("scout"), ok("planner"), ok("brief")], [{ status: "BRIEF_READY", n: 3, brief: true }], 3);
await workflow("failed", "PLANNING", [ok("scout"), failed("planner")], [], 3);
// A free step that failed: the Brief writer of a Planner start, and the Creator with only drafts in review left to it.
await workflow("failed-brief", "RUNNING", [ok("planner"), failed("brief")], [{ status: "PLANNED", n: 2 }], 3, { start: "planner" });
await workflow("failed-creator-review", "RUNNING", [ok("scout"), ok("planner"), ok("brief"), failed("creator")], [{ status: "DRAFT_REVIEW", n: 2, brief: true }], 3);
await workflow("cancelled", "CANCELLED", [ok("scout"), ok("planner")], [{ status: "CANCELLED", n: 2 }], 3);
await workflow("done", "RUNNING", [ok("scout"), ok("planner"), ok("brief"), ok("creator"), ok("quality")], [{ status: "AWAITING_APPROVAL", n: 3, brief: true }, { status: "BLOCKED", n: 1, brief: true }, { status: "APPROVED", n: 1, brief: true }], 3);
await workflow("done-empty", "RUNNING", [ok("scout"), ok("planner"), ok("brief"), ok("creator"), ok("quality")], [], 3);
await workflow("attention", "RUNNING", [ok("scout"), ok("planner"), ok("brief"), ok("creator"), ok("quality")], [{ status: "BRIEF_READY", n: 1, brief: true }, { status: "AWAITING_APPROVAL", n: 1, brief: true }], 3);
// The live one: its runs are flipped by live.mts while the dialog is open.
await workflow("live", "RUNNING", [ok("scout"), ok("planner"), running("brief", ["Brief ready: TEST live post one"])], [{ status: "PLANNED", n: 1 }, { status: "BRIEF_READY", n: 1, brief: true }], 3);

// The notices the engine writes when a run settles; a cancel by someone else (the first other member) for "cancelled".
const scope = { workspaceId: WS, brandId: B };
for (const k of ["review-ideas", "review-plan", "review-briefs", "failed", "failed-brief", "failed-creator-review", "done", "done-empty", "attention"]) await notifyWorkflowSettled(scope, out.workflows[k]!);
const other = await p.workspaceMember.findFirst({ where: { workspaceId: WS, userId: { not: OWNER } }, select: { userId: true } });
if (other) await notifyWorkflowCancelled(scope, out.workflows.cancelled!, other.userId);

const file = process.argv[2];
if (!file) throw new Error("Pass the path to write the ids to.");
writeFileSync(file, JSON.stringify(out, null, 1));
console.log(JSON.stringify(out.workflows, null, 1));
await p.$disconnect();
