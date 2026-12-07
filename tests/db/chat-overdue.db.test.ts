import { beforeAll, describe, expect, it, vi } from "vitest";
import type { ContentStatus } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { isOverdue } from "@/shared";

vi.mock("@/server/auth/permissions", async (orig) => ({ ...(await orig<object>()), effectivePermissions: vi.fn(async () => new Set(["brand.read"])) }));

import { chatTools } from "@/server/chat/tools";

/**
 * The chat's overdueCount against Postgres is the shared isOverdue rule counted over every post of the brand: the
 * Overview's number, whatever rows the list shows.
 */
let ws: string;
let brand: string;
const H = 3_600_000;

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-chat-overdue" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "B" } })).id;
  const now = Date.now();
  const rows: { status: ContentStatus; at: number | null; byHand?: boolean; channel?: "PINTEREST_PIN" }[] = [
    { status: "PLANNED", at: -48 }, { status: "BRIEF_READY", at: -2 }, { status: "DRAFT_REVIEW", at: -1, channel: "PINTEREST_PIN" },
    { status: "AWAITING_APPROVAL", at: -5 }, { status: "AWAITING_APPROVAL", at: 5 }, { status: "APPROVED", at: -0.1 },
    { status: "SCHEDULED", at: -3 }, { status: "SCHEDULED", at: -0.2 }, { status: "BLOCKED", at: -3 }, { status: "PUBLISHED", at: -3 }, { status: "CANCELLED", at: -3 },
    { status: "APPROVED", at: -3, byHand: true }, { status: "PLANNED", at: null }, { status: "APPROVED", at: 24 },
    // Closed by-hand stories whose time passed: not overdue, for the chat's query and for isOverdue alike.
    { status: "PUBLISHED", at: -3, byHand: true }, { status: "REVIEWED", at: -3, byHand: true },
    { status: "REJECTED", at: -3, byHand: true }, { status: "CANCELLED", at: -3, byHand: true },
  ];
  await prisma.contentItem.createMany({
    data: rows.map((r, i) => ({ workspaceId: ws, brandId: brand, title: `p${i}`, channel: r.channel ?? "INSTAGRAM_POST", status: r.status, byHand: r.byHand ?? false, scheduledFor: r.at === null ? null : new Date(now + r.at * H) })),
  });
});

describe("listPosts overdueCount", () => {
  const list = (input: object) =>
    (chatTools({ workspaceId: ws, brandId: brand, userId: "u" }).listPosts.execute as unknown as (i: object, o: object) => Promise<Record<string, unknown>>)(
      { status: "upcoming", limit: 1, ...input }, { toolCallId: "t", messages: [] });

  it("equals isOverdue over every post of the brand, and awaitingApprovalCount every post awaiting approval", async () => {
    const all = await prisma.contentItem.findMany({ where: { brandId: brand }, select: { status: true, scheduledFor: true, byHand: true } });
    const expected = all.filter((p) => isOverdue({ status: p.status, scheduledFor: p.scheduledFor?.toISOString() ?? null, byHand: p.byHand }, new Date())).length;
    expect(expected).toBe(7); // the SCHEDULED post 3 h late counts; the one 12 min late is still in its grace
    expect(await list({})).toMatchObject({ overdueCount: expected, awaitingApprovalCount: 2, timeZone: "UTC", timeZoneSet: false });
    expect(await list({ status: "published" })).toMatchObject({ overdueCount: expected });
    expect(await list({ channel: "PINTEREST_PIN" })).toMatchObject({ overdueCount: 1, awaitingApprovalCount: 0 });
  });
});
