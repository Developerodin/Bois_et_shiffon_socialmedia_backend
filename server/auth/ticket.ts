import { createHash } from "node:crypto";
import { jwtVerify, SignJWT, type JWTPayload } from "jose";

/**
 * Short-lived signed tickets: proof of one finished step, carried by the browser or the app to the next one. Each kind
 * has its own key and audience, so one kind never passes as another, and none passes as a session or phone token (those
 * are encrypted, under other keys).
 */
const KINDS = {
  /** A phone number proven by text message (mobile-auth.ts). Key and audience stay as they are: the app may hold one. */
  phone: { key: "phone-ticket", audience: "phone-link", ttl: "20m" },
  /** A suspended person who proved who they are (suspended-report.ts). */
  suspended: { key: "suspended-report-ticket", audience: "suspended-report", ttl: "30m" },
} as const;
type Kind = keyof typeof KINDS;

const keyOf = (kind: Kind) => createHash("sha256").update(`${KINDS[kind].key}:${process.env.AUTH_SECRET}`).digest();

export const signTicket = (kind: Kind, claims: JWTPayload) =>
  new SignJWT(claims).setProtectedHeader({ alg: "HS256" }).setAudience(KINDS[kind].audience).setExpirationTime(KINDS[kind].ttl).sign(keyOf(kind));

/** The ticket's claims, or null when it is expired, changed or of another kind. */
export const readTicket = (kind: Kind, ticket: string): Promise<JWTPayload | null> =>
  jwtVerify(ticket, keyOf(kind), { audience: KINDS[kind].audience, algorithms: ["HS256"] }).then((r) => r.payload, () => null);
