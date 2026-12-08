import { cookies } from "next/headers";
import { z } from "zod";
import { SHELL_COOKIE_BRAND, SHELL_COOKIE_MAX_AGE, SHELL_COOKIE_WORKSPACE } from "@/shared";
import { fromAccessError } from "@/server/api/http-error";
import { accountErrorResponse, invalid } from "@/server/api/workspace-route";
import { requestUserId } from "@/server/auth/request-user";
import { acceptInvitation } from "@/server/services/accounts";

const Body = z.object({ token: z.string().min(10), name: z.string().trim().max(80).optional(), password: z.string().max(200).optional(), code: z.string().trim().max(16).optional() });

export async function POST(request: Request) {
  const body = Body.safeParse(await request.json().catch(() => null));
  if (!body.success) return invalid("Invalid request");
  try {
    // A failed session check is a 503 (fromAccessError), never "signed out".
    const joined = await acceptInvitation({ ...body.data, signedInUserId: await requestUserId(request) }, request);
    // Open what they were invited to on first sign-in (not their own empty workspace).
    const cookieStore = await cookies();
    const opts = { httpOnly: true, sameSite: "lax" as const, path: "/", maxAge: SHELL_COOKIE_MAX_AGE };
    cookieStore.set(SHELL_COOKIE_WORKSPACE, joined.workspaceId, opts);
    if (joined.brandId) cookieStore.set(SHELL_COOKIE_BRAND, joined.brandId, opts);
    else cookieStore.delete(SHELL_COOKIE_BRAND);
    return Response.json({ ok: true });
  } catch (error) {
    return accountErrorResponse(error) ?? fromAccessError(error);
  }
}
