import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearTtlCache, ttlCached } from "@/server/usage/ttl-cache";

beforeEach(() => {
  vi.useFakeTimers();
  clearTtlCache();
});
afterEach(() => void vi.useRealTimers());

describe("ttlCached", () => {
  it("computes once for readers at the same time and until the time is up", async () => {
    const load = vi.fn(async () => 1);
    await Promise.all([ttlCached("a", 1_000, load), ttlCached("a", 1_000, load)]);
    vi.advanceTimersByTime(999);
    await ttlCached("a", 1_000, load);
    expect(load).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    await ttlCached("a", 1_000, load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("doesn't keep a failure", async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error("down")).mockResolvedValue(2);
    await expect(ttlCached("a", 1_000, load)).rejects.toThrow("down");
    expect(await ttlCached("a", 1_000, load)).toBe(2);
  });

  it("takes the time to keep an answer from the answer", async () => {
    const load = vi.fn(async () => "unknown");
    const read = () => ttlCached("a", (v) => (v === "unknown" ? 10 : 30), load);
    await read();
    vi.advanceTimersByTime(9);
    await read();
    expect(load).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    await read();
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("holds 50 keys at most, oldest out first", async () => {
    const load = vi.fn(async () => 1);
    for (let i = 0; i < 51; i++) await ttlCached(`k${i}`, 1_000, load);
    await ttlCached("k1", 1_000, load);
    expect(load).toHaveBeenCalledTimes(51);
    await ttlCached("k0", 1_000, load);
    expect(load).toHaveBeenCalledTimes(52);
  });
});
