import { adminOnly } from "@/server/api/admin-route";

/** Does nothing: the workspace's own reads record the view. Kept for one release, for a web deployed before it stopped calling this. */
export async function POST(request: Request) {
  const admin = await adminOnly(request);
  if (admin instanceof Response) return admin;
  return Response.json({ ok: true });
}
