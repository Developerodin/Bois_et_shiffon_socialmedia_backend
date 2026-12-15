import type { AdminHealth } from "@/shared";
import { adminOnly } from "@/server/api/admin-route";
import { platformHealth } from "@/server/services/platform-health";

/** Platform admin → whether the database, AI, background jobs, e-mail and storage are working. The public liveness check stays /api/v1/health. */
export async function GET(request: Request) {
  const admin = await adminOnly(request);
  if (admin instanceof Response) return admin;
  return Response.json((await platformHealth()) satisfies AdminHealth);
}
