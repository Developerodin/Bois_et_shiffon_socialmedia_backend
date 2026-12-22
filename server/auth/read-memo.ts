import { AsyncLocalStorage } from "node:async_hooks";

/**
 * A request-scoped memo for access reads (memberRole, brandGrant): inside withReadMemo the same read with the same ids
 * runs once, and every caller shares its promise. /me/shell uses it so the brand list, the brand check, both permission
 * sets and the role label share one member read instead of four. Outside withReadMemo nothing is cached.
 * Failure modes: a failed read stays failed for the rest of that request (its callers fail anyway). A write inside the
 * scope that changes a member or grant isn't seen by later reads, so wrap only handlers that don't change access.
 */
const store = new AsyncLocalStorage<Map<string, Promise<unknown>>>();

export const withReadMemo = <T>(fn: () => Promise<T>): Promise<T> => store.run(new Map(), fn);

export function memoRead<T>(key: string, read: () => PromiseLike<T>): PromiseLike<T> {
  const memo = store.getStore();
  if (!memo) return read();
  let hit = memo.get(key) as Promise<T> | undefined;
  if (!hit) memo.set(key, (hit = Promise.resolve(read())));
  return hit;
}
