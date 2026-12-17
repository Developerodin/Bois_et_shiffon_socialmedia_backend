import { createECDH, randomBytes } from "node:crypto";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ notices: vi.fn(), browsers: vi.fn(), forget: vi.fn(), unread: vi.fn(), send: vi.fn() }));
vi.mock("@/server/db/prisma", () => ({ prisma: { $queryRaw: m.unread, notification: { findMany: m.notices }, pushSubscription: { findMany: m.browsers, deleteMany: m.forget } } }));
vi.mock("@/server/tasks/access", () => ({ visibleNotificationsSql: vi.fn() }));
vi.mock("web-push", async (orig) => ({ ...(await orig<object>()), sendNotification: m.send }));

import { generateRequestDetails, generateVAPIDKeys } from "web-push";
// @ts-expect-error: no types; web-push's own dependency, here only to read a message back as the browser would
import ece from "http_ece";
import { keyIdOf, PushSubscriptionInput } from "@/server/notifications/push-subscriptions";
import { pushText, runPush } from "@/server/notifications/web-push";

const vapid = generateVAPIDKeys();
const browser = createECDH("prime256v1");
const p256dh = browser.generateKeys("base64url");
const auth = randomBytes(16).toString("base64url");
const endpoint = "https://fcm.googleapis.com/fcm/send/SECRET-address";

describe("pushText", () => {
  it("names the business and what it needs, with the count for drafts", () => {
    const t = (event: string, count = 0) => pushText(event, count, "Oak & Co");
    expect(t("ideas", 4)).toBe("Oak & Co: ideas are waiting for your approval");
    expect(t("plan")).toBe("Oak & Co: a plan is waiting for your approval");
    expect(t("briefs")).toBe("Oak & Co: briefs are waiting for your approval");
    expect(t("drafts", 3)).toBe("Oak & Co: the workflow is finished. 3 drafts are waiting for approval");
    expect(t("drafts", 1)).toBe("Oak & Co: the workflow is finished. 1 draft is waiting for approval");
    expect(t("drafts", 0)).toBe("Oak & Co: the workflow is finished");
    expect(t("blocked", 2)).toBe("Oak & Co: 2 drafts need fixes before approval");
    expect(t("blocked", 1)).toBe("Oak & Co: 1 draft needs fixes before approval");
    expect(t("failed")).toBe("Oak & Co: a workflow step failed");
    expect(t("attention")).toBe("Oak & Co: a workflow stopped and needs your attention");
  });

  it("cuts a long name, and has nothing to say about a start, a cancel or an event it doesn't know", () => {
    expect(pushText("failed", 0, "n".repeat(200))).toBe(`${"n".repeat(60)}: a workflow step failed`);
    for (const e of ["started", "cancelled", "newer"]) expect(pushText(e, 1, "Oak")).toBeNull();
  });
});

describe("PushSubscriptionInput", () => {
  const ok = (over: object) => PushSubscriptionInput.safeParse({ endpoint, p256dh, auth, ...over }).success;

  it("takes each browser's push service", () => {
    for (const e of [endpoint, "https://updates.push.services.mozilla.com/wpush/v2/x", "https://wns2-par02p.notify.windows.com/w/?token=x", "https://web.push.apple.com/x"]) expect(ok({ endpoint: e }), e).toBe(true);
  });

  it("refuses any other address, and keys of the wrong shape", () => {
    for (const e of [
      "http://fcm.googleapis.com/x", "https://fcm.googleapis.com:8443/x", "https://user@fcm.googleapis.com/x", "https://evil-push.apple.com.example/x", "https://notpush.apple.com/x",
      "https://push.apple.com.evil.example/x", "https://localhost/x", "https://127.0.0.1/x", "https://fcm.googleapis.com.evil.example/x", "https://evil.example/#.push.apple.com", "nonsense", `${endpoint}${"x".repeat(2048)}`,
    ]) expect(ok({ endpoint: e }), e).toBe(false);
    expect(ok({ p256dh: p256dh.slice(1) })).toBe(false);
    expect(ok({ p256dh: `A${p256dh.slice(1)}` })).toBe(false); // not an uncompressed point
    expect(ok({ auth: `${auth}A` })).toBe(false);
  });
});

describe("runPush", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("VAPID_PUBLIC_KEY", vapid.publicKey);
    vi.stubEnv("VAPID_PRIVATE_KEY", vapid.privateKey);
    vi.stubEnv("VAPID_SUBJECT", "https://app.example");
    m.notices.mockResolvedValue([{ id: "n1", userId: "u1", workspaceId: "w1", brandId: "b1", workflowId: "wf1", data: { event: "plan", count: 2 }, brand: { displayName: "Oak" }, user: { sessionVersion: 3 } }]);
    m.browsers.mockResolvedValue([{ id: "s1", endpoint, p256dh, auth }]);
    m.unread.mockResolvedValue([{ id: "n1" }]);
    m.send.mockResolvedValue({ statusCode: 201 });
  });
  afterEach(() => vi.unstubAllEnvs());

  it("sends the text and the three ids, to this key's and these sign-ins' browsers", async () => {
    await runPush({ noticeIds: ["n1"] });
    expect(m.browsers.mock.calls[0]![0].where).toEqual({ userId: "u1", keyId: keyIdOf(vapid.publicKey), sessionVersion: 3, updatedAt: { gte: expect.any(Date) } });
    const [sub, body, options] = m.send.mock.calls[0]!;
    expect(sub).toEqual({ endpoint, keys: { p256dh, auth } });
    expect(JSON.parse(body)).toEqual({ title: "Oak: a plan is waiting for your approval", workspace: "w1", brand: "b1", workflow: "wf1" });
    expect(options).toMatchObject({ TTL: 86_400, urgency: "normal", topic: "wf1", timeout: 10_000 });
  });

  it("sends nothing once the notice is read or hidden from the person", async () => {
    m.unread.mockResolvedValue([]);
    await runPush({ noticeIds: ["n1"] });
    expect(m.send).not.toHaveBeenCalled();
  });

  it.each([404, 410])("forgets a browser that is gone (%i)", async (statusCode) => {
    m.send.mockRejectedValue({ statusCode });
    await runPush({ noticeIds: ["n1"] });
    expect(m.forget).toHaveBeenCalledWith({ where: { id: "s1" } });
  });

  it.each([{ statusCode: 403 }, { statusCode: 429 }, { statusCode: 500 }, new Error(`Socket timeout ${endpoint}`)])("keeps the browser after any other failure, and logs neither the address nor the text", async (error) => {
    m.send.mockRejectedValue(error);
    await expect(runPush({ noticeIds: ["n1"] })).resolves.toBeUndefined();
    expect(m.forget).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain("fcm.googleapis.com");
    expect(logged).not.toMatch(/SECRET|Oak|plan is waiting/);
  });
});

it("web-push itself: the request has our headers, and the browser's keys read the message back", () => {
  const body = JSON.stringify({ title: "Oak: a plan is waiting for your approval" });
  const r = generateRequestDetails({ endpoint, keys: { p256dh, auth } }, body, { vapidDetails: { ...vapid, subject: "https://app.example" }, TTL: 86_400, topic: "cmxmxvm140001v6pshd1i83x0" });
  expect(r.headers).toMatchObject({ TTL: 86_400, Topic: "cmxmxvm140001v6pshd1i83x0", "Content-Encoding": "aes128gcm" });
  expect(r.headers.Authorization).toMatch(/^vapid t=/);
  expect(ece.decrypt(r.body, { version: "aes128gcm", privateKey: browser, authSecret: auth }).toString()).toBe(body);
});
