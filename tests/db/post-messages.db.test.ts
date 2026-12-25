import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId || null) }));

import { GET as read, POST as send } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/[contentId]/messages/route";
import { GET as owners } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/owners/route";
import { prisma } from "@/server/db/prisma";
import { countUnread, listNotifications } from "@/server/notifications/list";
import { deletePost } from "@/server/services/idea-plan";
import { deleteStory } from "@/server/stories/service";
import type { PermissionKey } from "@/server/auth/permissions.catalog";
import type { PostMessagesDto } from "@/shared";
import { addMember, settingsWorkspace } from "./settings-helpers";

/**
 * Messages on a post through the real route and a real database. Above all the client rules: a client never gets team
 * text, another client's text, an address, or a hint that they exist, by list, notice, count, error or answer.
 */
let w: Awaited<ReturnType<typeof settingsWorkspace>>;
let brand = "";
let seq = 0;
const rid = () => `request-${++seq}`;
type Who = { id: string; email: string };
const TEAM_SECRET = "the margin is too thin";

/** A project of its own for each test: its people decide who gets a message. */
beforeEach(async () => {
  brand = (await prisma.brand.create({ data: { workspaceId: w.ws, slug: `b${++seq}`, displayName: "B" } })).id;
});
beforeAll(async () => {
  w = await settingsWorkspace("w-messages");
  // The owner reaches every project through the workspace: away here, so each test names its own admins.
  await prisma.user.update({ where: { id: w.owner.id }, data: { status: "DISABLED" } });
});

async function join(role: string, name: string | null, email = `${role}${++seq}@m.test`): Promise<Who> {
  const { user } = await addMember(w.ws, w.roles, email, "member", name ?? undefined);
  await grant(user.id, w.roles[role]!);
  return { id: user.id, email };
}
const grant = (userId: string, roleId: string) => prisma.brandMember.create({ data: { workspaceId: w.ws, brandId: brand, userId, roleId } });
const moveTo = (p: Who, role: string) => prisma.brandMember.updateMany({ where: { brandId: brand, userId: p.id }, data: { roleId: w.roles[role]! } });
const remove = (p: Who) => prisma.brandMember.deleteMany({ where: { brandId: brand, userId: p.id } });
const suspend = (p: Who) => prisma.user.update({ where: { id: p.id }, data: { status: "DISABLED" } });
async function customRole(permissions: PermissionKey[], name: string) {
  const role = await prisma.role.create({ data: { workspaceId: w.ws, slug: `r${++seq}`, name: `R${seq}`, scope: "PROJECT", permissions } });
  const { user } = await addMember(w.ws, w.roles, `r${seq}@m.test`, "member", name);
  await grant(user.id, role.id);
  return { id: user.id, email: user.email };
}
const post = async (owner: Who | null, extra: object = {}) =>
  (await prisma.contentItem.create({ data: { workspaceId: w.ws, brandId: brand, title: "Terracotta tablecloth", channel: "INSTAGRAM_POST", status: "SCHEDULED", scheduledFor: new Date("2031-01-27T09:00:00Z"), ownerId: owner?.id ?? null, ...extra } })).id;

const params = (contentId: string, brandId = brand) => ({ params: Promise.resolve({ workspaceId: w.ws, brandId, contentId }) });
async function get(p: Who, id: string, brandId = brand) {
  who.userId = p.id;
  const res = await read(new Request("http://x"), params(id, brandId));
  return { status: res.status, body: (await res.json()) as PostMessagesDto & { detail: string } };
}
async function say(p: Who, id: string, text: string, extra: object = {}, brandId = brand) {
  who.userId = p.id;
  const body = JSON.stringify({ text, requestId: rid(), ...extra });
  const res = await send(new Request("http://x", { method: "POST", body, headers: { "content-length": String(Buffer.byteLength(body)) } }), params(id, brandId));
  return { status: res.status, body: (await res.json()) as PostMessagesDto & { detail: string } };
}
const ok = async (sent: ReturnType<typeof say>) => {
  const r = await sent;
  expect(r).toMatchObject({ status: 201 });
  return r.body.messages.at(-1)!;
};
const notices = (p: Who) => prisma.notification.findMany({ where: { userId: p.id, brandId: brand, kind: "POST_NOTICE" }, orderBy: { createdAt: "asc" } });
const stored = async (id: string) => [await prisma.postMessage.count({ where: { contentItemId: id } }), await prisma.notification.count({ where: { brandId: brand, kind: "POST_NOTICE" } })];
const bell = async (p: Who) => (await listNotifications(p.id, w.ws)).notifications.filter((n) => n.kind === "POST_NOTICE" && n.brandId === brand);

describe("who gets a message to the team", () => {
  it("whoever looks after the post, and nobody else", async () => {
    const [cleo, asha, vera] = [await join("creator", "Cleo Check"), await join("project-admin", "Asha Rao"), await join("viewer", "Vera Viewer")];
    const id = await post(cleo);
    expect((await get(vera, id)).body).toMatchObject({ messages: [], to: ["Cleo Check"], toKind: "owner", clients: [], more: false });
    const m = await ok(say(vera, id, "The size looks wrong."));
    expect(m).toMatchObject({ body: "The size looks wrong.", by: "Vera Viewer", mine: true, to: "Cleo Check", byClient: false, answerTo: null });
    expect((await notices(cleo)).map((n) => n.data)).toEqual([{ event: "message", itemId: id, title: "Terracotta tablecloth", text: "The size looks wrong." }]);
    expect(await notices(asha)).toEqual([]);
    expect(await notices(vera)).toEqual([]);
  });

  it("the people who run the project, when there is no usable owner", async () => {
    const [cleo, asha, ben, vera, cara] = [await join("creator", "Cleo"), await join("project-admin", "Asha"), await join("project-admin", "Ben"), await join("viewer", "Vera"), await join("creator", "Cara")];
    const id = await post(cleo);
    // Nobody looks after it, the sender does, or the owner is suspended, removed or a client now.
    expect((await get(vera, await post(null))).body).toMatchObject({ to: ["Asha", "Ben"], toKind: "admins" });
    expect((await get(cleo, id)).body).toMatchObject({ to: ["Asha", "Ben"], toKind: "admins" });
    await moveTo(cleo, "client-reviewer");
    expect((await get(vera, id)).body.to).toEqual(["Asha", "Ben"]);
    await suspend(cleo);
    expect((await get(vera, id)).body.to).toEqual(["Asha", "Ben"]);
    await remove(cleo);
    const m = await ok(say(vera, id, "Hello"));
    expect(m.to).toBeNull();
    expect([await notices(asha), await notices(ben), await notices(cara), await notices(cleo)].map((n) => n.length)).toEqual([1, 1, 0, 0]);
  });

  it("the people who work on posts, when the only admin writes on their own post", async () => {
    const [asha, cara, max, vera, clara] = [await join("project-admin", "Asha"), await join("creator", "Cara"), await join("manager", "Max"), await join("viewer", "Vera"), await join("client-reviewer", "Clara")];
    const id = await post(asha);
    expect((await get(asha, id)).body).toMatchObject({ to: ["Cara", "Max"], toKind: "workers" });
    await ok(say(asha, id, "Who has the photo?"));
    expect([await notices(cara), await notices(max), await notices(vera), await notices(clara)].map((n) => n.length)).toEqual([1, 1, 0, 0]);
  });

  it("nobody left: 409 and nothing stored", async () => {
    const [asha, vera] = [await join("project-admin", "Asha"), await join("viewer", "Vera")];
    const id = await post(asha);
    expect((await get(asha, id)).body.to).toEqual([]);
    expect(await say(asha, id, "Hello?")).toMatchObject({ status: 409, body: { detail: "Nobody else works on this post yet." } });
    expect(await stored(id)).toEqual([0, 0]);
    expect((await get(vera, id)).body.to).toEqual(["Asha"]);
  });
});

describe("answers from the team", () => {
  it("the person who asked hears it, and only they", async () => {
    const [cleo, asha, vera] = [await join("creator", "Cleo"), await join("project-admin", "Asha"), await join("viewer", "Vera")];
    const id = await post(cleo);
    const asked = await ok(say(vera, id, "Is the size right?"));
    expect((await get(asha, id)).body.messages[0]!.answerTo).toEqual({ names: ["Vera"], client: false });
    await ok(say(asha, id, "Corrected.", { replyTo: asked.id, client: false }));
    expect((await notices(vera)).map((n) => n.data)).toEqual([{ event: "answer", itemId: id, title: "Terracotta tablecloth", text: "Corrected." }]);
    expect(await notices(cleo)).toHaveLength(1); // the question only
  });

  it("a Viewer can't answer; one who looks after the post can, but not write to a client first", async () => {
    const [vera, mia, clara] = [await join("viewer", "Vera"), await join("viewer", "Mia"), await join("client-reviewer", "Clara")];
    const id = await post(vera);
    const asked = await ok(say(clara, id, "Which size?"));
    expect((await get(mia, id)).body).toMatchObject({ clients: [], messages: [{ body: "Which size?", byClient: true, answerTo: null }] });
    expect((await say(mia, id, "206", { replyTo: asked.id, client: true })).status).toBe(403);
    expect((await say(mia, id, "206", { replyTo: "nothing-here", client: true })).status).toBe(403);
    expect((await get(vera, id)).body).toMatchObject({ clients: [], messages: [{ answerTo: { names: ["Clara"], client: true } }] });
    expect((await say(vera, id, "Hello", { clientId: clara.id })).status).toBe(403);
    await ok(say(vera, id, "206", { replyTo: asked.id, client: true }));
    expect(await notices(clara)).toHaveLength(1);
  });

  it("someone who only runs the project can answer what they are sent", async () => {
    const [runs, vera] = [await customRole(["brand.read", "project.members.manage"], "Rita"), await join("viewer", "Vera")];
    const id = await post(null);
    const asked = await ok(say(vera, id, "Hello"));
    expect(await notices(runs)).toHaveLength(1);
    expect((await get(runs, id)).body.messages[0]!.answerTo).toEqual({ names: ["Vera"], client: false });
    await ok(say(runs, id, "Hi", { replyTo: asked.id, client: false }));
  });

  it("answering a colleague's answer to a client names the client and goes to them", async () => {
    const [cleo, ben, clara] = [await join("creator", "Cleo"), await join("creator", "Ben"), await join("client-reviewer", "Clara")];
    const id = await post(cleo);
    const asked = await ok(say(clara, id, "Which size?"));
    const answer = await ok(say(ben, id, "206", { replyTo: asked.id, client: true }));
    expect((await get(cleo, id)).body.messages.at(-1)).toMatchObject({ by: "Ben", forClient: true, to: "Clara", answerTo: { names: ["Clara"], client: true } });
    // A page that didn't say a client reads it can't write to one.
    expect(await say(cleo, id, "Ben, are you sure?", { replyTo: answer.id, client: false })).toMatchObject({ status: 409 });
    expect((await get(clara, id)).body.messages.map((m) => m.body)).toEqual(["Which size?", "206"]);
    await remove(clara);
    const after = (await get(cleo, id)).body.messages;
    expect(after.map((m) => [m.by, m.byClient, m.gone, m.answerTo])).toEqual([["A client", true, true, null], ["Ben", false, false, null]]);
    expect(await say(cleo, id, "Hello", { replyTo: asked.id, client: true })).toMatchObject({ status: 409 });
    expect(await prisma.postMessage.count({ where: { contentItemId: id } })).toBe(2);
  });

  it("a colleague who became a client meanwhile, and a client who joined the team: refused, nothing stored", async () => {
    const [cleo, vera, clara] = [await join("creator", "Cleo"), await join("viewer", "Vera"), await join("client-reviewer", "Clara")];
    const id = await post(cleo);
    const [note, question] = [await ok(say(vera, id, "Hello")), await ok(say(clara, id, "Hello"))];
    await moveTo(vera, "client-reviewer");
    await moveTo(clara, "viewer");
    const before = await stored(id);
    expect((await say(cleo, id, TEAM_SECRET, { replyTo: note.id, client: false })).status).toBe(409);
    expect((await say(cleo, id, "206", { replyTo: question.id, client: true })).status).toBe(409);
    expect(await stored(id)).toEqual(before);
    // Said again as it is now, the note's old writer gets it as a client: a conversation of their own.
    await ok(say(cleo, id, "206", { replyTo: note.id, client: true }));
    expect((await get(vera, id)).body.messages.map((m) => m.body)).toEqual(["206"]);
  });

  it("your own message can't be answered, nor one of another post", async () => {
    const [cleo, vera] = [await join("creator", "Cleo"), await join("viewer", "Vera")];
    const [id, other] = [await post(cleo), await post(cleo)];
    await join("project-admin", "Asha");
    const own = await ok(say(cleo, id, "Mine"));
    expect((await say(cleo, id, "x", { replyTo: own.id, client: false })).status).toBe(400);
    const elsewhere = await ok(say(vera, other, "Elsewhere"));
    expect((await say(cleo, id, "x", { replyTo: elsewhere.id, client: false })).status).toBe(404);
  });
});

describe("what a client may read", () => {
  it("only their own conversation: in the list, in `more`, in who it goes to and in the bell", async () => {
    const [cleo, vera, clara, carl] = [await join("creator", "Cleo"), await join("viewer", "Vera"), await join("client-reviewer", "Clara"), await join("client-reviewer", "Carl")];
    const id = await post(cleo);
    await ok(say(vera, id, TEAM_SECRET));
    const asked = await ok(say(clara, id, "Clara asks"));
    await ok(say(carl, id, "Carl asks"));
    await ok(say(cleo, id, "To Clara", { replyTo: asked.id, client: true }));
    // More than a page of team talk, older and newer, changes nothing a client is told.
    const talk = (at: string) => prisma.postMessage.createMany({ data: Array.from({ length: 201 }, (_, i) => ({ contentItemId: id, authorId: vera.id, body: TEAM_SECRET, requestId: `${at}${i}`, createdAt: new Date(at) })) });
    await talk("2020-01-01T00:00:00Z");
    await talk("2030-01-01T00:00:00Z");
    const seen = await get(clara, id);
    expect(seen.body).toEqual({
      messages: [
        { id: asked.id, body: "Clara asks", at: expect.any(String), by: "Clara", mine: true, byClient: true, gone: false, to: "Cleo", forClient: false, answerTo: null },
        { id: expect.any(String), body: "To Clara", at: expect.any(String), by: "Cleo", mine: false, byClient: false, gone: false, to: null, forClient: false, answerTo: null },
      ],
      more: false, to: ["Cleo"], toKind: "owner", clients: [],
    });
    expect((await get(carl, id)).body).toMatchObject({ messages: [{ body: "Carl asks" }], more: false });
    expect((await get(vera, id)).body).toMatchObject({ more: true });
    expect((await get(vera, id)).body.messages).toHaveLength(200);
    expect((await bell(clara)).map((n) => n.postNotice?.text)).toEqual(["To Clara"]);
    expect(await bell(carl)).toEqual([]);
    expect(await countUnread(carl.id, w.ws)).toBe(0);
  });

  it("a client's answer to a message that exists and to one that doesn't is the same refusal", async () => {
    const [cleo, vera, clara, carl] = [await join("creator", "Cleo"), await join("viewer", "Vera"), await join("client-reviewer", "Clara"), await join("client-reviewer", "Carl")];
    const id = await post(cleo);
    const team = await ok(say(vera, id, TEAM_SECRET));
    const other = await ok(say(cleo, id, "Only Carl", { clientId: carl.id }));
    const asked = await ok(say(clara, id, "Clara asks"));
    const answer = await ok(say(cleo, id, "206", { replyTo: asked.id, client: true }));
    const none = await say(clara, id, "x", { replyTo: "nothing-here", client: false });
    expect(none.status).toBe(403);
    for (const m of [team, other, asked, answer]) expect(await say(clara, id, "x", { replyTo: m.id, client: false })).toEqual(none);
    // Writing to somebody by hand: refused before anyone is looked up.
    const nobody = await say(clara, id, "x", { clientId: "nobody" });
    expect(nobody.status).toBe(403);
    expect(await say(clara, id, "x", { clientId: carl.id })).toEqual(nobody);
  });

  it("nobody without a name is numbered or told apart to a client", async () => {
    const [carl, cleo, clara] = [await join("client-reviewer", null), await join("creator", null), await join("client-reviewer", "Clara")];
    const id = await post(cleo);
    const seen = await get(clara, id);
    expect(seen.body.to).toEqual(["A team member"]);
    expect(JSON.stringify(seen.body)).not.toContain("@");
    await ok(say(carl, id, "Hello"));
    expect((await get(cleo, id)).body.messages[0]!.by).toBe("A client");
  });

  it("a team member who becomes a client loses the team's talk, their own included, on the post and in the bell", async () => {
    const [cleo, vera, clara] = [await join("creator", "Cleo"), await join("viewer", "Vera"), await join("client-reviewer", "Clara")];
    const id = await post(cleo);
    await ok(say(vera, id, TEAM_SECRET));
    await ok(say(cleo, id, "For Clara", { clientId: clara.id }));
    expect(await bell(cleo)).toHaveLength(1);
    await moveTo(cleo, "client-reviewer");
    await moveTo(vera, "client-reviewer");
    for (const p of [cleo, vera]) {
      expect((await get(p, id)).body).toMatchObject({ messages: [], more: false });
      expect(await bell(p)).toEqual([]);
      expect(await countUnread(p.id, w.ws)).toBe(0);
    }
    // A client who joins the team sees the whole thread.
    await moveTo(clara, "viewer");
    expect((await get(clara, id)).body.messages.map((m) => m.body)).toEqual([TEAM_SECRET, "For Clara"]);
  });
});

describe("the team writes to a client first", () => {
  it("that client and the team read it, no other client; the client's answer reaches the writer", async () => {
    const [cleo, max, clara, carl] = [await join("creator", "Cleo"), await join("manager", "Max"), await join("client-reviewer", "Clara"), await join("client-reviewer", "Carl")];
    const id = await post(cleo);
    expect((await get(max, id)).body.clients).toEqual([{ id: carl.id, name: "Carl" }, { id: clara.id, name: "Clara" }]);
    const asked = await ok(say(max, id, "Which size is right?", { clientId: clara.id }));
    expect(asked).toMatchObject({ mine: true, to: "Clara", forClient: true, byClient: false });
    expect((await notices(clara)).map((n) => n.data)).toEqual([{ event: "message", itemId: id, title: "Terracotta tablecloth", text: "Which size is right?", forClient: true }]);
    expect((await get(clara, id)).body.messages).toEqual([{ ...asked, mine: false, to: null, forClient: false, answerTo: { names: ["Max"], client: false } }]);
    expect((await get(cleo, id)).body.messages).toHaveLength(1);
    expect((await get(carl, id)).body.messages).toEqual([]);
    expect(await bell(carl)).toEqual([]);

    const answer = await ok(say(clara, id, "206", { replyTo: asked.id, client: false }));
    expect(answer).toMatchObject({ mine: true, to: "Max", byClient: true });
    expect((await notices(max)).map((n) => n.data)).toEqual([{ event: "answer", itemId: id, title: "Terracotta tablecloth", text: "206" }]);
    expect((await get(carl, id)).body.messages).toEqual([]);
    // The box stays on what the team started, also after the team answered again.
    await ok(say(max, id, "Thank you", { replyTo: answer.id, client: true }));
    expect((await get(clara, id)).body.messages.map((m) => m.answerTo)).toEqual([{ names: ["Max"], client: false }, null, null]);
  });

  it("the client's answer goes to the next in the list when the writer can't answer any more", async () => {
    const [cleo, clara] = [await join("creator", "Cleo"), await join("client-reviewer", "Clara")];
    const id = await post(cleo);
    for (const change of [remove, suspend, (p: Who) => moveTo(p, "viewer"), (p: Who) => moveTo(p, "client-reviewer")]) {
      const max = await join("manager", "Max");
      const asked = await ok(say(max, id, "Which?", { clientId: clara.id }));
      await change(max);
      expect((await get(clara, id)).body.messages.find((m) => m.id === asked.id)!.answerTo).toEqual({ names: ["Cleo"], client: false });
      expect(await ok(say(clara, id, "206", { replyTo: asked.id, client: false }))).toMatchObject({ to: "Cleo" });
      expect(await notices(max)).toEqual([]);
      await remove(max);
    }
  });

  it("nobody left to answer to: no answer offered, and 409 by hand", async () => {
    const [max, clara] = [await join("manager", "Max"), await join("client-reviewer", "Clara")];
    const id = await post(max);
    const asked = await ok(say(max, id, "Which?", { clientId: clara.id }));
    await remove(max);
    expect((await get(clara, id)).body).toMatchObject({ to: [], messages: [{ answerTo: null, by: "A team member", gone: true }] });
    expect((await say(clara, id, "206", { replyTo: asked.id, client: false })).status).toBe(409);
  });

  it("someone who isn't a client here now is refused in the same words, and nothing is stored or sent elsewhere", async () => {
    const [cleo, max, vera, gone, off, now, moved] = [await join("creator", "Cleo"), await join("manager", "Max"), await join("viewer", "Vera"), await join("client-reviewer", "G"), await join("client-reviewer", "O"), await join("client-reviewer", "N"), await join("client-reviewer", "M")];
    const id = await post(cleo);
    const here = brand;
    brand = (await prisma.brand.create({ data: { workspaceId: w.ws, slug: `b${++seq}`, displayName: "Other" } })).id;
    const elsewhere = await join("client-reviewer", "E");
    brand = here;
    await remove(gone);
    await suspend(off);
    await moveTo(moved, "viewer");
    for (const p of [gone, off, moved, elsewhere, vera, max, { id: "nobody", email: "" }]) {
      expect(await say(max, id, "Hello", { clientId: p.id })).toMatchObject({ status: 409, body: { detail: "This person isn't a client on this project any more, so your message wasn't sent." } });
    }
    expect(await stored(id)).toEqual([0, 0]);
    expect((await get(max, id)).body.clients).toEqual([{ id: now.id, name: "N" }]);
  });

  it("whoever looks after the post hears it went to the client, by name and without any part of an address", async () => {
    const [cleo, asha, clara, noName] = [await join("creator", "Cleo"), await join("project-admin", "Asha"), await join("client-reviewer", "Clara"), await join("client-reviewer", null, "secret.person@m.test")];
    const id = await post(cleo);
    const requestId = rid();
    expect((await say(asha, id, "Which?", { clientId: clara.id, requestId })).status).toBe(201);
    expect((await say(asha, id, "Which?", { clientId: clara.id, requestId })).status).toBe(200);
    // Asha runs the project and sees part of the address as the name; the notice must not carry it.
    expect((await get(asha, id)).body.clients.map((c) => c.name)).toContain("secret.person");
    await ok(say(asha, id, "Hello", { clientId: noName.id }));
    expect((await notices(cleo)).map((n) => n.data)).toEqual([
      { event: "toClient", itemId: id, title: "Terracotta tablecloth", text: "Which?", clientId: clara.id, clientName: "Clara" },
      { event: "toClient", itemId: id, title: "Terracotta tablecloth", text: "Hello", clientId: noName.id, clientName: "A client" },
    ]);
    const shown = await bell(cleo);
    expect(shown[1]).toMatchObject({ category: "activity", actor: { name: "Asha" }, postNotice: { event: "toClient", clientName: "Clara" }, action: { label: "Open post", href: `/calendar?post=${id}` } });
    expect(JSON.stringify(shown)).not.toContain(clara.id);
    expect(JSON.stringify(shown)).not.toContain("secret");
  });

  it("no such notice for their own message, nor when they are suspended, removed, a client now, or nobody; and no admin instead", async () => {
    const [asha, max, clara] = [await join("project-admin", "Asha"), await join("manager", "Max"), await join("client-reviewer", "Clara")];
    await ok(say(max, await post(max), "Own post", { clientId: clara.id }));
    await ok(say(max, await post(null), "No owner", { clientId: clara.id }));
    for (const change of [remove, suspend, (p: Who) => moveTo(p, "client-reviewer")]) {
      const cleo = await join("creator", "Cleo");
      const id = await post(cleo);
      await change(cleo);
      await ok(say(max, id, "Hello", { clientId: clara.id }));
      expect(await notices(cleo)).toEqual([]);
    }
    expect([await notices(max), await notices(asha)]).toEqual([[], []]);
    expect(await notices(clara)).toHaveLength(5);
  });

  it("clients who share a name show their address, only here and only they", async () => {
    const [cleo, vera, a, b, single, x, y] = [
      await join("creator", "Cleo"), await join("viewer", "Clara Client"), await join("client-reviewer", "Clara Client"), await join("client-reviewer", " clara  CLIENT "),
      await join("client-reviewer", "José"), await join("client-reviewer", null), await join("client-reviewer", null),
    ];
    await join("client-reviewer", "Jose");
    const id = await post(cleo);
    const emails = Object.fromEntries((await get(cleo, id)).body.clients.map((c) => [c.id, c.email]));
    expect(emails).toMatchObject({ [a.id]: a.email, [b.id]: b.email, [x.id]: x.email, [y.id]: y.email });
    expect(emails[single.id]).toBeUndefined();
    expect(vera.id in emails).toBe(false);
    const m = await say(cleo, id, "Hello", { clientId: a.id });
    expect(JSON.stringify(m.body.messages)).not.toContain("@");
    for (const p of [a, vera]) expect(JSON.stringify((await get(p, id)).body)).not.toContain("@");
    await remove(y);
    expect((await get(cleo, id)).body.clients.find((c) => c.id === x.id)).toEqual({ id: x.id, name: "A client" });
    who.userId = cleo.id;
    const listed = await owners(new Request("http://x"), params(id));
    expect(JSON.stringify(await listed.json())).not.toContain("@");
  });
});

describe("sending", () => {
  it("the same request sends once, also twice at the same moment", async () => {
    const [cleo, vera] = [await join("creator", "Cleo"), await join("viewer", "Vera")];
    const id = await post(cleo);
    const requestId = rid();
    const both = await Promise.all([say(vera, id, "Once", { requestId }), say(vera, id, "Once", { requestId })]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 201]);
    expect((await say(vera, id, "Once", { requestId })).status).toBe(200);
    expect(await stored(id)).toEqual([1, 1]);
  });

  it("an emoji at the 140th character is kept whole in the notice", async () => {
    const [cleo, vera] = [await join("creator", "Cleo"), await join("viewer", "Vera")];
    const text = `${"a".repeat(139)}🎨 and more`;
    await ok(say(vera, await post(cleo), text));
    expect((await notices(cleo))[0]!.data).toMatchObject({ text: `${"a".repeat(139)}🎨` });
  });

  it("refuses empty, too long, unknown and mixed bodies, and another project's post", async () => {
    const [cleo, vera] = [await join("creator", "Cleo"), await join("viewer", "Vera")];
    const id = await post(cleo);
    expect(await say(vera, id, " \u200b ")).toMatchObject({ status: 400, body: { detail: "Write your message." } });
    expect(await say(vera, id, "a".repeat(2001))).toMatchObject({ status: 400, body: { detail: "Keep it under 2,000 characters." } });
    expect((await say(vera, id, "a".repeat(2000))).status).toBe(201);
    expect((await say(vera, id, "a".repeat(17_000))).status).toBe(413);
    for (const extra of [{ requestId: "short" }, { replyTo: "x" }, { clientId: "x", replyTo: "y", client: true }, { surprise: 1 }]) expect((await say(cleo, id, "Hi", extra)).status).toBe(400);
    const here = brand;
    brand = (await prisma.brand.create({ data: { workspaceId: w.ws, slug: `b${++seq}`, displayName: "Other" } })).id;
    await grant(vera.id, w.roles.viewer!);
    expect([(await get(vera, id)).status, (await say(vera, id, "Hi")).status]).toEqual([404, 404]);
    expect((await get(cleo, id)).status).toBe(403);
    brand = here;
  });

  it("30 an hour for each person", async () => {
    const [cleo, vera] = [await join("creator", "Cleo"), await join("viewer", "Vera")];
    const id = await post(cleo);
    for (let i = 0; i < 30; i++) await ok(say(vera, id, `m${i}`));
    expect(await say(vera, id, "one more")).toMatchObject({ status: 429, body: { detail: "You've sent many messages in the last hour. Try again later." } });
    expect(await prisma.postMessage.count({ where: { contentItemId: id } })).toBe(30);
  });

  it("never touches the post", async () => {
    const [cleo, vera, clara] = [await join("creator", "Cleo"), await join("viewer", "Vera"), await join("client-reviewer", "Clara")];
    const id = await post(cleo);
    const before = await prisma.contentItem.findUniqueOrThrow({ where: { id } });
    const asked = await ok(say(vera, id, "Hello"));
    await ok(say(cleo, id, "Hi", { replyTo: asked.id, client: false }));
    await ok(say(cleo, id, "Hi", { clientId: clara.id }));
    expect(await prisma.contentItem.findUniqueOrThrow({ where: { id } })).toEqual(before);
    expect([await prisma.contentVersion.count({ where: { contentItemId: id } }), await prisma.approvalDecision.count({ where: { contentItemId: id } }), await prisma.auditEvent.count({ where: { entityId: id } })]).toEqual([0, 0, 0]);
  });

  it("deleting the post, or a draft story, takes its messages and notices with it", async () => {
    const [cleo, vera] = [await join("creator", "Cleo"), await join("viewer", "Vera")];
    const [a, story, kept] = [await post(cleo, { status: "DRAFT_REVIEW" }), await post(cleo, { status: "DRAFT_REVIEW", channel: "INSTAGRAM_STORY" }), await post(cleo)];
    for (const id of [a, story, kept]) await ok(say(vera, id, "Hello"));
    await deletePost({ workspaceId: w.ws, brandId: brand, userId: cleo.id, perms: new Set(["content.create"]) }, a);
    await deleteStory({ workspaceId: w.ws, brandId: brand, userId: cleo.id }, story);
    expect(await prisma.postMessage.findMany({ where: { contentItemId: { in: [a, story, kept] } }, select: { contentItemId: true } })).toEqual([{ contentItemId: kept }]);
    expect((await notices(cleo)).map((n) => (n.data as { itemId: string }).itemId)).toEqual([kept]);
  });
});

describe("the bell", () => {
  it("each message is a row of its own that opens its post, and the badge counts each", async () => {
    const [cleo, vera] = [await join("creator", "Cleo"), await join("viewer", "Vera")];
    const [a, b] = [await post(cleo), await post(cleo)];
    await ok(say(vera, a, "First"));
    const asked = await ok(say(vera, b, "Second"));
    const rows = await bell(cleo);
    expect(rows.map((n) => [n.count, n.category, n.postNotice?.event, n.postNotice?.text, n.action?.href])).toEqual([
      [1, "action", "message", "Second", `/calendar?post=${b}`],
      [1, "action", "message", "First", `/calendar?post=${a}`],
    ]);
    expect(await countUnread(cleo.id, w.ws)).toBe(2);
    await ok(say(cleo, b, "Answer", { replyTo: asked.id, client: false }));
    expect((await bell(vera))[0]).toMatchObject({ category: "activity", postNotice: { event: "answer", text: "Answer", title: "Terracotta tablecloth" }, actor: { name: "Cleo" } });
    await remove(cleo);
    expect(await bell(cleo)).toEqual([]);
    expect(await countUnread(cleo.id, w.ws)).toBe(0);
  });
});
