import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";

/** Meta's version is named in one file, and nothing builds a request form Meta has ended (`/?ids=`, `method=GET` in a POST). */
const files = ["server", "app", "worker", "scripts"].flatMap((dir) =>
  readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => /\.(ts|mts|mjs)$/.test(f)).map((f) => path.join(dir, f)));
const having = (re: RegExp) => files.filter((f) => re.test(readFileSync(f, "utf8"))).map((f) => f.replaceAll("\\", "/"));

it("only meta-version.ts names the version", () => {
  expect(files.length).toBeGreaterThan(300);
  expect(having(/(graph\.facebook|graph\.instagram|www\.facebook)\.com\/(v\d|\$\{META_GRAPH_VERSION)/)).toEqual(["server/integrations/meta-version.ts"]);
}, 30_000);

it("nothing reads several ids at the root, or turns a POST into a GET", () => {
  expect(having(/GRAPH\}\/?\?[^\n]*\bids\b/)).toEqual([]);
  expect(having(/form\(\{ method: "GET"/)).toEqual([]);
});
