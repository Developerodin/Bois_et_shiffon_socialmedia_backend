/** The Authorization header's Bearer token (the phone app), or null. The one rule for what counts as one: requestUserId and adminOnly must agree. */
export function bearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  return header?.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : null;
}
