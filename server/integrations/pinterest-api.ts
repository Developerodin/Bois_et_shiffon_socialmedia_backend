/**
 * Where every Pinterest API call goes: production (default) or Pinterest's API Sandbox, from PINTEREST_API_BASE.
 * Apps on Trial access may only create Pins in the sandbox. Sandbox Pins and boards are separate from production and
 * only the developer sees them. Tokens are per environment too (a production token is refused by the sandbox and the
 * other way round), so OAuth's token calls use this base as well, and changing it means reconnecting every Pinterest
 * account. Only the two Pinterest hosts are accepted: a typo must never send an account's token anywhere else.
 * Read on every call (a string parse) and once at startup (instrumentation.ts, worker/main.ts) so a bad value stops
 * the app instead of failing on the first Pin.
 */
export const PINTEREST_PRODUCTION = "https://api.pinterest.com/v5";
export const PINTEREST_SANDBOX = "https://api-sandbox.pinterest.com/v5";
const ORIGINS = [new URL(PINTEREST_PRODUCTION).origin, new URL(PINTEREST_SANDBOX).origin];

export function pinterestApi(): string {
  // Read by name (not process.env[name]) so Next's bundles see it.
  const raw = process.env.PINTEREST_API_BASE?.trim();
  if (!raw) return PINTEREST_PRODUCTION;
  let u: URL | null = null;
  try {
    u = new URL(raw);
  } catch {
    u = null;
  }
  const ok = u && ORIGINS.includes(u.origin) && !u.username && !u.password && !u.search && !u.hash && /^\/v5\/?$/.test(u.pathname);
  if (!ok) throw new Error(`PINTEREST_API_BASE must be ${PINTEREST_PRODUCTION} or ${PINTEREST_SANDBOX}`);
  return `${u!.origin}/v5`;
}
