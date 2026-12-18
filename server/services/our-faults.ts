import { claimTransient, dropTransient, getTransients, putTransient } from "@/server/db/transient";
import { prisma } from "@/server/db/prisma";
import { PROVIDERS, type OAuthProvider } from "@/server/integrations/providers";

/**
 * Faults of ours that stop customers' accounts from being read: a setting missing on one of our servers, or a provider
 * refusing our own app. Work that meets one throws CredentialsUnavailable with the fault's id (reconnect-needed.ts), so
 * the account is never marked; the background job that catches it reports it here, and the console's Health shows it
 * (platform-health.ts). Not reported from page reads, which meet the same fault on every load: the next sync does it
 * (but "linkedin-unclear" is: no sync meets it, and its check runs every 15 minutes at most).
 * Only our own words and settings' names, never a value, an address, a business or a provider's text.
 */
export type FaultId =
  | "askcart-setup" | "askcart-refused" | "credentials-key" | "google-ads-project" | "google-app-internal" | "linkedin-permissions" | "linkedin-unclear" | "mcp-profile" | "meta-app-paused" | "search-console-off" | "x-credits"
  | `keys-missing:${OAuthProvider}` | `keys-refused:${OAuthProvider}`;

/** `warn`: one server lacks it, so another may still do the work; `down`: a provider refuses us wherever we ask from. */
type Fault = { status: "warn" | "down"; text: string; settings: string };

const FIXED = {
  "askcart-setup": { status: "warn", text: "AskCart isn't set up on one of our servers", settings: "ASKCART_URL, ASKCART_SECRET or ASKCART_CLIENT_ID and ASKCART_CLIENT_SECRET" },
  "askcart-refused": { status: "down", text: "AskCart refuses this platform's access", settings: "ASKCART_SECRET or ASKCART_CLIENT_ID and ASKCART_CLIENT_SECRET" },
  "credentials-key": { status: "warn", text: "The key for stored account access is wrong or missing on one of our servers", settings: "CREDENTIALS_ENCRYPTION_KEY" },
  "google-ads-project": { status: "down", text: "Google hasn't approved our project for live Google Ads accounts", settings: "the Google Cloud project" },
  "google-app-internal": { status: "down", text: "Google lets only our own organization's accounts use our app", settings: "the Google Cloud project" },
  "linkedin-permissions": { status: "down", text: "LinkedIn refuses to connect anyone: our app lacks a permission we ask for", settings: "the products on the LinkedIn app, LINKEDIN_SCOPES" },
  "linkedin-unclear": { status: "warn", text: "We can't tell whether LinkedIn lets people connect, so connecting it stays closed", settings: "the \"[linkedin] can't tell\" line in the server log, the redirect URLs on the LinkedIn app, LINKEDIN_REDIRECT_URI" },
  "mcp-profile": { status: "warn", text: "Shopify MCP has no public profile address on one of our servers", settings: "UCP_PROFILE_URL" },
  "meta-app-paused": { status: "down", text: "Meta has paused our app", settings: "the Meta app" },
  "search-console-off": { status: "down", text: "The Search Console API is off in our Google project", settings: "the Google Cloud project" },
  "x-credits": { status: "down", text: "X refuses to post: no credits or spending limit reached", settings: "the credits, the spending limit and the app's access in X's developer console" },
} satisfies Partial<Record<FaultId, Fault>>;

/** Every fault there is, built when asked: providers.ts may still be loading when this module is. */
const faults = () =>
  Object.entries<Fault>({
    ...FIXED,
    ...Object.fromEntries(
      (Object.keys(PROVIDERS) as OAuthProvider[]).flatMap((p) => {
        const { label, envId, envSecret } = PROVIDERS[p];
        const settings = `${envId}, ${envSecret}`;
        return [
          [`keys-missing:${p}`, { status: "warn", text: `The app keys for ${label} aren't set on one of our servers`, settings }],
          [`keys-refused:${p}`, { status: "down", text: `${label} refuses our app keys`, settings }],
        ];
      }),
    ),
  });

/** Outlives the gap between two daily syncs; a fault not met again for this long is over. */
const LASTS_MS = 30 * 3_600_000;
const keyOf = (id: string) => `our-fault:${id}`;

/** Logs the fault and keeps it for Health. Never throws: reporting can't break the sync that met it. */
export async function reportFault(id: FaultId): Promise<void> {
  try {
    console.error("[our-fault]", id, faults().find(([key]) => key === id)?.[1].settings);
    await putTransient(keyOf(id), { last: new Date().toISOString() }, LASTS_MS);
  } catch (e) {
    console.error("[our-fault] not saved", id, (e as Error)?.name ?? null);
  }
  await mailAdmins(id);
}

/** Whether the fault was met in the last LASTS_MS; endFault: the work it stopped succeeds again. */
export const faultLive = async (id: FaultId) => (await getTransients([keyOf(id)])).size > 0;
export const endFault = (id: FaultId) => dropTransient(keyOf(id)).catch(() => undefined);

/** Under 24 h: a fault met once a day, a little earlier each time, is still said every day. */
const MAIL_EVERY_MS = 23 * 3_600_000;

/**
 * One e-mail per active platform admin, at most one a day per fault however many servers and syncs meet it (the claim).
 * Only from a production process: a developer's machine shares the database and the job list, and a setting it lacks is
 * nobody's emergency. NODE_ENV is the repo's way to tell (production-env.ts, the sweep in worker/main.ts); the ceiling:
 * the docker images set it, so one run locally against the live database counts as production. Never throws.
 */
async function mailAdmins(id: FaultId): Promise<void> {
  if (process.env.NODE_ENV !== "production") return;
  const claim = `our-fault-mail:${id}`;
  let claimed = false;
  try {
    const fault = faults().find(([key]) => key === id)?.[1];
    if (!fault || !(claimed = await claimTransient(claim, null, MAIL_EVERY_MS))) return;
    // On first use: the outbox reaches the digest and the syncs, which import this module.
    const { queueEmail } = await import("@/server/email/outbox");
    const text = `${fault.text}.\n\nWhat to check: ${fault.settings}.\n\nCustomers' accounts stay connected, but what needs this can't be read until it is fixed. It is also on the Health page of the console. This e-mail comes at most once a day while it lasts.`;
    await prisma.$transaction(async (tx) => {
      const admins = await tx.user.findMany({ where: { isPlatformAdmin: true, status: "ACTIVE", deletedAt: null }, select: { email: true } });
      for (const { email } of admins) await queueEmail(tx, { to: email, subject: `Setup problem: ${fault.text}`, text });
    });
  } catch (e) {
    console.error("[our-fault] admins not mailed", id, (e as Error)?.name ?? null);
    // Nobody was told: the next report tries again.
    if (claimed) await dropTransient(claim).catch(() => undefined);
  }
}

/** The faults met in the last LASTS_MS, and when each was last met. One query by key. */
export async function liveFaults(): Promise<(Pick<Fault, "status" | "text"> & { last: Date })[]> {
  const all = faults();
  const live = await getTransients<{ last: string }>(all.map(([id]) => keyOf(id)));
  return all.flatMap(([id, { status, text }]) => {
    const at = live.get(keyOf(id));
    return at ? [{ status, text, last: new Date(at.last) }] : [];
  });
}
