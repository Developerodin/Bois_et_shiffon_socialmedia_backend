import { Prisma } from "@prisma/client";

/**
 * A stand-in for the Prisma client that answers in rounds, to pin which reads wait for one another: every read started
 * before any of them answers is one round (one database round trip). Reads are named "model.operation", raw ones
 * "sql:<table>" (the outermost quoted one, else the first); `answers` gives each its rows ([] without one).
 */
type Answer = (arg: never) => unknown;
const settle = () => new Promise((r) => setTimeout(r));

function steppedDb() {
  const answers: Record<string, Answer> = {};
  let waiting: { name: string; go: () => void }[] = [];
  const read = (name: string, arg: unknown) =>
    new Promise((done, fail) => waiting.push({ name, go: () => { try { done(name in answers ? answers[name]!(arg as never) : []); } catch (e) { fail(e); } } }));
  const raw = (first: Prisma.Sql | TemplateStringsArray, ...values: unknown[]) => {
    const sql = "sql" in first ? first : Prisma.sql(first, ...values);
    let outer = sql.sql;
    while (/\([^()]*\)/.test(outer)) outer = outer.replace(/\([^()]*\)/g, "");
    const table = /FROM "(\w+)"/;
    return read(`sql:${(table.exec(outer) ?? table.exec(sql.sql))?.[1]}`, sql);
  };
  const prisma = new Proxy({}, {
    get: (_, model) => (model === "$queryRaw" ? raw : new Proxy({}, { get: (_m, op) => (arg: unknown) => read(`${String(model)}.${String(op)}`, arg) })),
  });
  /** Runs `run` to its end, answering a round at a time: each round's reads (sorted), and what `run` gave. */
  async function steps<T>(run: () => Promise<T>): Promise<{ steps: string[][]; out: T }> {
    waiting = [];
    let ended = false;
    const out = run().finally(() => (ended = true));
    out.catch(() => {});
    const rounds: string[][] = [];
    for (let idle = 0; idle < 50; ) {
      await settle();
      if (!waiting.length) {
        if (ended) return { steps: rounds, out: await out };
        idle++;
        continue;
      }
      const round = waiting;
      waiting = [];
      rounds.push(round.map((r) => r.name).sort());
      round.forEach((r) => r.go());
    }
    throw new Error(`Never ended after ${JSON.stringify(rounds)}`);
  }
  return { prisma, answers, steps };
}

export const db = steppedDb();
