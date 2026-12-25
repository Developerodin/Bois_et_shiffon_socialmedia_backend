import type { ContentStatus, Prisma } from "@prisma/client";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "", start: vi.fn(async () => ({ id: "run" })), limits: new Set<string>(), between: null as null | (() => Promise<void>) }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));
vi.mock("@/server/storage/media", async (orig) => ({
  ...(await orig<object>()),
  signedMediaUrl: vi.fn(async (k: string) => `https://signed.example/${k}`), mediaExists: vi.fn(async () => true), mediaSize: vi.fn(async () => 1000),
}));
vi.mock("@/server/agents/engine", async (orig) => ({ ...(await orig<object>()), startAgentRun: who.start }));
vi.mock("@/server/jobs/runner", async (orig) => ({ ...(await orig<object>()), kickRunner: vi.fn(), kickIfDue: vi.fn(async () => {}) }));
// Runs once the decision has read the post under its lock.
vi.mock("@/server/content/draft-author", async (orig) => {
  const real = await orig<typeof import("@/server/content/draft-author")>();
  return { ...real, draftStanding: async (...a: Parameters<typeof real.draftStanding>) => {
    if (a[0] !== prisma) await who.between?.();
    return real.draftStanding(...a);
  } };
});
// A limit named here is used up; the others never are.
vi.mock("@/server/auth/rate-limit", async (orig) => ({ ...(await orig<object>()), hitRateLimit: vi.fn(async (key: string) => ({ allowed: ![...who.limits].some((l) => key.startsWith(l)), retryAfterSec: 60 })) }));

import { GET as view, POST as act } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/[contentId]/route";
import { GET as list } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/route";
import { GET as preview } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/[contentId]/preview/route";
import { GET as timeline } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/[contentId]/timeline/route";
import { encryptCredentials } from "@/server/crypto/credentials";
import { prisma } from "@/server/db/prisma";
import { PUBLISHERS } from "@/server/integrations/publishers";
import { executePublication, onPublishJobLost, packageHash, releaseState, schedulePublication } from "@/server/services/publishing";
import { addMember, settingsWorkspace } from "./settings-helpers";

/** An approved or scheduled post sent back by the team or a client, through the real routes. Nothing reaches a platform. */
let w: Awaited<ReturnType<typeof settingsWorkspace>>;
let brand = "", conn = "", seq = 0;
const scope = () => ({ workspaceId: w.ws, brandId: brand });
const PEOPLE = {
  writer: ["brand.read", "content.create"],
  approver: ["brand.read", "content.approve"],
  second: ["brand.read", "content.approve", "rules.approve"],
  publisher: ["brand.read", "publish.execute"],
  client: ["brand.read", "content.approve", "content.approveAsClient"],
  client2: ["brand.read", "content.approve", "content.approveAsClient"],
} as const;
type Who = keyof typeof PEOPLE;
const u = {} as Record<Who, string>;
const DAY = 86_400_000;
const at = (days = 9) => new Date(Math.floor(Date.now() / 60_000) * 60_000 + days * DAY);

const account = (provider: "META" | "INSTAGRAM", name: string) =>
  prisma.integrationConnection.create({ data: { ...scope(), provider, externalAccountId: `${name}${++seq}`, displayName: name, status: "ACTIVE", scopes: [], connectedByUserId: u.publisher, encryptedCredentials: encryptCredentials({ accessToken: "t" }, 1), credentialKeyVersion: 1 } }).then((c) => c.id);

beforeAll(async () => {
  vi.stubEnv("CREDENTIALS_ENCRYPTION_KEY", Buffer.alloc(32, 9).toString("base64"));
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("no network in tests"); }));
  w = await settingsWorkspace("w-send-back");
  await prisma.user.update({ where: { id: w.owner.id }, data: { status: "DISABLED" } }); // else told about everything
});
beforeEach(async () => {
  who.limits.clear();
  who.start.mockClear();
  brand = (await prisma.brand.create({ data: { workspaceId: w.ws, slug: `b${++seq}`, displayName: "Oak" } })).id;
  for (const [name, permissions] of Object.entries(PEOPLE)) {
    const { user } = await addMember(w.ws, w.roles, `${name}-${++seq}@back.test`, "member", name);
    const role = await prisma.role.create({ data: { workspaceId: w.ws, slug: `r${++seq}`, name: `R${seq}`, scope: "PROJECT", permissions: [...permissions] } });
    await prisma.brandMember.create({ data: { ...scope(), userId: user.id, roleId: role.id } });
    u[name as Who] = user.id;
  }
  conn = await account("META", "Page");
});

const words = (caption = "Oak.") => ({ hook: "", caption, hashtags: [], slides: [], script: [], pinTitle: "", altText: "", photoKeys: [`${w.ws}/${brand}/oak.jpg`], productIds: [] as string[] });
/** A person's post at `status`, its approval by `by`. */
async function post(status: ContentStatus, by: Who = "second", o: Partial<Prisma.ContentItemUncheckedCreateInput> = {}) {
  const item = await prisma.contentItem.create({ data: { ...scope(), title: "Oak table", channel: "FACEBOOK_POST", status, brief: {}, ...o } });
  const v = await prisma.contentVersion.create({ data: { contentItemId: item.id, version: 1, createdBy: u.writer, body: words() } });
  if (status !== "AWAITING_APPROVAL") await prisma.approvalDecision.create({ data: { ...scope(), contentItemId: item.id, contentVersionId: v.id, verdict: "APPROVED", userId: u[by], byClient: by.startsWith("client"), packageHash: packageHash(item, v) } });
  return item.id;
}
async function booked(by: Who = "second", runAt = at(), connectionId = conn, o: Parameters<typeof post>[2] = {}) {
  const id = await post("APPROVED", by, o);
  const a = await schedulePublication({ ...scope(), userId: u.publisher, itemId: id, version: 1, connectionId, runAt });
  return { id, attemptId: a.id };
}
type Answer = { status: number; body: { title?: string; code?: string; sentBack?: string; sendBack?: { from: string; client: boolean } | null } };
const params = (id: string) => ({ params: Promise.resolve({ ...scope(), contentId: id }) });
async function send(as: Who, id: string, body: object): Promise<Answer> {
  who.userId = u[as];
  const res = await act(new Request("http://x", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), params(id));
  return { status: res.status, body: (await res.json()) as Answer["body"] };
}
const see = async (as: Who, id: string) => {
  who.userId = u[as];
  return ((await (await view(new Request("http://x"), params(id))).json()) as Answer["body"]).sendBack;
};
const back = (as: Who, id: string, o: object = {}) => send(as, id, { action: "decide", version: 1, verdict: "CHANGES_REQUESTED", note: "It seats eight", cancelSchedule: true, ...o });
const row = (id: string) => prisma.contentItem.findUniqueOrThrow({ where: { id }, include: { publications: { orderBy: { createdAt: "asc" } }, decisions: { orderBy: { createdAt: "desc" } } } });
const told = async () => (await prisma.notification.findMany({ where: { brandId: brand, data: { path: ["event"], equals: "changes" } } })).map((n) => Object.keys(u).find((k) => u[k as Who] === n.userId)).sort();

describe("a scheduled post", () => {
  it("sent back: the booking and its job are gone, the post is a draft with its date, and both steps are on record", async () => {
    const { id, attemptId } = await booked();
    const before = (await row(id)).scheduledFor;
    const res = await back("approver", id);
    expect(res).toMatchObject({ status: 200, body: { sentBack: "rewriting", sendBack: null } });
    const now = await row(id);
    expect(now).toMatchObject({ status: "DRAFT_REVIEW", scheduledFor: before, publications: [{ status: "CANCELLED" }] });
    expect(now.decisions[0]).toMatchObject({ verdict: "CHANGES_REQUESTED", note: "It seats eight", byClient: false });
    expect(await prisma.job.findUnique({ where: { idempotencyKey: `publish:${attemptId}` } })).toMatchObject({ status: "COMPLETED", lastError: "Cancelled" });
    expect(await prisma.auditEvent.count({ where: { entityId: attemptId, action: "content.publish.cancel", actorUserId: u.approver } })).toBe(1);
    expect(await prisma.auditEvent.count({ where: { entityId: id, action: "content.changes_requested" } })).toBe(1);
    expect(who.start).toHaveBeenCalledWith(expect.objectContaining({ agentKey: "creator" }));
    await executePublication({ attemptId });
    expect((await row(id)).publications[0]!.status).toBe("CANCELLED");
  });

  it("without saying it comes off the schedule: refused with a code, nothing changed; another verdict never may", async () => {
    const { id } = await booked();
    expect(await back("approver", id, { cancelSchedule: undefined })).toMatchObject({ status: 409, body: { code: "approval.scheduled" } });
    for (const as of ["second", "client"] as const) {
      for (const o of [{ verdict: "REJECTED" }, { verdict: "APPROVED", seenScheduledFor: null }, { verdict: "APPROVED", override: true, seenScheduledFor: null }]) expect((await back(as, id, o)).status).toBe(400);
    }
    expect((await back("approver", id, { note: " " })).status).toBe(400);
    expect((await send("writer", id, { action: "decide", version: 1, verdict: "CHANGES_REQUESTED", note: "x", cancelSchedule: true })).status).toBe(403);
    expect(await row(id)).toMatchObject({ status: "SCHEDULED", publications: [{ status: "SCHEDULED" }] });
  });

  it("can't be stopped once it is going out, unconfirmed or partly out: the reason, and no button", async () => {
    const cases = [["PUBLISHING", "It's already going out, so it can't be sent back."], ["PENDING_VERIFY", "Check the account first. It may already be out."], ["PARTIAL", "Part of this story is already out."]] as const;
    for (const [state, text] of cases) {
      const { id, attemptId } = await booked();
      expect(await see("approver", id)).toEqual({ from: "scheduled", client: false });
      await prisma.publicationAttempt.update({ where: { id: attemptId }, data: { status: state } });
      expect(await see("approver", id)).toBeNull();
      expect(await back("client", id)).toMatchObject({ status: 409, body: { title: text } });
      expect((await row(id)).status).toBe("SCHEDULED");
    }
    // The rest of a story, booked again: frames are out already.
    const { id, attemptId } = await booked();
    await prisma.publicationAttempt.update({ where: { id: attemptId }, data: { target: { story: true, frames: 2, progress: [{ i: 0, state: "published", mediaId: "m" }] } } });
    expect(await see("approver", id)).toBeNull();
    expect((await back("approver", id)).body.title).toBe("Part of this story is already out.");
  });

  it("cancelled or moved while the window was open: it still comes back", async () => {
    const cancelled = await booked();
    expect((await send("publisher", cancelled.id, { action: "cancel", attemptId: cancelled.attemptId })).status).toBe(200);
    expect((await back("client", cancelled.id)).status).toBe(200);
    expect(await row(cancelled.id)).toMatchObject({ status: "DRAFT_REVIEW", decisions: [{ byClient: true }, {}] });
    const moved = await booked();
    expect((await send("publisher", moved.id, { action: "set-date", from: (await row(moved.id)).scheduledFor!.toISOString(), scheduledFor: at(12).toISOString(), requestId: `move-${++seq}-${Date.now()}` })).status).toBe(200);
    expect((await back("approver", moved.id)).status).toBe(200);
    expect((await row(moved.id)).publications.map((a) => a.status)).toEqual(["CANCELLED", "CANCELLED"]);
  });

  it("against the worker, many times: sent back or posted, never both and never neither", async () => {
    const real = PUBLISHERS.META!;
    const posted: string[] = [];
    PUBLISHERS.META = (async (_c: unknown, input: { caption?: string }) => { posted.push(input?.caption ?? ""); return { externalId: "e", externalUrl: null }; }) as never;
    try {
      for (let i = 0; i < 20; i++) {
        const { id, attemptId } = await booked();
        posted.length = 0;
        // The worker starts a little earlier or later each time, so either can be first.
        const [res] = await Promise.all([back("client", id), new Promise((r) => setTimeout(r, (i % 10) * 4)).then(() => executePublication({ attemptId }))]);
        const now = await row(id);
        if (res.status === 200) {
          expect(now).toMatchObject({ status: "DRAFT_REVIEW", publications: [{ status: "CANCELLED" }] });
          expect(posted).toHaveLength(0);
        } else {
          expect(res.status).toBe(409);
          expect(now).toMatchObject({ status: "PUBLISHED", publications: [{ status: "PUBLISHED" }] });
          expect(now.decisions.map((d) => d.verdict)).toEqual(["APPROVED"]);
          expect(posted).toHaveLength(1);
        }
      }
      // Both orders on purpose, as the loop may meet one only.
      const first = await booked();
      await back("client", first.id);
      await executePublication({ attemptId: first.attemptId });
      const last = await booked();
      posted.length = 0;
      await executePublication({ attemptId: last.attemptId });
      expect((await back("client", last.id)).status).toBe(409);
      expect([(await row(first.id)).status, (await row(last.id)).status, posted.length]).toEqual(["DRAFT_REVIEW", "PUBLISHED", 1]);
    } finally {
      PUBLISHERS.META = real;
    }
  }, 120_000);
});

describe("the worker claims it between the check and the write", () => {
  it("the send-back changes nothing, and the post goes out", async () => {
    const { id, attemptId } = await booked();
    let answer: Promise<Answer> | undefined;
    await prisma.$transaction(async (tx) => {
      // The claim, not committed yet: the send-back's first check still reads SCHEDULED, then it waits for this row at its lock.
      await tx.publicationAttempt.updateMany({ where: { id: attemptId, status: "SCHEDULED" }, data: { status: "PUBLISHING" } });
      answer = back("client", id);
      await vi.waitFor(async () => expect(await prisma.$queryRaw`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%PublicationAttempt%'`).toHaveLength(1), { timeout: 5_000 });
    }, { timeout: 10_000 });
    expect(await answer).toMatchObject({ status: 409, body: { title: "It's already going out, so it can't be sent back." } });
    expect(await row(id)).toMatchObject({ status: "SCHEDULED", publications: [{ status: "PUBLISHING" }], decisions: [{ verdict: "APPROVED" }] });
    expect((await row(id)).decisions).toHaveLength(1);
  });
});

describe("the worker starts right after the send-back has read the post", () => {
  it.each([
    ["it would post", async () => ({ externalId: "e", externalUrl: null })],
    ["it would end unconfirmed", async () => { throw new Error("socket hang up"); }],
    ["it would fail", null],
  ] as const)("%s: it waits, finds the booking gone and posts nothing", async (_, publish) => {
    const real = PUBLISHERS.META!;
    const posted = vi.fn(publish ?? (async () => ({ externalId: "e", externalUrl: null })));
    PUBLISHERS.META = posted as never;
    try {
      const { id, attemptId } = await booked();
      if (!publish) await prisma.publicationAttempt.update({ where: { id: attemptId }, data: { connectionId: "gone" } });
      let worker: Promise<void> | undefined;
      who.between = async () => {
        let ended = false;
        worker = executePublication({ attemptId }).then(() => void (ended = true));
        await vi.waitFor(async () => expect(ended || (await prisma.$queryRaw<unknown[]>`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%PublicationAttempt%'`).length === 1).toBe(true), { timeout: 10_000 });
      };
      const res = await back("client", id);
      await worker;
      expect(worker).toBeDefined();
      expect(posted).not.toHaveBeenCalled();
      expect(res.status).toBe(200);
      expect(await row(id)).toMatchObject({ status: "DRAFT_REVIEW", publications: [{ status: "CANCELLED" }] });
    } finally {
      who.between = null;
      PUBLISHERS.META = real;
    }
  }, 30_000);
});

describe("who may", () => {
  it("a client sends back what the team, another client or they approved, booked or posted by hand; no other project's", async () => {
    for (const by of ["second", "client2", "client"] as const) {
      const id = await post("APPROVED", by);
      expect(await see("client", id)).toEqual({ from: "approved", client: true });
      expect(await back("client", id, { cancelSchedule: undefined })).toMatchObject({ status: 200, body: { sentBack: "told" } });
      expect(await row(id)).toMatchObject({ status: "DRAFT_REVIEW", decisions: [{ byClient: true }, {}] });
    }
    const hand = await post("APPROVED", "second", { byHand: true, scheduledFor: at(), channel: "INSTAGRAM_STORY" });
    expect((await back("client", hand)).status).toBe(200);
    expect(await row(hand)).toMatchObject({ status: "DRAFT_REVIEW", byHand: false });
    const { id } = await booked("second");
    const [a, b] = await Promise.all([back("client", id), back("client2", id)]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect((await row(id)).decisions).toHaveLength(2);
    const other = await prisma.brand.create({ data: { workspaceId: w.ws, slug: `b${++seq}`, displayName: "Other" } });
    const theirs = await prisma.contentItem.create({ data: { workspaceId: w.ws, brandId: other.id, title: "x", channel: "FACEBOOK_POST", status: "APPROVED" } });
    expect((await back("client", theirs.id)).status).toBe(404);
  });

  it("which account it was booked on is told to the people who publish only", async () => {
    const { id } = await booked();
    await back("approver", id);
    const on = async (as: Who) => {
      who.userId = u[as];
      const { attempts } = (await (await view(new Request("http://x"), params(id))).json()) as { attempts: { connectionId?: string }[] };
      return attempts.map((a) => a.connectionId);
    };
    expect(await on("publisher")).toEqual([conn]);
    expect(await on("approver")).toEqual([undefined]);
    expect(await on("client")).toEqual([undefined]);
  });

  it.each(["CHANGES_REQUESTED", "REJECTED", "APPROVED"])("%s: a note is read by the team and by the client who wrote it, by no other client, in any answer", async (verdict) => {
    const url = "http://x";
    const answers = async (as: Who, id: string) => {
      who.userId = u[as];
      const all = await Promise.all([
        view(new Request(url), params(id)), preview(new Request(url), params(id)), timeline(new Request(url), params(id)),
        ...["", `?id=${id}`, `?from=${at(-1).toISOString()}&to=${at(20).toISOString()}`].map((q) => list(new Request(url + q), { params: Promise.resolve(scope()) })),
      ]);
      expect(all.map((r) => r.status)).toEqual(all.map(() => 200));
      return Promise.all(all.map((r) => r.text()));
    };
    const reads = async (as: Who, id: string) => (await answers(as, id)).map((t) => t.includes("Zebra"));
    const decided = async (by: Who) => {
      const id = await post("AWAITING_APPROVAL", "second", { scheduledFor: at() });
      expect((await send(by, id, { action: "decide", version: 1, verdict, note: "Zebra", seenScheduledFor: at().toISOString() })).status).toBe(200);
      return id;
    };
    const [yes, no] = [[true, false, false, true, true, true], Array(6).fill(false)];
    const team = await decided("approver");
    expect([await reads("writer", team), await reads("client", team), await reads("client2", team)]).toEqual([yes, no, no]);
    const own = await decided("client");
    expect([await reads("writer", own), await reads("client", own), await reads("client2", own)]).toEqual([yes, yes, no]);
    // That it was decided is still told, and an answer to their own action holds no more than the page.
    const seen = JSON.parse((await answers("client", team))[0]!) as { decisions: { verdict: string; note: string | null }[] };
    expect(seen.decisions).toMatchObject([{ verdict, note: null }]);
    const theirs = await send("client", await decided("approver"), { action: "decide", version: 1, verdict: "REJECTED", note: "Mine" });
    expect(JSON.stringify(theirs.body)).not.toContain("Zebra");
  });

  it("nobody without the right to approve is offered it, nor on a post that isn't approved or scheduled", async () => {
    const { id } = await booked();
    expect([await see("writer", id), await see("publisher", id)]).toEqual([null, null]);
    expect(await see("approver", await post("AWAITING_APPROVAL"))).toBeNull();
  });
});

describe("limits", () => {
  it.each(["send-back:", "post-ai:"])("%s used up: an approved or scheduled post still comes back, only its rewrite is left out", async (limit) => {
    who.limits.add(limit);
    for (const id of [(await booked()).id, await post("APPROVED")]) {
      expect(await back("approver", id)).toMatchObject({ status: 200, body: { sentBack: "limit" } });
      expect((await row(id)).status).toBe("DRAFT_REVIEW");
    }
    // A client isn't told of limits.
    const byClient = await back("client", (await booked()).id);
    expect(byClient.body.sentBack).toBe("told");
    expect(who.start).not.toHaveBeenCalled();
    // One that waits for approval keeps today's refusal.
    expect((await back("approver", await post("AWAITING_APPROVAL"), { cancelSchedule: undefined })).status).toBe(429);
  });

  it("the project's clients have their number a day: refused, and the post still goes out", async () => {
    who.limits.add("client-send-back:");
    const { id } = await booked();
    expect(await back("client", id)).toMatchObject({ status: 429, body: { title: "This project's clients have sent back a lot of posts today. Ask the team to stop this post." } });
    expect((await row(id)).status).toBe("SCHEDULED");
    expect((await back("approver", id)).status).toBe(200);
  });

  it("a post the AI doesn't rewrite says to edit it", async () => {
    expect((await back("approver", await post("APPROVED", "second", { studio: true, channel: "INSTAGRAM_REEL" }))).body.sentBack).toBe("edit");
  });
});

describe("who hears it", () => {
  it("the writer, the owner, whoever approved and booked it; not whoever sent it back, never a client", async () => {
    const { id } = await booked("second");
    await back("client", id);
    expect(await told()).toEqual(["publisher", "second", "writer"]);
    const n = await prisma.notification.findFirstOrThrow({ where: { brandId: brand, userId: u.writer, data: { path: ["event"], equals: "changes" } } });
    expect(n).toMatchObject({ actorId: u.client, data: { event: "changes", text: "It seats eight", wasScheduled: true } });
    await prisma.notification.deleteMany({ where: { brandId: brand } });
    // The client who had approved it isn't told that it was undone.
    await back("approver", await post("APPROVED", "client"));
    expect(await told()).toEqual(["writer"]);
    expect((await prisma.notification.findFirstOrThrow({ where: { brandId: brand } })).data).not.toHaveProperty("wasScheduled");
  });

  it("the lines that say it didn't go out go with it, another post's stay", async () => {
    const [one, other] = [await booked(), await booked()];
    for (const { attemptId } of [one, other]) await onPublishJobLost({ attemptId });
    const problems = async () => (await prisma.notification.findMany({ where: { brandId: brand, userId: u.publisher, kind: "PUBLISH_PROBLEM" } })).map((n) => (n.data as { itemId: string }).itemId).sort();
    expect(await problems()).toEqual([one.id, other.id].sort());
    expect((await back("approver", one.id)).status).toBe(200);
    expect(await problems()).toEqual([other.id]);
  });

  it("a failure told late, or twice, says nothing once the post was sent back; the next booking's failure is told", async () => {
    const problems = () => prisma.notification.count({ where: { brandId: brand, userId: u.publisher, kind: "PUBLISH_PROBLEM" } });
    const { id, attemptId } = await booked();
    await onPublishJobLost({ attemptId });
    expect(await problems()).toBe(1);
    expect((await back("approver", id)).status).toBe(200);
    await onPublishJobLost({ attemptId });
    expect(await problems()).toBe(0);
    expect((await send("writer", id, { action: "edit", version: 1, body: words("It seats eight.") })).status).toBe(200);
    expect((await send("approver", id, { action: "decide", version: 2, verdict: "APPROVED", seenScheduledFor: (await row(id)).scheduledFor })).status).toBe(200);
    const again = await schedulePublication({ ...scope(), userId: u.publisher, itemId: id, version: 2, connectionId: conn, runAt: at() });
    await onPublishJobLost({ attemptId: again.id });
    expect(await problems()).toBe(1);
  });

  it("nobody left to tell: the people who publish", async () => {
    const id = await post("APPROVED", "client");
    await prisma.contentVersion.updateMany({ where: { contentItemId: id }, data: { createdBy: "agent" } });
    await back("client", id);
    expect(await told()).toEqual(["publisher"]);
  });
});

describe("auto-publish afterwards", () => {
  const auto = async () => {
    await prisma.brandProfile.create({ data: { ...scope(), timeZone: "UTC", automations: { autoPublish: true } } });
    await account("INSTAGRAM", "A");
    return account("INSTAGRAM", "B");
  };
  const correct = async (id: string) => {
    expect((await send("writer", id, { action: "edit", version: 1, body: words("It seats eight.") })).status).toBe(200);
    expect((await send("approver", id, { action: "decide", version: 2, verdict: "APPROVED", seenScheduledFor: (await row(id)).scheduledFor })).status).toBe(200);
  };
  it("scheduled on account B, sent back, corrected and approved again: nothing is booked, a person does", async () => {
    const b = await auto();
    const { id } = await booked("second", at(), b, { channel: "INSTAGRAM_POST" });
    await back("approver", id);
    await correct(id);
    const now = await row(id);
    expect(now.status).toBe("APPROVED");
    expect(now.publications.map((a) => [a.status, a.connectionId])).toEqual([["CANCELLED", b]]);
    expect(await prisma.notification.count({ where: { brandId: brand, userId: u.publisher, data: { path: ["event"], equals: "ready" } } })).toBe(1);
  });

  it("failed on account B, moved, sent back, corrected and approved again: a person schedules it too", async () => {
    const b = await auto();
    const { id, attemptId } = await booked("second", at(), b, { channel: "INSTAGRAM_POST" });
    await onPublishJobLost({ attemptId });
    const later = at(12);
    expect((await send("writer", id, { action: "set-date", from: (await row(id)).scheduledFor!.toISOString(), scheduledFor: later.toISOString(), requestId: `move-${++seq}-${Date.now()}` })).status).toBe(200);
    expect((await back("approver", id, { cancelSchedule: undefined })).status).toBe(200);
    await correct(id);
    const now = await row(id);
    expect(now).toMatchObject({ status: "APPROVED", scheduledFor: later });
    expect(now.publications.map((a) => [a.status, a.connectionId])).toEqual([["FAILED", b]]);
    expect(await prisma.notification.count({ where: { brandId: brand, userId: u.publisher, data: { path: ["event"], equals: "ready" } } })).toBe(1);
  });

  it("while a person has to schedule it, the approver reads no account name", async () => {
    const goesOut = async (id: string) => ((await releaseState(scope(), id, new Set(["content.approve"]), u.approver)) as { goesOut: { account: string | null } }).goesOut.account;
    const { id, attemptId } = await booked("second", at(), await account("META", "Second"));
    expect(await goesOut(id)).toBe("Page");
    await onPublishJobLost({ attemptId });
    expect(await goesOut(id)).toBeNull();
  });

  it("the same after a plain Cancel; a post never booked is still booked by itself", async () => {
    const b = await auto();
    const { id, attemptId } = await booked("second", at(), b, { channel: "INSTAGRAM_POST" });
    await send("publisher", id, { action: "cancel", attemptId });
    await back("approver", id);
    await correct(id);
    expect((await row(id)).publications.map((a) => a.status)).toEqual(["CANCELLED"]);
    const fresh = await post("APPROVED", "second", { channel: "INSTAGRAM_POST", scheduledFor: at() });
    await back("approver", fresh);
    await correct(fresh);
    expect(await row(fresh)).toMatchObject({ status: "SCHEDULED", publications: [{ status: "SCHEDULED" }] });
  });
});
