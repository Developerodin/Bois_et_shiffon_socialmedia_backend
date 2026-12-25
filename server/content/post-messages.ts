import { Prisma } from "@prisma/client";
import { effectivePermissions, keyHolders, OWN_WORK_KEY } from "@/server/auth/permissions";
import type { PermissionKey } from "@/server/auth/permissions.catalog";
import { hitRateLimit } from "@/server/auth/rate-limit";
import { TEAM_MEMBER } from "@/server/content/person-name";
import { prisma } from "@/server/db/prisma";
import { brandOwners, PublishingError, TX } from "@/server/services/publishing";
import type { PostMessageBody, PostMessagesDto } from "@/shared";

/**
 * Messages on a post ("Tell the team"). The only file that reads or writes PostMessage. A message never changes the
 * post, its date or its approval, and starts no agent.
 *
 * The client rule is `clientId`: the one client whose conversation a message belongs to, null for the team only. A
 * client's reads all filter on it in the query itself. "Client" is always THE client rule (isClientMember), as it is now.
 *
 * shortcut: some 10 to 13 small reads each time a post is opened, and brandOwners reads everyone in the workspace; read
 * only the people a thread names when a workspace has hundreds.
 * shortcut: one unread line in the bell for each message, and the bell doesn't page unread lines; group them by post
 * when people come back to long lists.
 */
type Scope = { workspaceId: string; brandId: string; userId: string; perms: ReadonlySet<PermissionKey>; clientReviewer: boolean };
type Item = { id: string; title: string; ownerId: string | null };
type Person = { id: string; name: string; client: boolean };

/** shortcut: older messages stay stored but can't be read; page them when a post gets this many. */
const THREAD = 200;
/** shortcut: a fixed hour, so up to twice as many fit around its edge. */
const PER_HOUR = 30;
const NOTICE_TEXT = 140;
const A_CLIENT = "A client";

/** Who works on posts. They, whoever runs the project and whoever looks after the post may answer. */
const WORK_KEYS = ["content.create", "content.approve", "publish.execute"] as const satisfies readonly PermissionKey[];
const ANSWER_KEYS: readonly PermissionKey[] = [...WORK_KEYS, OWN_WORK_KEY];
const holdsAny = (perms: ReadonlySet<PermissionKey>) => ANSWER_KEYS.some((k) => perms.has(k));
const mayAnswer = (scope: Scope, item: Item) => !scope.clientReviewer && (item.ownerId === scope.userId || holdsAny(scope.perms));
/** Looking after the post isn't enough: this also shows who the clients are. */
const mayWriteFirst = (scope: Scope) => !scope.clientReviewer && holdsAny(scope.perms);

const refused = () => new PublishingError("You can't answer or write to this person here.", 403, "message.forbidden");
const notFound = () => new PublishingError("Post not found", 404);

/** The post and everyone who can open it (brand.read, active), named for this reader. */
async function readPost(scope: Scope, itemId: string) {
  const [item, found] = await Promise.all([
    prisma.contentItem.findFirst({ where: { id: itemId, workspaceId: scope.workspaceId, brandId: scope.brandId }, select: { id: true, title: true, ownerId: true } }),
    brandOwners(scope, { reveal: !scope.clientReviewer && scope.perms.has(OWN_WORK_KEY), includeClients: true }),
  ]);
  if (!item) throw notFound();
  // brandOwners numbers people without a name over everyone: a client would learn from "(2)" that someone else is there.
  const people = found.map(({ id, name, client }): Person => {
    const nameless = name === TEAM_MEMBER || name.startsWith(`${TEAM_MEMBER} (`);
    return { id, client: !!client, name: !nameless ? name : client && !scope.clientReviewer ? A_CLIENT : scope.clientReviewer ? TEAM_MEMBER : name };
  });
  return { item, people };
}

/**
 * Who a new message to the team reaches, without its sender: whoever looks after the post; else the people who run the
 * project; else the people who work on posts. Empty: nobody else is there.
 */
async function teamFor(scope: Scope, item: Item, people: Person[]): Promise<{ kind: PostMessagesDto["toKind"]; people: Person[] }> {
  const staff = people.filter((p) => !p.client && p.id !== scope.userId);
  const owner = staff.filter((p) => p.id === item.ownerId);
  if (owner.length) return { kind: "owner", people: owner };
  const holding = async (...sets: (readonly PermissionKey[])[]) => {
    const ids = (await Promise.all(sets.map((keys) => keyHolders(prisma, scope.workspaceId, scope.brandId, keys, { clients: false, activeOnly: true })))).flat();
    return staff.filter((p) => ids.includes(p.id));
  };
  const admins = await holding(["brand.read", OWN_WORK_KEY]);
  if (admins.length) return { kind: "admins", people: admins };
  return { kind: "workers", people: await holding(...WORK_KEYS.map((k) => ["brand.read", k] as const)) };
}

/** What the team wrote to this client first: the only messages a client may answer. */
const startedWith = (clientId: string) => ({ clientId, authorId: { not: clientId }, replyToId: null });

/** Can this person still get and answer what a client writes back to them? */
async function stillAnswers(scope: Scope, item: Item, people: Person[], userId: string) {
  if (!people.some((p) => p.id === userId && !p.client)) return false;
  return item.ownerId === userId || holdsAny(await effectivePermissions(scope.workspaceId, userId, scope.brandId));
}

/** Two names a person can't tell apart in the choice: capitals and spaces don't count, accents do. */
const sameName = (name: string) => name.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();

/** The clients this reader may write to first. The address is read here, and only for those who share their name with another. */
async function clientsFor(scope: Scope, people: Person[]): Promise<PostMessagesDto["clients"]> {
  if (!mayWriteFirst(scope)) return [];
  const clients = people.filter((p) => p.client).sort((a, b) => a.name.localeCompare(b.name));
  const twice = clients.filter((c) => clients.some((o) => o.id !== c.id && sameName(o.name) === sameName(c.name))).map((c) => c.id);
  const emails = new Map(twice.length ? (await prisma.user.findMany({ where: { id: { in: twice } }, select: { id: true, email: true } })).map((u) => [u.id, u.email]) : []);
  return clients.map(({ id, name }) => ({ id, name, ...(emails.has(id) ? { email: emails.get(id)! } : {}) }));
}

/** The thread as this person may read it: a client, only their own conversation. */
export async function readPostMessages(scope: Scope, itemId: string): Promise<PostMessagesDto> {
  const [{ item, people }, found] = await Promise.all([
    readPost(scope, itemId),
    prisma.postMessage.findMany({
      where: { contentItemId: itemId, ...(scope.clientReviewer ? { clientId: scope.userId } : {}) },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: THREAD + 1,
    }),
  ]);
  const rows = found.slice(0, THREAD).reverse();
  const byId = new Map(people.map((p) => [p.id, p]));
  const nameOf = (id: string, clientId: string | null) => byId.get(id)?.name ?? (id === clientId ? A_CLIENT : TEAM_MEMBER);
  const answers = mayAnswer(scope, item);
  const writers = scope.clientReviewer ? [...new Set(rows.filter((m) => m.authorId !== scope.userId && !m.replyToId).map((m) => m.authorId))] : [];
  const [team, clients, able] = await Promise.all([
    teamFor(scope, item, people),
    clientsFor(scope, people),
    Promise.all(writers.map(async (id) => ((await stillAnswers(scope, item, people, id)) ? [id] : []))).then((ids) => new Set(ids.flat())),
  ]);
  const to = team.people.map((p) => p.name);
  const answerTo = (m: (typeof rows)[number]): PostMessagesDto["messages"][number]["answerTo"] => {
    if (scope.clientReviewer) {
      if (!writers.includes(m.authorId) || m.replyToId) return null;
      const names = able.has(m.authorId) ? [nameOf(m.authorId, null)] : to;
      return names.length ? { names, client: false } : null;
    }
    const target = byId.get(m.clientId ?? m.authorId);
    return answers && target && target.id !== scope.userId ? { names: [target.name], client: target.client } : null;
  };
  return {
    messages: rows.map((m) => {
      const mine = m.authorId === scope.userId;
      const forClient = !scope.clientReviewer && !!m.clientId && m.clientId !== m.authorId;
      return {
        id: m.id, body: m.body, at: m.createdAt.toISOString(), by: nameOf(m.authorId, m.clientId), mine, byClient: m.clientId === m.authorId, gone: !byId.has(m.authorId),
        to: (mine || forClient) && m.toId ? nameOf(m.toId, m.clientId) : null, forClient, answerTo: answerTo(m),
      };
    }),
    more: found.length > THREAD,
    to,
    toKind: team.kind,
    clients,
  };
}

/** Who a message goes to and how it is stored, checked at this moment; or the refusal. Nothing falls back to somebody else than the page said. */
async function route(scope: Scope, item: Item, people: Person[], input: PostMessageBody): Promise<{ to: Person[]; clientId: string | null; replyToId: string | null }> {
  const team = async () => {
    const { people: to } = await teamFor(scope, item, people);
    if (!to.length) throw new PublishingError("Nobody else works on this post yet.", 409, "message.nobody");
    return to;
  };
  if ("clientId" in input && input.clientId !== undefined) {
    const client = people.find((p) => p.id === input.clientId && p.client);
    if (!client) throw new PublishingError("This person isn't a client on this project any more, so your message wasn't sent.", 409, "message.notClient");
    return { to: [client], clientId: client.id, replyToId: null };
  }
  if (!("replyTo" in input) || input.replyTo === undefined) return { to: await team(), clientId: scope.clientReviewer ? scope.userId : null, replyToId: null };
  if (scope.clientReviewer) {
    // Anything but what the team started with them is the same refusal, so it never says whether a message exists.
    const asked = await prisma.postMessage.findFirst({ where: { id: input.replyTo, contentItemId: item.id, ...startedWith(scope.userId) }, select: { id: true, authorId: true } });
    if (!asked) throw refused();
    const writer = people.find((p) => p.id === asked.authorId);
    return { to: writer && (await stillAnswers(scope, item, people, writer.id)) ? [writer] : await team(), clientId: scope.userId, replyToId: asked.id };
  }
  const asked = await prisma.postMessage.findFirst({ where: { id: input.replyTo, contentItemId: item.id }, select: { id: true, authorId: true, clientId: true } });
  if (!asked) throw new PublishingError("Message not found", 404);
  const targetId = asked.clientId ?? asked.authorId;
  if (targetId === scope.userId) throw new PublishingError("This is your own message.", 400, "message.own");
  const target = people.find((p) => p.id === targetId);
  if (!target) throw new PublishingError("This person can't open the post any more, so nobody would get your answer.", 409, "message.gone");
  // A page that says nothing about a client can't write to one, and the other way round.
  if (target.client !== input.client) throw new PublishingError("Who gets this answer has changed. Check it, then send again.", 409, "message.changed");
  return { to: [target], clientId: target.client ? target.id : null, replyToId: asked.id };
}

/** Send a message (its text already cleaned and measured) and tell who it is for. The same requestId again sends nothing. */
export async function sendPostMessage(scope: Scope, itemId: string, input: PostMessageBody): Promise<{ sent: boolean; thread: PostMessagesDto }> {
  const { item, people } = await readPost(scope, itemId);
  const key = { contentItemId: item.id, authorId: scope.userId, requestId: input.requestId };
  const replay = async () => ({ sent: false, thread: await readPostMessages(scope, itemId) });
  if (await prisma.postMessage.findUnique({ where: { contentItemId_authorId_requestId: key }, select: { id: true } })) return replay();

  const first = "clientId" in input && input.clientId !== undefined;
  const answer = "replyTo" in input && input.replyTo !== undefined;
  if (first && !mayWriteFirst(scope)) throw refused();
  if (answer && !scope.clientReviewer && !mayAnswer(scope, item)) throw refused();
  if (!(await hitRateLimit(`post-messages:${scope.workspaceId}:${scope.userId}`, PER_HOUR, 3_600_000)).allowed) {
    throw new PublishingError("You've sent many messages in the last hour. Try again later.", 429, "message.limit");
  }
  const { to, clientId, replyToId } = await route(scope, item, people, input);
  // Whole characters: half an emoji isn't valid in jsonb, and the message would never go through.
  const said = { itemId: item.id, title: item.title, text: [...input.text].slice(0, NOTICE_TEXT).join("") };
  // Whoever looks after the post hears that a colleague wrote to a client. Named without `reveal`: they may not see any part of an address.
  const owner = first ? people.find((p) => p.id === item.ownerId && !p.client && p.id !== scope.userId) : undefined;
  const clientName = owner && ((await prisma.user.findUnique({ where: { id: clientId! }, select: { name: true } }))?.name?.trim() || A_CLIENT);
  try {
    await prisma.$transaction(async (tx) => {
      const { id } = await tx.postMessage.create({ data: { ...key, toId: to.length === 1 ? to[0]!.id : null, clientId, replyToId, body: input.text }, select: { id: true } });
      const notice = (userId: string, data: Prisma.InputJsonObject) => ({
        userId, workspaceId: scope.workspaceId, brandId: scope.brandId, kind: "POST_NOTICE" as const, actorId: scope.userId, data, dedupeKey: `POST_NOTICE:${userId}:${id}`,
      });
      await tx.notification.createMany({
        data: [
          // forClient is what a client may read in their bell: decided for each person, never for the message.
          ...to.map((p) => notice(p.id, { event: replyToId ? "answer" : "message", ...said, ...(p.client ? { forClient: true } : {}) })),
          ...(owner ? [notice(owner.id, { event: "toClient", ...said, clientId, clientName: clientName! })] : []),
        ],
      });
    }, TX);
  } catch (error) {
    const code = error instanceof Prisma.PrismaClientKnownRequestError ? error.code : null;
    if (code === "P2002") return replay(); // the same request twice at once
    if (code === "P2003") throw notFound(); // the post was deleted meanwhile
    throw error;
  }
  return { sent: true, thread: await readPostMessages(scope, itemId) };
}
