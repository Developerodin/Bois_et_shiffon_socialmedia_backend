import { createServer, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

/** The real storage client against a server that takes the request and never answers. */
const open = new Set<Socket>();
let server: Server;
beforeAll(async () => {
  server = createServer(() => {});
  server.on("connection", (s) => {
    open.add(s);
    s.on("close", () => open.delete(s));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  vi.stubEnv("STORAGE_ENDPOINT", `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  vi.stubEnv("STORAGE_REGION", "us-east-1");
  vi.stubEnv("STORAGE_ACCESS_KEY_ID", "test");
  vi.stubEnv("STORAGE_SECRET_ACCESS_KEY", "test");
});
afterAll(async () => {
  vi.unstubAllEnvs();
  for (const s of open) s.destroy();
  await new Promise((r) => server.close(r));
});

vi.mock("@/server/db/prisma", () => {
  // Every other check fails at once: they read in transactions.
  const none = () => Promise.resolve([]);
  return { prisma: new Proxy({}, { get: (_, key) => (key === "$transaction" ? () => Promise.reject(new Error("no database here")) : String(key).startsWith("$") ? none : new Proxy({}, { get: () => none })) }) };
});

it("a storage check that gets no answer is cut off, its connection closed", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const { platformHealth } = await import("@/server/services/platform-health");
  expect((await platformHealth()).rows.find((r) => r.key === "storage")).toMatchObject({ status: "down", detail: "Storage did not answer in time" });
  await vi.waitFor(() => expect(open.size).toBe(0), { timeout: 1_000 });
  log.mockRestore();
}, 10_000);
