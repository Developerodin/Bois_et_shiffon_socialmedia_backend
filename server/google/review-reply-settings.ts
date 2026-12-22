import { Prisma, type ReviewReplySettings } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/server/db/prisma";
import { brandReviewLanguages } from "@/server/google/review-guards";
import { PublishingError } from "@/server/services/publishing";

/**
 * A brand's review-reply settings and consent (Google Business plan §5, §9 S2). Their own table and routes:
 * `Automations` is untouched, so a bad row here can't touch auto-publish.
 *
 * - A missing row reads as OFF with the defaults below (the owner's recommended answers: approval first, 4–5 stars,
 *   rating-only allowed, 60-minute hold, 10 a day).
 * - Consent is stamped by the server: the client sends only `{ consent: true, consentVersion }`; who and when come from
 *   the session and the clock. It is valid only for the current consent text's version (consentValid, the one helper
 *   for routing, the claim, the live re-check and GET).
 * - A PUT is partial (a field not sent keeps its value) and versioned: one UPDATE … WHERE version = $v; stale → 409.
 *   The first PUT inserts; two at once → the loser's P2002 is a 409.
 * - Leaving AUTO (mode change, or consent withdrawn) moves the brand's undecided AUTO rows back to DRAFTED, and mode OFF
 *   moves every APPROVED row back to DRAFTED, in the same transaction as the settings write (C6, N6).
 * - `since` is set by the server when mode leaves OFF: only reviews created after it are picked (C1, C5).
 */

export const REPLY_MODES = ["OFF", "APPROVAL", "AUTO"] as const;
export type ReplyMode = (typeof REPLY_MODES)[number];

/**
 * The consent text shown in Reply settings, as approved by the owner on 2026-12-22 (plan choice 18). One version covers
 * both languages: a brand whose first language is French sees the French text, every other brand the English one.
 * Changing what it means bumps CONSENT_VERSION, which makes every earlier consent invalid: AUTO brands then run as
 * APPROVAL until a person consents again. Version 1 was the draft wording.
 */
export const CONSENT_VERSION = 2;
export const CONSENT_APPROVED = true;
export const CONSENT_TEXT = {
  en:
    "We agree that the app may post replies to our Google reviews without a person approving each one. The replies are " +
    "written by AI, only for reviews with the star ratings chosen above, and only after the hold time, during which team " +
    "members who can publish can stop them. We can turn this off at any time.",
  fr:
    "Nous acceptons que l'application publie des réponses à nos avis Google sans qu'une personne valide chacune d'elles. " +
    "Les réponses sont rédigées par une IA, uniquement pour les avis ayant le nombre d'étoiles choisi ci-dessus, et " +
    "seulement après le délai d'attente, pendant lequel les membres de l'équipe autorisés à publier peuvent les arrêter. " +
    "Nous pouvons désactiver cette option à tout moment.",
} as const;
export type ConsentLanguage = keyof typeof CONSENT_TEXT;

/** French when the brand's first reply language is French (as review drafting picks it), else English. */
export const consentLanguage = (locales: unknown): ConsentLanguage => {
  const tags = Array.isArray(locales) ? locales.filter((l): l is string => typeof l === "string") : [];
  return brandReviewLanguages(tags)[0] === "fr" ? "fr" : "en";
};

export const DEFAULTS = { mode: "OFF" as ReplyMode, autoStars: [4, 5], ratingOnly: true, signature: null as string | null, holdMinutes: 60, dailyCap: 10 };

/** Consent valid: given (consentAt) for the current consent text's version. */
export const consentValid = (s: Pick<ReviewReplySettings, "consentAt" | "consentVersion"> | null | undefined) =>
  !!s?.consentAt && s.consentVersion === CONSENT_VERSION;

/** The mode the app acts on: AUTO without valid consent acts as APPROVAL everywhere; a missing row is OFF. */
export const effectiveMode = (s: Pick<ReviewReplySettings, "mode" | "consentAt" | "consentVersion"> | null | undefined): ReplyMode => {
  if (!s || !(REPLY_MODES as readonly string[]).includes(s.mode)) return "OFF";
  return s.mode === "AUTO" && !consentValid(s) ? "APPROVAL" : (s.mode as ReplyMode);
};

type Scope = { workspaceId: string; brandId: string };

export type ReplySettingsDto = {
  mode: ReplyMode;
  /** What the app does now: AUTO without valid consent is APPROVAL ("consent needed again"). */
  effectiveMode: ReplyMode;
  autoStars: number[];
  ratingOnly: boolean;
  signature: string | null;
  holdMinutes: number;
  dailyCap: number;
  since: string | null;
  /** 0 while there is no row yet: the first PUT sends 0. */
  version: number;
  consent: { valid: boolean; at: string | null; version: number | null; by: { id: string; name: string | null } | null };
  consentText: { version: number; text: string; language: ConsentLanguage; approved: boolean };
};

const withConsent = { consent: { select: { id: true, name: true } } } as const;
type Row = Prisma.ReviewReplySettingsGetPayload<{ include: typeof withConsent }>;

function toDto(row: Row | null, language: ConsentLanguage): ReplySettingsDto {
  const s = row ?? { ...DEFAULTS, since: null, version: 0, consentAt: null, consentVersion: null, consent: null };
  return {
    mode: (row ? row.mode : DEFAULTS.mode) as ReplyMode,
    effectiveMode: effectiveMode(row),
    autoStars: s.autoStars,
    ratingOnly: s.ratingOnly,
    signature: s.signature,
    holdMinutes: s.holdMinutes,
    dailyCap: s.dailyCap,
    since: s.since?.toISOString() ?? null,
    version: s.version,
    consent: { valid: consentValid(s), at: s.consentAt?.toISOString() ?? null, version: s.consentVersion, by: s.consent ? { id: s.consent.id, name: s.consent.name } : null },
    consentText: { version: CONSENT_VERSION, text: CONSENT_TEXT[language], language, approved: CONSENT_APPROVED },
  };
}

async function brandConsentLanguage(db: Prisma.TransactionClient, scope: Scope): Promise<ConsentLanguage> {
  const brand = await db.brand.findFirst({ where: { id: scope.brandId, workspaceId: scope.workspaceId }, select: { profile: { select: { locales: true } } } });
  return consentLanguage(brand?.profile?.locales);
}

export async function readReplySettings(scope: Scope): Promise<ReplySettingsDto> {
  const [row, language] = await Promise.all([
    prisma.reviewReplySettings.findFirst({ where: { brandId: scope.brandId, workspaceId: scope.workspaceId }, include: withConsent }),
    brandConsentLanguage(prisma, scope),
  ]);
  return toDto(row, language);
}

/** Only these fields; anything else (consentBy, consentAt, since, …) is a 400. */
export const ReplySettingsUpdate = z
  .object({
    version: z.number().int().min(0),
    mode: z.enum(REPLY_MODES).optional(),
    autoStars: z.array(z.union([z.literal(4), z.literal(5)])).max(2).refine((a) => new Set(a).size === a.length, "autoStars repeats a value").optional(),
    ratingOnly: z.boolean().optional(),
    signature: z.string().trim().max(80).nullable().optional(),
    holdMinutes: z.number().int().min(0).max(1440).optional(),
    dailyCap: z.number().int().min(1).max(50).optional(),
    consent: z.boolean().optional(),
    consentVersion: z.number().int().optional(),
  })
  .strict();
export type ReplySettingsUpdate = z.infer<typeof ReplySettingsUpdate>;

const stale = () => new PublishingError("These settings changed. Refresh and try again.", 409);

/**
 * Saves a partial update (see the module comment) and returns the new settings. `userId`: the session user, stamped as
 * the consenting user and `updatedBy`.
 */
export async function updateReplySettings(scope: Scope & { userId: string }, body: ReplySettingsUpdate, now = new Date()): Promise<ReplySettingsDto> {
  if (body.consent === true && body.consentVersion !== CONSENT_VERSION) throw new PublishingError("The consent text has changed. Read it again and consent.", 409);
  if (body.consent !== true && body.consentVersion !== undefined) throw new PublishingError("consentVersion goes with consent: true.", 422);
  try {
    return await prisma.$transaction(async (tx) => {
      const old = await tx.reviewReplySettings.findFirst({ where: { brandId: scope.brandId, workspaceId: scope.workspaceId } });
      if ((old?.version ?? 0) !== body.version) throw stale();
      const language = await brandConsentLanguage(tx, scope);
      const before = old ?? { ...DEFAULTS, since: null, consentAt: null, consentVersion: null, consentBy: null };

      const consent =
        body.consent === true ? { consentBy: scope.userId, consentAt: now, consentVersion: CONSENT_VERSION }
        : body.consent === false ? { consentBy: null, consentAt: null, consentVersion: null }
        : {};
      // Withdrawn consent takes the brand out of AUTO unless this request picks another mode itself.
      const mode: ReplyMode = body.mode ?? (body.consent === false && before.mode === "AUTO" ? "APPROVAL" : (before.mode as ReplyMode));
      const after = { ...before, ...consent };
      if (mode === "AUTO" && !consentValid(after)) throw new PublishingError("Automatic replies need the business's consent first.", 409);
      const fields = {
        mode,
        ...(body.autoStars !== undefined && { autoStars: [...body.autoStars].sort((a, b) => a - b) }),
        ...(body.ratingOnly !== undefined && { ratingOnly: body.ratingOnly }),
        ...(body.signature !== undefined && { signature: body.signature || null }),
        ...(body.holdMinutes !== undefined && { holdMinutes: body.holdMinutes }),
        ...(body.dailyCap !== undefined && { dailyCap: body.dailyCap }),
        ...(before.mode === "OFF" && mode !== "OFF" && { since: now }),
        ...consent,
        updatedBy: scope.userId,
      };
      if (old) {
        const { count } = await tx.reviewReplySettings.updateMany({ where: { id: old.id, workspaceId: scope.workspaceId, version: body.version }, data: { ...fields, version: { increment: 1 } } });
        if (count !== 1) throw stale();
      } else {
        await tx.reviewReplySettings.create({ data: { workspaceId: scope.workspaceId, brandId: scope.brandId, ...fields } });
      }

      const nowAuto = mode === "AUTO" && consentValid(after);
      const where = Prisma.sql`"workspaceId" = ${scope.workspaceId} AND "brandId" = ${scope.brandId} AND status = 'APPROVED'`;
      if (mode === "OFF") {
        await tx.$executeRaw`UPDATE "ReviewReply" SET status = 'DRAFTED', "dueAt" = NULL, attempt = attempt + 1, "updatedAt" = now() WHERE ${where}`;
      } else if (!nowAuto) {
        await tx.$executeRaw`UPDATE "ReviewReply" SET status = 'DRAFTED', "dueAt" = NULL, attempt = attempt + 1, "updatedAt" = now() WHERE ${where} AND mode = 'AUTO' AND "decidedBy" IS NULL`;
      }

      const audits: Prisma.AuditEventCreateManyInput[] = [];
      const base = { workspaceId: scope.workspaceId, brandId: scope.brandId, actorUserId: scope.userId, entityType: "Brand", entityId: scope.brandId };
      if (body.consent !== undefined) audits.push({ ...base, action: "google.review.autoreply_consent", metadata: { given: body.consent, version: body.consent ? CONSENT_VERSION : null, language: body.consent ? language : null } });
      const changed = Object.keys(body).filter((k) => !["version", "consent", "consentVersion"].includes(k));
      if (changed.length || mode !== before.mode) audits.push({ ...base, action: "google.review.reply_settings", metadata: { fields: changed, mode, from: before.mode } });
      if (audits.length) await tx.auditEvent.createMany({ data: audits });

      return toDto(await tx.reviewReplySettings.findFirst({ where: { brandId: scope.brandId, workspaceId: scope.workspaceId }, include: withConsent }), language);
    });
  } catch (e) {
    // Two first PUTs at once: the loser's insert hits the unique brand.
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") throw stale();
    throw e;
  }
}

/**
 * Disconnect, or another location (choice 23a): replies OFF, consent cleared, `since` cleared, in the caller's
 * transaction. The new connection may be a different Google account or business.
 */
export async function resetReplySettings(tx: Prisma.TransactionClient, scope: Scope) {
  await tx.reviewReplySettings.updateMany({
    where: { brandId: scope.brandId, workspaceId: scope.workspaceId },
    data: { mode: "OFF", since: null, consentBy: null, consentAt: null, consentVersion: null, version: { increment: 1 } },
  });
}
