import { expect, it } from "vitest";
import { lastQuestions } from "@/server/agents/definitions/geo";
import { prisma } from "@/server/db/prisma";

/** GEO asks the last real report's questions again: the lookup reads a string inside metrics, so it needs a real Postgres. */
it("finds this brand's latest full list for the same site, name, languages and prompt, and nothing else's", async () => {
  const workspaceId = (await prisma.workspace.create({ data: { name: "W", slug: "w-geo-questions" } })).id;
  const [a, b] = await Promise.all(["a", "b"].map((slug) => prisma.brand.create({ data: { workspaceId, slug, displayName: slug } })));
  const key = JSON.stringify(["shop.fr", 'Bois & "Chiffons"', ["fr"], "2"]);
  const five = (word: string) => Array.from({ length: 5 }, (_, i) => ({ question: `${word} ${i}` }));
  const save = (brandId: string, day: number, metrics: object, kind: "GEO" | "SEO" = "GEO") =>
    prisma.auditReport.create({ data: { workspaceId, brandId, kind, score: 50, summary: "s", findings: [], metrics, createdAt: new Date(Date.UTC(2026, 11, day)) } });
  await save(a!.id, 1, { questionsFor: key, questions: five("older") });
  await save(a!.id, 2, { questionsFor: key, questions: five("latest") });
  await save(a!.id, 3, { questions: [{ question: "a mock report's" }] });
  await save(a!.id, 4, { questionsFor: "another site", questions: five("another site") });
  await save(b!.id, 5, { questionsFor: key, questions: five("another brand") });

  const ask = (brandId: string, k = key) => lastQuestions({ workspaceId, brandId }, k);
  expect(await ask(a!.id)).toEqual(five("latest").map((q) => q.question));
  expect(await ask(a!.id, "changed")).toBeNull();
  await save(b!.id, 6, { questionsFor: key, questions: five("short").slice(0, 3) });
  expect(await ask(b!.id)).toHaveLength(3);
  await save(b!.id, 7, { questionsFor: key, questions: five("too short").slice(0, 2) });
  expect(await ask(b!.id)).toBeNull();
});
