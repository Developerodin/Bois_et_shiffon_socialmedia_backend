import { describe, expect, it } from "vitest";
import { afterCursor, ConversationListQuery, conversationListWhere, nextCursorOf } from "@/server/crm/conversations";

/** GET …/crm/conversations: the list's filter and its cursor. */
const s = { workspaceId: "w1", brandId: "b1" };
const where = (q: Record<string, string>) => conversationListWhere(s, ConversationListQuery.parse(q));

describe("the conversation list", () => {
  it("is always the brand's; a customer narrows it", () => {
    expect(where({})).toEqual({ workspaceId: "w1", brandId: "b1", AND: [] });
    expect(where({ customerId: "c1" })).toEqual({ workspaceId: "w1", brandId: "b1", customerId: "c1", AND: [] });
  });

  it("takes no search term: a q in the URL is dropped, never matched", () => {
    expect(ConversationListQuery.parse({ customerId: "c1", q: "sofa" })).toEqual({ customerId: "c1" });
    expect(JSON.stringify(where({ q: "sofa" }))).not.toContain("sofa");
  });

  it("caps the inputs", () => {
    expect(ConversationListQuery.safeParse({ customerId: "c".repeat(41) }).success).toBe(false);
    expect(ConversationListQuery.safeParse({ cursor: "c".repeat(401) }).success).toBe(false);
  });

  it("pages on (lastMessageAt, id) and a bad cursor is a 400", () => {
    const at = new Date("2026-12-01T10:00:00.000Z");
    const next = nextCursorOf({ lastMessageAt: at, id: "k9" }, true)!;
    expect(afterCursor(next)).toEqual([{ OR: [{ lastMessageAt: { lt: at } }, { lastMessageAt: at, id: { lt: "k9" } }] }]);
    expect(nextCursorOf({ lastMessageAt: at, id: "k9" }, false)).toBeNull();
    expect(nextCursorOf(undefined, true)).toBeNull();
    expect(afterCursor(undefined)).toEqual([]);
    expect(() => afterCursor("%%%")).toThrow("Invalid cursor");
  });
});
