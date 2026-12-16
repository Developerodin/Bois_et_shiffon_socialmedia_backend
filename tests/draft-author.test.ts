import { describe, expect, it, vi } from "vitest";
import { draftWords, personDrafts, sentBack, standingOf } from "@/server/content/draft-author";

const body = (over: object = {}) => ({ hook: "", caption: "Oak, oiled by hand.\n\nSave it.", hashtags: ["#oak", "#table"], slides: [], script: [], pinTitle: "", altText: "", photoKeys: ["a.jpg"], ...over });
const post = (createdBy: string, b: object, over: object = {}) => ({ id: "i1", channel: "INSTAGRAM_POST", studio: false, versions: [{ createdBy, body: b }], ...over });
const db = (agent: object[]) => ({ contentVersion: { findMany: vi.fn(async () => agent.map((b) => ({ contentItemId: "i1", body: b }))) } });
const isPersons = async (p: ReturnType<typeof post>, agent: object[]) => (await personDrafts(db(agent) as never, [p])).has("i1");

describe("who wrote a draft", () => {
  it("an agent's version is the agent's, without a read", async () => {
    const d = db([]);
    expect((await personDrafts(d as never, [post("agent", body())])).size).toBe(0);
    expect(d.contentVersion.findMany).not.toHaveBeenCalled();
  });
  it("a post no agent wrote is the person's", async () => expect(await isPersons(post("u1", body()), [])).toBe(true));
  it("changed words make an agent's draft the person's", async () => {
    expect(await isPersons(post("u1", body({ caption: "Oak, oiled twice." })), [body()])).toBe(true);
    expect(await isPersons(post("u1", body({ hashtags: ["#oak"] })), [body()])).toBe(true);
    expect(await isPersons(post("u1", body({ pinTitle: "Oak" })), [body()])).toBe(true);
  });
  it("pictures, alt text, a video, products, notes, spacing and hashtag order don't", async () => {
    for (const over of [{ photoKeys: ["b.jpg", "a.jpg"] }, { altText: "A table" }, { videoKey: "v.mp4" }, { productIds: ["p1"] }, { hook: "H" }, { slides: ["one"] }, { pinLink: "https://x.example" }, { caption: " Oak, oiled  by hand.\r\n\r\nSave it. " }, { hashtags: ["table", "Oak"] }]) {
      expect(await isPersons(post("u1", body(over)), [body()])).toBe(false);
    }
  });
  it("an agent's words put back after a person's edit are the agent's again", async () => expect(await isPersons(post("u1", body()), [body(), body({ caption: "Other" })])).toBe(false));
  it("studio reels and stories never count", async () => {
    expect(await isPersons(post("u1", body(), { studio: true }), [])).toBe(false);
    expect(await isPersons(post("u1", body(), { channel: "INSTAGRAM_STORY" }), [])).toBe(false);
  });
  it("a pin without a title posts its hook as the title, so that counts as its words; elsewhere the hook is a note", async () => {
    const pin = (b: object) => post("u1", b, { channel: "PINTEREST_PIN" });
    expect(await isPersons(pin(body({ hook: "Minus half" })), [body({ hook: "Oak" })])).toBe(true);
    expect(await isPersons(pin(body({ pinTitle: "Oak table", hook: "Other" })), [body({ pinTitle: "Oak table", hook: "Oak" })])).toBe(false);
    expect(await isPersons(pin(body({ pinTitle: "Oak" })), [body({ hook: "Oak" })])).toBe(false);
  });
  it("an empty body reads without failing", () => expect(draftWords("INSTAGRAM_POST", null)).toBe(draftWords("INSTAGRAM_POST", {})));
});

describe("the status a draft reads at", () => {
  it("only a person's draft at review that nobody sent back reads as awaiting", () => {
    expect(standingOf("DRAFT_REVIEW", true, false)).toBe("AWAITING_APPROVAL");
    expect(standingOf("DRAFT_REVIEW", true, true)).toBe("DRAFT_REVIEW");
    expect(standingOf("DRAFT_REVIEW", false, false)).toBe("DRAFT_REVIEW");
    expect(standingOf("APPROVED", true, false)).toBe("APPROVED");
  });
  it("sent back: the newest decision, on this version", () => {
    expect(sentBack({ verdict: "CHANGES_REQUESTED", contentVersionId: "v2" }, "v2")).toBe(true);
    expect(sentBack({ verdict: "CHANGES_REQUESTED", contentVersionId: "v1" }, "v2")).toBe(false);
    expect(sentBack(null, "v2")).toBe(false);
  });
});
