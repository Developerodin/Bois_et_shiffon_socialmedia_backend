import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
const stored = vi.hoisted(() => ({ gone: new Set<string>() }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));
vi.mock("@/server/storage/media", async (orig) => ({
  ...(await orig<object>()),
  signedMediaUrl: vi.fn(async (k: string) => `https://signed.example/${k}`),
  mediaExists: vi.fn(async (k: string) => !stored.gone.has(k)),
}));
vi.mock("@/server/agents/engine", async (orig) => ({ ...(await orig<object>()), startAgentRun: vi.fn(async () => ({ id: "run" })) }));
vi.mock("@/server/jobs/runner", () => ({ kickRunner: vi.fn() }));
vi.mock("@/server/services/automations", async (orig) => ({ ...(await orig<object>()), autoPublish: vi.fn(async () => undefined) }));

import type { ContentChannel, ContentStatus, Prisma, QualityOverall } from "@prisma/client";
import { startAgentRun } from "@/server/agents/engine";
import { creatorAgent } from "@/server/agents/definitions/creator";
import { qualityAgent } from "@/server/agents/definitions/quality";
import { GET as view, POST as act } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/[contentId]/route";
import { GET as preview } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/[contentId]/preview/route";
import { GET as list, POST as create } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/route";
import { prisma } from "@/server/db/prisma";
import { draftStandings } from "@/server/content/draft-author";
import { offerStated } from "@/server/content/knowledge";
import { approvedExamples } from "@/server/content/examples";
import { settlePersonDrafts } from "@/server/content/person-drafts";
import { postTimeline } from "@/server/content/timeline";
import { autoPublish } from "@/server/services/automations";
import { packageHash } from "@/server/services/publishing";
import { isBlocked } from "@/shared/needs-action";

/**
 * Who decides on which draft (owner, 2026-12-16), through the real routes and a real database: an agent's draft the
 * quality check blocked, a person's draft (its check is advice), and an older version made the main one again.
 * Nothing reaches a platform: fetch is stubbed to fail loudly.
 */
let ws: string;
let brand: string;
let conn: string;
let ig: string;
const users: Record<string, string> = {};
const DAY = 86_400_000;
const key = (n: number | string) => `${ws}/${brand}/pic${n}.jpg`;
const words = (caption: string, extra: object = {}) => ({ hook: "", caption, hashtags: ["#oak"], slides: [], script: [], pinTitle: "", altText: "", photoKeys: [key(1)], productIds: [] as string[], ...extra });
const BLOCKERS = [{ check: "Product accuracy", status: "blocker", note: "It is ash, not oak" }, { check: "First line", status: "warn", note: "Flat" }];

beforeAll(async () => {
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("no network in tests"); }));
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-approval-drafts" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "B" } })).id;
  const roles: Record<string, string[]> = {
    none: [],
    editor: ["brand.read", "content.create"],
    editor2: ["brand.read", "content.create"],
    approver: ["brand.read", "content.approve"],
    boss: ["brand.read", "content.approve", "content.create", "rules.approve", "publish.execute"],
    client: ["brand.read", "content.approve", "content.create", "content.approveAsClient"],
  };
  const roleIds: Record<string, string> = {};
  for (const [slug, permissions] of Object.entries(roles)) {
    roleIds[slug] = (await prisma.role.create({ data: { workspaceId: ws, slug, name: slug, permissions } })).id;
    const u = await prisma.user.create({ data: { email: `${slug}@approval-drafts.test`, name: slug } });
    users[slug] = u.id;
    // A client holds their role on the brand only.
    const client = slug === "client";
    await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: u.id, roleId: roleIds[client ? "none" : slug]! } });
    if (client) await prisma.brandMember.create({ data: { workspaceId: ws, brandId: brand, userId: u.id, roleId: roleIds[slug]! } });
  }
  const account = (provider: "META" | "INSTAGRAM") => prisma.integrationConnection.create({ data: { workspaceId: ws, brandId: brand, provider, externalAccountId: provider, displayName: provider, status: "ACTIVE", scopes: [], connectedByUserId: users.boss!, encryptedCredentials: "x", credentialKeyVersion: 1 } });
  conn = (await account("META")).id;
  ig = (await account("INSTAGRAM")).id;
});
beforeEach(() => {
  vi.mocked(startAgentRun).mockClear();
  vi.mocked(autoPublish).mockClear();
  stored.gone.clear();
});

type V = { by?: string; body?: object; check?: QualityOverall | null; results?: object[] };
type Over = Partial<Prisma.ContentItemUncheckedCreateInput>;
/** A TEST post with these versions (agent-written and passed unless said), at `status`. */
async function post(status: ContentStatus, versions: V[], over: Over = {}) {
  const item = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: "TEST", channel: "FACEBOOK_POST", status, brief: {}, ...over } });
  for (const [n, v] of versions.entries()) {
    const check = v.check === undefined ? "PASS" : v.check;
    await prisma.contentVersion.create({
      data: {
        contentItemId: item.id, version: n + 1, createdBy: v.by ?? "agent", body: (v.body ?? words(`Draft ${n + 1}.`)) as Prisma.InputJsonValue,
        ...(check ? { checks: { create: { overall: check, results: (v.results ?? (check === "BLOCKER" ? BLOCKERS : [])) as Prisma.InputJsonValue } } } : {}),
      },
    });
  }
  return item.id;
}
const blockedPost = (over: Over = {}, v: V = {}) => post("DRAFT_REVIEW", [{ check: "BLOCKER", ...v }], over);
const product = (title: string, price: number, inStock = true) => prisma.product.create({ data: { workspaceId: ws, brandId: brand, source: "MANUAL", title, price, currency: "EUR", inStock } });

type State = {
  title?: string; code?: string; madeMain?: { status: string }; approvalBlockers: object[] | null; checkOptional: boolean; approvalValid: boolean; canMakeMain: boolean; mainVersions: object[];
  decisions: { verdict: string; version: number; current: boolean; by: string; carriedFrom: number | null; override: string[] | null }[];
  readiness: { blockers: { code: string }[] };
  productIssues: { kind: string; message: string; refuses: boolean; overridable: boolean }[];
};
const params = (id: string) => ({ params: Promise.resolve({ workspaceId: ws, brandId: brand, contentId: id }) });
const url = (id = "") => `http://x/api/v1/workspaces/${ws}/brands/${brand}/content${id && `/${id}`}`;
async function send(as: string, id: string, body: object): Promise<{ status: number; body: State }> {
  who.userId = users[as]!;
  const res = await act(new Request(url(id), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), params(id));
  return { status: res.status, body: (await res.json()) as State };
}
async function see(as: string, id: string) {
  who.userId = users[as]!;
  return (await (await view(new Request(url(id)), params(id))).json()) as State;
}
async function listed(as: string, id: string) {
  who.userId = users[as]!;
  const res = await list(new Request(`${url()}?id=${id}`), { params: Promise.resolve({ workspaceId: ws, brandId: brand }) });
  return ((await res.json()) as { items: { status: string; publishIssue: "FAILED" | "CHECK" | null; needsAttention: boolean; latest: { checkOptional: boolean; check: { overall: string } | null } }[] }).items[0]!;
}
const approve = (as: string, id: string, version: number, extra: object = {}) => send(as, id, { action: "decide", version, verdict: "APPROVED", seenScheduledFor: null, ...extra });
const anyway = (as: string, id: string, version: number, extra: object = {}) => approve(as, id, version, { override: true, note: "It is oak: the supplier confirmed it", ...extra });
const turnDown = (as: string, id: string, version: number, verdict: "CHANGES_REQUESTED" | "REJECTED", note: string) => send(as, id, { action: "decide", version, verdict, note });
const edit = (as: string, id: string, version: number, body: object) => send(as, id, { action: "edit", version, body });
const publish = (id: string, version: number, extra: object = {}) => send("boss", id, { action: "publish", version, connectionId: conn, runAt: new Date(Date.now() + DAY).toISOString(), ...extra });
const makeMain = (as: string, id: string, version: number, from: number) => send(as, id, { action: "makeMain", version, from });
const row = (id: string) => prisma.contentItem.findUniqueOrThrow({ where: { id }, include: { versions: { orderBy: { version: "desc" }, include: { checks: true } }, decisions: { orderBy: { createdAt: "desc" } } } });
const audits = (id: string, action: string) => prisma.auditEvent.findMany({ where: { entityId: id, action } });
/** The agents with the mock model's own answers; `during`: what happens while the model is answering. */
const ctx = (during: () => Promise<unknown> = async () => undefined, review: object[] = []) =>
  ({
    runId: "test-run", userId: users.editor, brand: { workspaceId: ws, brandId: brand, displayName: "B" }, log: vi.fn(async () => {}),
    ai: { generateObject: async (i: { schemaName: string; mock: unknown }) => { await during(); return i.schemaName === "quality_review" ? { results: review } : i.mock; } },
  }) as never;

describe("an agent's draft the quality check blocked", () => {
  it("is decidable and names its blockers, on a first version and on a later one", async () => {
    const id = await blockedPost();
    expect((await see("approver", id)).approvalBlockers).toEqual([{ check: "Product accuracy", note: "It is ash, not oak" }]);
    expect((await see("approver", await post("DRAFT_REVIEW", [{}, { check: "BLOCKER" }]))).approvalBlockers).toHaveLength(1);
    // Not checked yet, or seen by a client: nothing to decide here.
    expect((await see("approver", await post("DRAFT_REVIEW", [{ check: null }]))).approvalBlockers).toBeNull();
    expect((await see("client", id)).approvalBlockers).toBeNull();
  });

  it("approved anyway: a client reads that it was and past what, not the team's reason", async () => {
    const id = await blockedPost();
    expect((await anyway("boss", id, 1)).status).toBe(200);
    const last = async (as: string) => ((await see(as, id)) as unknown as { decisions: object[] }).decisions[0];
    expect(await last("editor")).toMatchObject({ verdict: "APPROVED", note: "It is oak: the supplier confirmed it", override: ["Product accuracy"] });
    expect(await last("client")).toMatchObject({ verdict: "APPROVED", note: null, override: ["Product accuracy"] });
  });

  it("is approved anyway with rules.approve and a reason: recorded, needing no more attention, and it can be scheduled", async () => {
    const id = await blockedPost();
    expect((await approve("boss", id, 1)).body.title).toBe("The quality check must pass before approval");
    expect((await anyway("boss", id, 1, { note: " " })).status).toBe(400);
    expect((await anyway("approver", id, 1)).status).toBe(403);
    expect((await row(id)).decisions).toHaveLength(0);

    const ok = await anyway("boss", id, 1);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.decisions[0]).toMatchObject({ verdict: "APPROVED", current: true, override: ["Product accuracy"] });
    expect(autoPublish).not.toHaveBeenCalled();
    expect((await row(id)).decisions[0]!.productOverride).toEqual({ productIds: [], states: {}, quality: ["Product accuracy"] });
    expect((await audits(id, "approval.quality_override"))[0]!.metadata).toMatchObject({ version: 1, blockers: ["Product accuracy"], note: "It is oak: the supplier confirmed it" });
    expect(await audits(id, "approval.product_override")).toHaveLength(0);
    const item = await listed("boss", id);
    expect(item).toMatchObject({ status: "APPROVED", needsAttention: false, latest: { check: { overall: "BLOCKER" } } });
    expect(isBlocked(item)).toBe(false);
    expect((await approvedExamples({ workspaceId: ws, brandId: brand }, "FACEBOOK_POST")).map((e) => e.itemId)).not.toContain(id);
    expect((await publish(id, 1)).status).toBe(200);
  });

  it("is sent back (the writer starts from the note) or rejected (the writer leaves it)", async () => {
    const back = await blockedPost();
    expect((await turnDown("approver", back, 1, "CHANGES_REQUESTED", "Say ash")).status).toBe(200);
    expect(startAgentRun).toHaveBeenCalledWith(expect.objectContaining({ agentKey: "creator", input: { itemId: back, decisionId: (await row(back)).decisions[0]!.id } }));
    // Sent back once: nothing more to decide until the rewrite.
    expect((await see("approver", back)).approvalBlockers).toBeNull();
    expect((await anyway("boss", back, 1)).body.title).toBe("This post isn't waiting for approval");

    const gone = await blockedPost();
    expect((await turnDown("approver", gone, 1, "REJECTED", " ")).status).toBe(400);
    expect((await turnDown("approver", gone, 1, "REJECTED", "Wrong product")).status).toBe(200);
    expect(isBlocked(await listed("boss", gone))).toBe(false);
    await expect(creatorAgent.run(ctx(), { itemId: gone })).rejects.toThrow(/Nothing to write/);
    expect((await row(gone)).versions).toHaveLength(1);
  });

  it("stays as it was for a client, a Studio reel, a story, and a draft not checked yet", async () => {
    const id = await blockedPost();
    const refused = "This post isn't waiting for approval";
    expect((await approve("client", id, 1)).body.title).toBe(refused);
    expect((await anyway("client", id, 1)).status).toBe(403);
    expect((await turnDown("client", id, 1, "CHANGES_REQUESTED", "n")).body.title).toBe(refused);
    expect((await turnDown("client", id, 1, "REJECTED", "n")).body.title).toBe(refused);
    expect((await anyway("boss", await blockedPost({ channel: "INSTAGRAM_REEL", studio: true }), 1)).body.title).toBe(refused);
    expect((await anyway("boss", await blockedPost({ channel: "INSTAGRAM_STORY" }), 1)).body.title).toBe(refused);
    expect((await anyway("boss", await post("DRAFT_REVIEW", [{ check: null }]), 1)).body.title).toBe(refused);
  });

  it("never lets out what the platform refuses, nor a price that is no longer true", async () => {
    const cases: [ContentChannel, object, RegExp][] = [
      ["THREADS_POST", words("a".repeat(501)), /500/],
      ["FACEBOOK_POST", words(" "), /caption is empty/],
      ["INSTAGRAM_POST", words("Oak.", { hashtags: ["#a", "#b", "#c", "#d", "#e", "#f"] }), /5 hashtags at most/],
      ["INSTAGRAM_POST", words("Oak. #a #b #c", { hashtags: ["#d", "#e", "#f"] }), /5 hashtags at most/],
      ["INSTAGRAM_POST", words("Oak.", { photoKeys: [key(1), key(2)] }), /more pictures/],
      ["PINTEREST_PIN", words("Oak.", { pinTitle: "t".repeat(101) }), /title/],
      ["PINTEREST_PIN", words("Oak.", { altText: "a".repeat(501) }), /alt text/i],
      ["INSTAGRAM_REEL", words("Oak."), /video/],
      ["YOUTUBE_VIDEO", words("Oak."), /YouTube/],
    ];
    for (const [channel, body, title] of cases) {
      const id = await blockedPost({ channel }, { body });
      const res = await anyway("boss", id, 1);
      expect(res.status, channel).toBeGreaterThanOrEqual(400);
      expect(res.body.title).toMatch(title);
      expect((await row(id)).decisions).toHaveLength(0);
    }
    const p = await product("Oak table", 200);
    const said = [{ check: "Product: Oak table", status: "pass", note: "", kind: "price", productId: p.id, field: "price", amount: 100 }, ...BLOCKERS];
    const priced = await blockedPost({}, { body: words("Oak table, 100 €.", { productIds: [p.id] }), results: said });
    expect((await anyway("boss", priced, 1)).body.title).toMatch(/price/i);
    // A picture Instagram won't take is left to scheduling, which refuses it.
    const png = await blockedPost({ channel: "INSTAGRAM_POST" }, { body: words("Oak.", { photoKeys: [`${ws}/${brand}/p.png`] }) });
    expect((await anyway("boss", png, 1)).status).toBe(200);
    expect((await publish(png, 1, { connectionId: ig })).body.title).toMatch(/JPEG/);
  });

  it("a decision made while the Creator rewrites stands: its draft is dropped", async () => {
    const decisions = [
      (id: string) => anyway("boss", id, 1),
      (id: string) => turnDown("approver", id, 1, "REJECTED", "No"),
      (id: string) => turnDown("approver", id, 1, "CHANGES_REQUESTED", "Say ash"),
    ];
    for (const decide of decisions) {
      const id = await blockedPost();
      let status = 0;
      await creatorAgent.run(ctx(async () => { if (!status) status = (await decide(id)).status; }), { itemId: id });
      expect(status).toBe(200);
      const now = await row(id);
      expect(now.versions).toHaveLength(1);
      expect(now.decisions).toHaveLength(1);
    }
  });

  it("two decisions at once: one is kept", async () => {
    const id = await blockedPost();
    const both = await Promise.all([anyway("boss", id, 1), turnDown("boss", id, 1, "REJECTED", "No")]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await row(id)).decisions).toHaveLength(1);
  });
});

describe("a person's draft", () => {
  it("waits for approval at once when the words changed, and is approved plainly; alt text alone goes back to the check", async () => {
    const id = await blockedPost();
    expect((await edit("editor", id, 1, words("Draft 1.", { altText: "A table" }))).status).toBe(200);
    expect(await listed("boss", id)).toMatchObject({ status: "DRAFT_REVIEW", latest: { checkOptional: false } });
    expect(startAgentRun).toHaveBeenCalledWith(expect.objectContaining({ agentKey: "quality", input: { itemId: id, version: 2 } }));
    vi.mocked(startAgentRun).mockClear();

    expect((await edit("editor", id, 2, words("My own words."))).status).toBe(200);
    expect(startAgentRun).not.toHaveBeenCalled();
    expect(autoPublish).not.toHaveBeenCalled();
    expect(await listed("boss", id)).toMatchObject({ status: "AWAITING_APPROVAL", latest: { checkOptional: true, check: null } });
    expect((await anyway("boss", id, 3)).body.title).toBe("There's nothing to approve anyway");
    const ok = await approve("approver", id, 3);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect((await publish(id, 3)).status).toBe(200);
  });

  it("has an optional check that is advice: once, when asked; the status stays and nobody rewrites the draft", async () => {
    const id = await post("AWAITING_APPROVAL", [{ by: users.editor, check: null }]);
    await expect(qualityAgent.run(ctx(), { itemId: id })).rejects.toThrow(/No new drafts/); // not asked for
    expect((await send("approver", id, { action: "rewrite", version: 1 })).status).toBe(403);
    expect((await send("editor", id, { action: "rewrite", version: 1 })).status).toBe(200);
    expect(startAgentRun).toHaveBeenCalledWith(expect.objectContaining({ agentKey: "quality", input: { itemId: id, version: 1 } }));
    await qualityAgent.run(ctx(undefined, [{ check: "Product accuracy", status: "blocker", note: "Ash", fix: "" }]), { itemId: id, version: 1 });
    const item = await listed("boss", id);
    expect(item).toMatchObject({ status: "AWAITING_APPROVAL", needsAttention: false, latest: { check: { overall: "BLOCKER" }, checkOptional: true } });
    expect(isBlocked(item)).toBe(false);
    expect((await see("boss", id)).approvalBlockers).toBeNull();
    await expect(creatorAgent.run(ctx(), { itemId: id })).rejects.toThrow(/Nothing to write/);
    expect((await send("editor", id, { action: "rewrite", version: 1 })).status).toBe(409);
    expect((await approve("approver", id, 1)).status).toBe(200);
  });

  it("approved while its check runs: the approval stands and the late result is dropped", async () => {
    const id = await post("AWAITING_APPROVAL", [{ by: users.editor, check: null }]);
    await qualityAgent.run(ctx(() => approve("approver", id, 1)), { itemId: id, version: 1 });
    const now = await row(id);
    expect(now.status).toBe("APPROVED");
    expect(now.versions[0]!.checks).toHaveLength(0);
  });

  it("left at review from before, blocked or unchecked: reads as waiting and is decidable; the next check run moves it on", async () => {
    for (const check of ["BLOCKER", null] as const) {
      const id = await post("DRAFT_REVIEW", [{}, { by: users.editor, body: words("Mine."), check }]);
      expect((await listed("boss", id)).status).toBe("AWAITING_APPROVAL");
      expect((await approve("approver", id, 2)).status).toBe(200);
    }
    const old = await post("DRAFT_REVIEW", [{ by: users.editor, check: null }]);
    const back = await post("DRAFT_REVIEW", [{ by: users.editor, check: null }]);
    await decided(back, 1, "CHANGES_REQUESTED");
    const agents = await blockedPost();
    // What Track, the tasks and the workflow's notices read.
    const standings = await draftStandings(prisma, [old, back, agents]);
    expect([old, back, agents].map((id) => standings.get(id))).toEqual([{ checkOptional: true, status: "AWAITING_APPROVAL" }, { checkOptional: true, status: "DRAFT_REVIEW" }, { checkOptional: false, status: "DRAFT_REVIEW" }]);
    await qualityAgent.run(ctx(), {}).catch(() => null);
    expect(await row(old)).toMatchObject({ status: "AWAITING_APPROVAL", versions: [{ checks: [] }] });
    expect((await row(back)).status).toBe("DRAFT_REVIEW");
  });

  it("sent back by an approver, the Creator rewrites it, and then it is an agent's draft", async () => {
    const id = await post("AWAITING_APPROVAL", [{ by: users.editor, check: null }]);
    expect((await turnDown("approver", id, 1, "CHANGES_REQUESTED", "Warmer")).status).toBe(200);
    expect((await listed("boss", id)).status).toBe("DRAFT_REVIEW");
    await creatorAgent.run(ctx(), { itemId: id });
    expect(await listed("boss", id)).toMatchObject({ status: "DRAFT_REVIEW", latest: { checkOptional: false, check: null } });
  });

  it("keeps the platform's limits and the own-draft rule", async () => {
    const long = await post("AWAITING_APPROVAL", [{ by: users.editor, check: null, body: words("a".repeat(501)) }], { channel: "THREADS_POST" });
    expect((await approve("approver", long, 1)).body.code).toBe("text.tooLong");
    const own = await post("AWAITING_APPROVAL", [{ by: users.boss, check: null }]);
    expect((await approve("boss", own, 1)).status).toBe(403);
  });

  it("an X post over 280 is saved, checked with a note, approved and posted by hand; over 5,000 stops", async () => {
    const draft = (caption: string) => ({ hook: "", caption, hashtags: [] as string[], slides: [], script: [], pinTitle: "", altText: "" });
    for (const n of [280, 281, 5000, 5001]) {
      // An agent's draft, so the check's blocker would stop it: 5,001 is stored by the hashtags going under the caption.
      const id = await post("DRAFT_REVIEW", [{ check: null, body: n > 5000 ? { ...draft("a".repeat(4995)), hashtags: ["#oak"] } : draft("a".repeat(n)) }], { channel: "X_POST" });
      await qualityAgent.run(ctx(), { itemId: id, version: 1 });
      const { status, versions } = await row(id);
      const length = (versions[0]!.checks[0]!.results as { check: string; status: string }[]).find((r) => r.check === "X length")?.status;
      expect([status, length], String(n)).toEqual(n > 5000 ? ["DRAFT_REVIEW", "blocker"] : ["AWAITING_APPROVAL", n > 280 ? "warn" : undefined]);
      if (n > 5000) {
        expect((await anyway("boss", id, 1)).body.code).toBe("text.tooLong");
        continue;
      }
      expect((await approve("approver", id, 1)).status, String(n)).toBe(200);
      expect((await send("boss", id, { action: "postedByHand" })).status, String(n)).toBe(200);
      expect((await row(id)).status).toBe("PUBLISHED");
    }
    // A person's edit past 280 is saved too, and one past 5,000 isn't.
    const id = await post("AWAITING_APPROVAL", [{ by: users.editor, check: null, body: draft("Oak.") }], { channel: "X_POST" });
    expect((await edit("editor", id, 1, draft("a".repeat(281)))).status).toBe(200);
    const over = await edit("editor", id, 2, draft("a".repeat(5001)));
    expect([over.status, (over.body as { detail?: string }).detail]).toEqual([400, "The text takes 5000 characters at most."]);
    expect((await row(id)).versions).toHaveLength(2);
  });

  it("the price it states is kept with the approval: a later change stops scheduling", async () => {
    const p = await product("Walnut shelf", 120);
    const id = await post("AWAITING_APPROVAL", [{ by: users.editor, check: null, body: words("Walnut shelf at 120 €.", { productIds: [p.id] }) }]);
    const ok = await approve("approver", id, 1);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.decisions[0]!.override).toBeNull();
    await prisma.product.update({ where: { id: p.id }, data: { price: 150 } });
    expect((await publish(id, 1)).status).toBe(409);
    await prisma.product.update({ where: { id: p.id }, data: { price: 120 } });
    expect((await publish(id, 1)).status).toBe(200);
  });

  it("with a sold-out product still needs an approval anyway", async () => {
    const p = await product("Sold-out lamp", 20, false);
    const id = await post("AWAITING_APPROVAL", [{ by: users.editor, check: null, body: words("The lamp.", { productIds: [p.id] }) }]);
    expect((await approve("boss", id, 1)).status).toBe(409);
    expect((await anyway("boss", id, 1)).status).toBe(200);
  });
});

describe("what a person's text says about prices and offers", () => {
  const offer = (name: string, discountPercent: number, over: object = {}) =>
    prisma.campaign.create({ data: { workspaceId: ws, brandId: brand, name, startsAt: new Date(Date.now() - DAY), endsAt: new Date(Date.now() + 30 * DAY), productIds: ["none"], categories: [], offer: `${discountPercent} % off`, discountPercent, ...over } });
  /** An agent's v1, then v2 with the words of a person, saved as they save it. */
  async function written(caption: string, over: Over = {}, extra: object = {}) {
    const id = await post("AWAITING_APPROVAL", [{}], over);
    const res = await edit("editor", id, 1, words(caption, extra));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return id;
  }
  const stored = async (id: string) => (await row(id)).versions[0]!.body as Record<string, unknown>;

  it("a price that changed between writing and approval refuses it, also after a new alt text and an optional check", async () => {
    const p = await product("Elm shelf", 10);
    const id = await written("Elm shelf, 10 €.", {}, { productIds: [p.id] });
    await prisma.product.update({ where: { id: p.id }, data: { price: 12 } });
    const dead = /no longer a price of Elm shelf/;
    expect((await approve("approver", id, 2)).body.title).toMatch(dead);
    expect((await see("boss", id)).productIssues).toEqual([expect.objectContaining({ kind: "price", refuses: true, message: expect.stringMatching(dead) })]);
    expect((await edit("editor", id, 2, words("Elm shelf, 10 €.", { productIds: [p.id], altText: "A shelf" }))).status).toBe(200);
    expect((await approve("approver", id, 3)).body.title).toMatch(dead);
    await qualityAgent.run(ctx(), { itemId: id, version: 3 });
    expect((await approve("approver", id, 3)).body.title).toMatch(dead);
    // Sent back, the agent's next draft is still held to it.
    expect((await turnDown("approver", id, 3, "CHANGES_REQUESTED", "Shorter")).status).toBe(200);
    const v4 = await prisma.contentVersion.create({ data: { contentItemId: id, version: 4, createdBy: "agent", body: words("Elm shelf for 10 €.", { productIds: [p.id] }) } });
    await qualityAgent.run(ctx(), { itemId: id, version: 4 });
    expect(await prisma.qualityCheck.findFirst({ where: { contentVersionId: v4.id } })).toMatchObject({ overall: "BLOCKER" });
    // The right price is a plain approval.
    expect((await edit("editor", id, 4, words("Elm shelf, 12 €.", { productIds: [p.id] }))).status).toBe(200);
    expect((await approve("approver", id, 5)).status).toBe(200);
  });

  it("an offer withdrawn or changed between writing and approval refuses it", async () => {
    for (const [data, why] of [[{ archivedAt: new Date() }, /withdrawn/], [{ discountPercent: 10, offer: "10 % off" }, /changed/]] as const) {
      const c = await offer("Oak days", 20);
      const id = await written("-20 % on oak.", { campaignId: c.id });
      await prisma.campaign.update({ where: { id: c.id }, data });
      expect((await approve("approver", id, 2)).body.title).toMatch(why);
    }
    const c = await offer("Oak days", 20);
    expect((await approve("approver", await written("-20 % on oak.", { campaignId: c.id }), 2)).status).toBe(200);
  });

  it("a changed offer isn't forgotten by a second approval, nor by a version with only another alt text", async () => {
    const lamp = await product("Brass lamp", 20);
    const c = await offer("Winter", 20);
    const id = await written("Our winter offer.", { campaignId: c.id }, { productIds: [lamp.id] });
    expect((await approve("approver", id, 2)).status).toBe(200);
    await prisma.product.update({ where: { id: lamp.id }, data: { inStock: false } });
    await prisma.campaign.update({ where: { id: c.id }, data: { discountPercent: 10, offer: "10 % off" } });
    expect((await anyway("boss", id, 2)).body.title).toMatch(/changed/);
    await prisma.product.update({ where: { id: lamp.id }, data: { inStock: true } });
    expect((await edit("editor", id, 2, words("Our winter offer.", { productIds: [lamp.id], altText: "A lamp" }))).status).toBe(200);
    expect((await approve("approver", id, 3)).body.title).toMatch(/changed/);
    // New words are written on the offer as it is now.
    expect((await edit("editor", id, 3, words("Our winter offer: -10 %.", { productIds: [lamp.id] }))).status).toBe(200);
    expect((await approve("approver", id, 4)).status).toBe(200);
  });

  it("a discount with no offer behind it is refused for everyone, also approved anyway", async () => {
    const mine = await written("-50 % today.");
    const agents = await blockedPost({}, { body: words("-50 % today.") });
    for (const [id, version] of [[mine, 2], [agents, 1]] as const) {
      expect((await anyway("boss", id, version)).status).toBeGreaterThanOrEqual(400);
      expect((await row(id)).decisions).toHaveLength(0);
      expect((await see("boss", id)).productIssues).toEqual([{ kind: "text", message: "-50 % isn't in an offer linked to this post: remove it", refuses: true, overridable: false }]);
    }
    expect((await approve("approver", mine, 2)).body.title).toMatch(/-50 %/);
    expect((await anyway("boss", agents, 1)).body.title).toMatch(/-50 %/);
  });

  it("an offer that has ended can still be approved anyway with a note", async () => {
    const c = await offer("Last days", 20, { endsAt: new Date(Date.now() - 3_600_000) });
    const id = await written("-20 % on oak.", { campaignId: c.id });
    expect((await approve("boss", id, 2)).body.title).toMatch(/Approve anyway/);
    expect((await see("boss", id)).productIssues).toMatchObject([{ kind: "offer", refuses: true, overridable: true }]);
    expect((await anyway("boss", id, 2)).status).toBe(200);
  });

  it("ordinary percentages aren't discounts", async () => {
    for (const caption of ["100 % bois massif.", "50 % chêne, 50 % acacia."]) {
      const id = await written(caption);
      expect((await see("boss", id)).productIssues).toEqual([]);
      expect((await approve("approver", id, 2)).status, caption).toBe(200);
      expect((await anyway("boss", await blockedPost({}, { body: words(caption) }), 1)).status, caption).toBe(200);
    }
  });

  it("the offer is looked up in the save's own transaction, without a second connection", async () => {
    const found = await prisma.$transaction(async (tx) => {
      // Not committed: only this transaction can see it. The earliest end wins among whole-shop offers.
      const c = await tx.campaign.create({ data: { workspaceId: ws, brandId: brand, name: "Inside", startsAt: new Date(Date.now() - DAY), endsAt: new Date(Date.now() + 3_600_000), productIds: [], categories: [], offer: "35 % off", discountPercent: 35 } });
      const id = await offerStated({ workspaceId: ws, brandId: brand }, "-35 %", [], new Date(), tx);
      await tx.campaign.delete({ where: { id: c.id } });
      return id === c.id;
    });
    expect(found).toBe(true);
  });

  it("a price that matches no linked product is shown and doesn't refuse", async () => {
    const p = await product("Ash stool", 30);
    const id = await written("Ash stool. Delivery from 99 €.", {}, { productIds: [p.id] });
    expect((await see("boss", id)).productIssues).toEqual([{ kind: "text", message: expect.stringMatching(/99 € isn't a price of a linked product/), refuses: false, overridable: false }]);
    expect((await approve("approver", id, 2)).status).toBe(200);
  });

  it("a draft saved before its prices and offer were kept asks for the check when it has any", async () => {
    const p = await product("Pine bench", 40);
    const c = await offer("Pine", 20);
    const old = (caption: string, over: Over = {}) => post("AWAITING_APPROVAL", [{ by: users.editor, check: null, body: words(caption, { productIds: [p.id] }) }], over);
    for (const id of [await old("Pine bench, 35 €."), await old("Pine days.", { campaignId: c.id })]) {
      expect((await approve("approver", id, 1)).body.title).toMatch(/Run the quality check/);
      await qualityAgent.run(ctx(), { itemId: id, version: 1 });
      expect((await approve("approver", id, 1)).status).toBe(200);
    }
    expect((await approve("approver", await old("Pine bench, 40 €."), 1)).status).toBe(200);
  });

  it("what was kept never counts as a change and never leaves as post text", async () => {
    const p = await product("Teak tray", 15);
    const id = await written("Teak tray, 15 €.", {}, { productIds: [p.id] });
    expect((await stored(id)).said).toHaveLength(1);
    await prisma.product.update({ where: { id: p.id }, data: { price: 16 } });
    expect((await edit("editor", id, 2, words("Teak tray, 15 €.", { productIds: [p.id] }))).body.title).toBe("Nothing changed");
    const item = (await listed("boss", id)) as unknown as { latest: { body: object } };
    expect(item.latest.body).toMatchObject({ caption: "Teak tray, 15 €." });
    expect(item.latest.body).not.toHaveProperty("said");
    expect(JSON.stringify(await see("boss", id))).not.toContain('"said"');
    // An agent's words with another picture are the check's to judge: nothing is kept with them.
    const agents = await post("AWAITING_APPROVAL", [{}]);
    await edit("editor", agents, 1, words("Draft 1.", { altText: "New" }));
    expect(await stored(agents)).not.toHaveProperty("said");
  });

  it("a written post stating a live offer's discount is linked to that offer", async () => {
    const c = await offer("Whole shop", 25, { productIds: [] });
    who.userId = users.editor!;
    const made = async (text: string) => {
      const res = await create(new Request(url(), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ channel: "FACEBOOK_POST", text, photoKeys: [] }) }), { params: Promise.resolve({ workspaceId: ws, brandId: brand }) });
      expect(res.status).toBe(201);
      return row(((await res.json()) as { id: string }).id);
    };
    const linked = await made("-25 % on everything.");
    expect(linked.campaignId).toBe(c.id);
    expect((await made("-60 % on everything.")).campaignId).toBeNull();
    expect((await made("Hello.")).campaignId).toBeNull();
    expect((await approve("approver", linked.id, 1)).status).toBe(200);
    await prisma.campaign.update({ where: { id: c.id }, data: { archivedAt: new Date() } });
    expect((await publish(linked.id, 1)).body.title).toMatch(/withdrawn/);
  });
});

describe("a person's drafts stored at review from before the check became optional", () => {
  it("the daily sweep moves them to approval once, and nothing else, without a notice", async () => {
    const mine = await post("DRAFT_REVIEW", [{}, { by: users.editor, body: words("Mine."), check: "BLOCKER" }]);
    const back = await post("DRAFT_REVIEW", [{ by: users.editor, check: null }]);
    await decided(back, 1, "CHANGES_REQUESTED");
    const others = [back, await blockedPost(), await post("DRAFT_REVIEW", [{}, { by: users.editor, body: words("Draft 1.", { altText: "x" }) }]), await post("DRAFT_REVIEW", [{ by: users.editor }], { channel: "INSTAGRAM_REEL", studio: true })];
    const notices = await prisma.notification.count();
    expect(await settlePersonDrafts()).toBeGreaterThanOrEqual(1);
    expect((await row(mine)).status).toBe("AWAITING_APPROVAL");
    for (const id of others) expect((await row(id)).status).toBe("DRAFT_REVIEW");
    expect(await settlePersonDrafts()).toBe(0);
    expect(await prisma.notification.count()).toBe(notices);
  });
});

async function decided(id: string, version: number, verdict: "APPROVED" | "CHANGES_REQUESTED" | "REJECTED", scheduledFor: Date | null = null, over: object = {}) {
  const item = await prisma.contentItem.findUniqueOrThrow({ where: { id } });
  const v = await prisma.contentVersion.findFirstOrThrow({ where: { contentItemId: id, version } });
  await prisma.approvalDecision.create({ data: { workspaceId: ws, brandId: brand, contentItemId: id, contentVersionId: v.id, verdict, userId: users.boss!, packageHash: packageHash(item, v), scheduledFor, ...over } });
}
const PLANNED = new Date(Date.now() + 5 * DAY);
/** v1 approved by `boss` for the planned date, then v2 by an agent, blocked. */
async function replaced(o: { v1?: V; status?: ContentStatus; scheduledFor?: Date | null; approvedFor?: Date | null; decision?: object } = {}, over: Over = {}) {
  const id = await post(o.status ?? "DRAFT_REVIEW", [o.v1 ?? {}, { check: "BLOCKER" }], { scheduledFor: o.scheduledFor === undefined ? PLANNED : o.scheduledFor, ...over });
  await decided(id, 1, "APPROVED", o.approvedFor === undefined ? PLANNED : o.approvedFor, o.decision);
  return id;
}

describe("making an older version the main one", () => {
  it("takes v1 back as v3 with its exact body, check and approval; nothing is booked; the person schedules", async () => {
    const id = await replaced();
    expect((await see("editor", id)).canMakeMain).toBe(true);
    const res = await makeMain("editor", id, 2, 1);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.madeMain).toEqual({ version: 3, from: 1, status: "APPROVED", approvalKept: true });
    expect(res.body.approvalValid).toBe(true);
    const choice = { by: "editor", version: 3, from: 1, replaced: 2, at: expect.any(String), approvalKept: true };
    expect(res.body.mainVersions).toEqual([choice]);
    expect(res.body.decisions.map((d) => [d.version, d.current, d.carriedFrom, d.by, d.override])).toEqual([[3, true, 1, "boss", null], [1, false, null, "boss", null]]);
    const now = await row(id);
    expect(now.status).toBe("APPROVED");
    expect(now.versions.map((v) => v.version)).toEqual([3, 2, 1]);
    expect(now.versions[0]).toMatchObject({ createdBy: "agent", body: now.versions[2]!.body, checks: [{ overall: "PASS" }] });
    expect(autoPublish).not.toHaveBeenCalled();
    expect(startAgentRun).not.toHaveBeenCalled();
    expect(await prisma.publicationAttempt.count({ where: { contentItemId: id } })).toBe(0);
    expect(await audits(id, "content.version.main")).toMatchObject([{ actorUserId: users.editor, metadata: { version: 3, from: 1, replaced: 2, approvalKept: true } }]);
    // No approval is logged in the approver's name: they decided on v1.
    expect(await audits(id, "content.approved")).toHaveLength(0);
    expect((await postTimeline({ workspaceId: ws, brandId: brand }, id, false)).mainVersions).toEqual([choice]);
    who.userId = users.editor!;
    expect(await (await preview(new Request(`${url(id)}/preview`), params(id))).json()).toMatchObject({ canMakeMain: true, versions: [{ version: 3, state: "approvedCurrent", from: 1 }, { version: 2, from: null }, { version: 1, from: null }] });
    expect((await publish(id, 3)).status).toBe(200);
    // Booked now: no other version until it is cancelled.
    expect((await makeMain("editor", id, 3, 2)).body.code).toBe("main.notNow");
    expect((await see("editor", id)).canMakeMain).toBe(false);
  });

  it("any later send-back or rejection, also of another version, asks for a fresh approval", async () => {
    for (const verdict of ["REJECTED", "CHANGES_REQUESTED"] as const) {
      const id = await replaced({ status: verdict === "REJECTED" ? "REJECTED" : "DRAFT_REVIEW" });
      await decided(id, 2, verdict);
      expect((await makeMain("editor", id, 2, 1)).body.madeMain).toEqual({ version: 3, from: 1, status: "AWAITING_APPROVAL", approvalKept: false });
    }
  });

  it("is held to the prices and the offer v1 was written on, not to today's", async () => {
    const p = await product("Cedar box", 10);
    const c = await prisma.campaign.create({ data: { workspaceId: ws, brandId: brand, name: "Cedar", startsAt: new Date(Date.now() - DAY), endsAt: new Date(Date.now() + 30 * DAY), productIds: [], categories: [], offer: "20 % off", discountPercent: 20 } });
    const body = words("Cedar box, 10 €.", { productIds: [p.id] });
    const price = { check: "Product: Cedar box", status: "pass", note: "", kind: "price", productId: p.id, field: "price", amount: 10 };
    const terms = { check: "Offer", status: "pass", note: "", kind: "offer", campaignId: c.id, terms: { offer: "20 % off", discountPercent: 20, code: null, startsAt: c.startsAt.toISOString(), endsAt: c.endsAt!.toISOString(), productIds: [], categories: [], state: "live" } };
    const said = { productIds: [], states: {}, anyway: false, said: [price] };
    const ways = (): [string, Parameters<typeof replaced>[0]][] => [
      ["the check's rows", { v1: { body, results: [price, terms] } }],
      ["the version's own rows", { v1: { by: users.editor, check: null, body: { ...body, said: [price, terms] } } }],
      ["the approval's rows", { v1: { by: users.editor, check: null, body }, decision: { productOverride: said } }],
    ];
    const before = await Promise.all(ways().map(async ([why, o]) => [why, await replaced(o, { campaignId: why.startsWith("the approval") ? null : c.id })] as const));
    const fine = await Promise.all(ways().map(async ([why, o]) => [why, await replaced(o, { campaignId: why.startsWith("the approval") ? null : c.id })] as const));
    for (const [why, id] of fine) expect((await makeMain("editor", id, 2, 1)).body.madeMain, why).toMatchObject({ approvalKept: true });
    await prisma.product.update({ where: { id: p.id }, data: { price: 12 } });
    for (const [why, id] of before) {
      expect((await makeMain("editor", id, 2, 1)).body.madeMain, why).toMatchObject({ status: "AWAITING_APPROVAL", approvalKept: false });
      expect((await approve("approver", id, 3, { seenScheduledFor: PLANNED.toISOString() })).body.title, why).toMatch(/no longer a price of Cedar box/);
    }
    await prisma.product.update({ where: { id: p.id }, data: { price: 10 } });
    await prisma.campaign.update({ where: { id: c.id }, data: { discountPercent: 10, offer: "10 % off" } });
    for (const [why, o] of ways().slice(0, 2)) {
      const id = await replaced(o, { campaignId: c.id });
      expect((await makeMain("editor", id, 2, 1)).body.madeMain, why).toMatchObject({ approvalKept: false });
      expect((await approve("approver", id, 3, { seenScheduledFor: PLANNED.toISOString() })).body.title, why).toMatch(/changed/);
    }
  });

  it("keeps what v1's approval overrode and who gave it, and never publishes by itself", async () => {
    const p = await product("Sold-out vase", 20, false);
    const productOverride = { productIds: [p.id], states: { [p.id]: "out" }, quality: ["Product accuracy"] };
    const id = await replaced({ v1: { check: "BLOCKER", body: words("Vase.", { productIds: [p.id] }) }, decision: { productOverride, byClient: true, note: "Back on Monday" } });
    expect((await makeMain("editor", id, 2, 1)).body.madeMain).toMatchObject({ status: "APPROVED", approvalKept: true });
    const now = await row(id);
    const [copy, first] = now.decisions;
    expect(copy).toMatchObject({ byClient: true, note: "Back on Monday", userId: first!.userId, productOverride: { ...productOverride, carried: { decisionId: first!.id, from: 1 } } });
    expect(copy!.packageHash).toBe(packageHash(now, now.versions[0]!));
    expect(copy!.packageHash).not.toBe(first!.packageHash);
    expect(first!.productOverride).toEqual(productOverride);
    expect(autoPublish).not.toHaveBeenCalled();
  });

  it("asks for a fresh approval where v1's wouldn't hold", async () => {
    const date = new Date(Date.now() + 5 * DAY);
    const gone = await product("Stool", 20, false);
    const sentBackLater = await replaced();
    await decided(sentBackLater, 1, "CHANGES_REQUESTED");
    const rejectedLater = await replaced();
    await decided(rejectedLater, 1, "REJECTED");
    stored.gone.add(key("gone"));
    const cases: [string, string][] = [
      ["no date recorded when approved", await replaced({ approvedFor: null })],
      ["no date recorded, and none planned", await replaced({ scheduledFor: null, approvedFor: null })],
      ["another date when approved", await replaced({ scheduledFor: date, approvedFor: new Date(date.getTime() + 3_600_000) })],
      ["sold out", await replaced({ v1: { body: words("Stool.", { productIds: [gone.id] }) } })],
      ["its picture is gone", await replaced({ v1: { body: words("Gone.", { photoKeys: [key("gone")] }) } })],
      ["sent back later", sentBackLater],
      ["rejected later", rejectedLater],
    ];
    for (const [why, id] of cases) {
      const { body } = await makeMain("editor", id, 2, 1);
      expect(body.madeMain, why).toEqual({ version: 3, from: 1, status: "AWAITING_APPROVAL", approvalKept: false });
      expect(body.approvalValid, why).toBe(false);
    }
    expect((await makeMain("editor", await replaced({ scheduledFor: date, approvedFor: date }), 2, 1)).body.madeMain).toMatchObject({ approvalKept: true });
  });

  it("a copy turned down later doesn't leave v1's approval to be taken again", async () => {
    const id = await replaced();
    await makeMain("editor", id, 2, 1);
    expect((await turnDown("boss", id, 3, "CHANGES_REQUESTED", "Not any more")).status).toBe(200);
    expect((await edit("editor", id, 3, words("Newer."))).status).toBe(200);
    expect((await makeMain("editor", id, 4, 1)).body.madeMain).toMatchObject({ approvalKept: false });
  });

  it("an agent's blocked version is blocked again and the Creator leaves the choice alone; an unchecked one is checked", async () => {
    const mine = { by: users.editor, check: null, body: words("Mine.") };
    const id = await post("AWAITING_APPROVAL", [{ check: "BLOCKER" }, mine]);
    expect((await makeMain("editor", id, 2, 1)).body).toMatchObject({ madeMain: { status: "DRAFT_REVIEW", approvalKept: false }, checkOptional: false });
    expect((await approve("boss", id, 3)).body.title).toBe("The quality check must pass before approval");
    expect((await see("boss", id)).approvalBlockers).toHaveLength(1);
    expect((await listed("boss", id)).needsAttention).toBe(true);
    await creatorAgent.run(ctx(), {}).catch(() => null);
    expect((await row(id)).versions).toHaveLength(3);

    vi.mocked(startAgentRun).mockClear();
    const fresh = await post("AWAITING_APPROVAL", [{ check: null }, mine]);
    expect((await makeMain("editor", fresh, 2, 1)).body.madeMain).toMatchObject({ status: "DRAFT_REVIEW" });
    expect(startAgentRun).toHaveBeenCalledWith(expect.objectContaining({ agentKey: "quality", input: { itemId: fresh, version: 3 } }));
  });

  it("a person's version stays theirs: waiting for approval with no check, and its writer still can't approve it", async () => {
    const id = await post("DRAFT_REVIEW", [{ by: users.boss, check: null, body: words("Mine.") }, {}]);
    expect((await makeMain("editor", id, 2, 1)).body).toMatchObject({ madeMain: { status: "AWAITING_APPROVAL" }, checkOptional: true });
    expect((await approve("boss", id, 3)).status).toBe(403);
    expect((await approve("approver", id, 3)).status).toBe(200);
  });

  it("two people at once: the first choice stands, the second is told", async () => {
    const id = await post("AWAITING_APPROVAL", [{}, {}, {}]);
    const both = await Promise.all([makeMain("editor", id, 3, 1), makeMain("editor", id, 3, 2)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(both.find((r) => r.status === 409)!.body.code).toBe("draft.changed");
    expect((await row(id)).versions).toHaveLength(4);
  });

  it("refuses a client, someone who can't edit, the main version itself, an unknown one, Studio reels, stories and posts that are out", async () => {
    const id = await replaced();
    expect((await makeMain("client", id, 2, 1)).body.code).toBe("main.client");
    expect((await see("client", id)).canMakeMain).toBe(false);
    expect((await makeMain("approver", id, 2, 1)).status).toBe(403);
    expect((await see("approver", id)).canMakeMain).toBe(false);
    expect((await makeMain("editor", id, 2, 2)).body.code).toBe("main.already");
    expect((await makeMain("editor", id, 2, 9)).body.code).toBe("main.noVersion");
    expect((await makeMain("editor", await post("AWAITING_APPROVAL", [{}, {}], { channel: "INSTAGRAM_REEL", studio: true }), 2, 1)).body.code).toBe("main.notHere");
    expect((await makeMain("editor", await post("AWAITING_APPROVAL", [{}, {}], { channel: "INSTAGRAM_STORY" }), 2, 1)).body.code).toBe("main.notHere");
    expect((await makeMain("editor", await post("PUBLISHED", [{}, {}]), 2, 1)).body.code).toBe("main.notNow");
    // Maybe already posted: another version approved beside it could go out twice.
    const unsure = await replaced({ status: "APPROVED" });
    await prisma.publicationAttempt.create({ data: { workspaceId: ws, brandId: brand, contentItemId: unsure, contentVersionId: (await row(unsure)).versions[0]!.id, packageHash: "h", connectionId: conn, provider: "META", target: {}, status: "PENDING_VERIFY", runAt: new Date(), createdByUserId: users.boss! } });
    expect((await makeMain("editor", unsure, 2, 1)).body.code).toBe("main.notNow");
    expect((await row(id)).versions).toHaveLength(2);
  });
});
