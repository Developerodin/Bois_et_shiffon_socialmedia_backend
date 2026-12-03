import { describe, expect, it } from "vitest";
import { afterCursor, ConversationListQuery, conversationListWhere, nextCursorOf } from "@/server/crm/conversations";
import { PublishingError } from "@/server/services/publishing";

/** GET …/crm/conversations: the list's filter and its cursor. */
const s = { workspaceId: "w1", brandId: "b1" };
const where = (q: Record<string, string>) => conversationListWhere(s, ConversationListQuery.parse(q));

describe("the conversation list", () => {
  it("is always the brand's; a customer and a subject narrow it", () => {
    expect(where({})).toEqual({ workspaceId: "w1", brandId: "b1", AND: [] });
    expect(where({ customerId: "c1" })).toMatchObject({ workspaceId: "w1", brandId: "b1", customerId: "c1" });
    expect(where({ customerId: "c1", q: " Sofa " })).toMatchObject({ customerId: "c1", subject: { contains: "Sofa", mode: "insensitive" } });
  });

  it("searches the subject only, with % and _ matching themselves", () => {
    const w = where({ q: "50%_off" });
    expect(w.subject).toEqual({ contains: "50\\%\\_off", mode: "insensitive" });
    expect(JSON.stringify(w)).not.toContain("identities");
    expect(JSON.stringify(w)).not.toContain("displayName");
  });

  it("refuses a 1-character search without repeating it; a blank one lists everything", () => {
    const e = (() => {
      try {
        where({ q: " x " });
      } catch (err) {
        return err;
      }
    })();
    expect(e).toBeInstanceOf(PublishingError);
    expect((e as PublishingError).status).toBe(400);
    expect((e as PublishingError).message).not.toContain("x ");
    expect(where({ q: "   " }).subject).toBeUndefined();
  });

  it("caps the inputs", () => {
    expect(ConversationListQuery.safeParse({ q: "a".repeat(101) }).success).toBe(false);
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
