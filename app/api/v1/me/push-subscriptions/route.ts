import { z } from "zod";
import { problemResponse } from "@/server/api/http-error";
import { requestUserId } from "@/server/auth/request-user";
import { keyIdOf, ownEndpoints, pushKeys, PushSubscriptionInput, subscribe, unsubscribe } from "@/server/notifications/push-subscriptions";

const unauthorized = () => problemResponse({ type: "https://api.brandpilot/errors/unauthorized", title: "Unauthorized", status: 401, detail: "Sign in required" });
const invalid = () => problemResponse({ type: "https://api.brandpilot/errors/validation", title: "Invalid request", status: 422, detail: "That is not a browser subscription this server can send to" });

/** The key to subscribe with (null: push is off here, so no table is read) and the caller's own subscribed browsers. */
export async function GET(request: Request) {
  const userId = await requestUserId(request);
  if (!userId) return unauthorized();
  const publicKey = pushKeys()?.publicKey ?? null;
  return Response.json({ publicKey, endpoints: publicKey ? await ownEndpoints(userId, keyIdOf(publicKey)) : [] }, { headers: { "Cache-Control": "private, no-store" } });
}

/** POST { endpoint, p256dh, auth }: sends the caller's workflow notices to this browser too. */
export async function POST(request: Request) {
  const userId = await requestUserId(request);
  if (!userId) return unauthorized();
  const body = PushSubscriptionInput.safeParse(await request.json().catch(() => null));
  if (!body.success) return invalid();
  const keys = pushKeys();
  if (!keys) return problemResponse({ type: "https://api.brandpilot/errors/conflict", title: "Conflict", status: 409, detail: "Browser notifications are off on this server" });
  await subscribe(userId, body.data, keyIdOf(keys.publicKey));
  return Response.json({ ok: true });
}

/** DELETE { endpoint }: the caller's own browser only; one that isn't there (or isn't theirs) answers the same. */
export async function DELETE(request: Request) {
  const userId = await requestUserId(request);
  if (!userId) return unauthorized();
  const body = z.object({ endpoint: z.string().min(1).max(2048) }).safeParse(await request.json().catch(() => null));
  if (!body.success) return invalid();
  await unsubscribe(userId, body.data.endpoint);
  return Response.json({ ok: true });
}
