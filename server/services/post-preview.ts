import { prisma } from "@/server/db/prisma";
import { resolveBrandZone } from "@/server/brand-zone";
import { signedMediaUrl } from "@/server/storage/media";
import { renderedUrl } from "@/server/stories/service";
import { publishReadiness } from "@/server/services/publish-readiness";
import { currentApproval, ownMediaKey, ownVideoKey, publishRequirements, PublishingError, releaseState, verifiedClip } from "@/server/services/publishing";
import { CHANNEL_SPEC, pinTitleOf, platformFields, publishContent, type PublishBody, type SpecChannel } from "@/shared";

/** How many versions the preview lists (newest first). */
const VERSIONS = 50;
const PLATFORM: Record<string, string> = { META: "Facebook", INSTAGRAM: "Instagram", THREADS: "Threads", PINTEREST: "Pinterest", YOUTUBE: "YouTube" };

/**
 * One version's state: `approvedCurrent` is the approval that publishes (only ever the latest version, currentApproval);
 * `approvedEarlier`: its LAST decision was an approval, but a newer version replaced it, so it no longer publishes
 * (a version approved and then sent back is not); `none`: never approved, or its last decision wasn't one.
 */
export type PreviewVersionState = "approvedCurrent" | "approvedEarlier" | "none";

type Scope = { workspaceId: string; brandId: string };
type Body = PublishBody & { frames?: { renderedKey?: string; mediaKind?: "photo" | "video"; headline?: string }[]; cta?: string; link?: string };

async function loadPost(scope: Scope, itemId: string) {
  const item = await prisma.contentItem.findFirst({
    where: { id: itemId, workspaceId: scope.workspaceId, brandId: scope.brandId },
    select: { id: true, title: true, channel: true, status: true, studio: true, scheduledFor: true, plannedBoardName: true, connectionId: true },
  });
  if (!item) throw new PublishingError("Post not found", 404);
  return item;
}

/** Destination accounts of the post's own platform, `{ id, displayName, provider }` only, for people who publish or approve. */
async function destinations(scope: Scope, channel: string, perms: ReadonlySet<string>) {
  const provider = CHANNEL_SPEC[channel as SpecChannel]?.provider ?? null;
  if (!provider || !(perms.has("publish.execute") || perms.has("content.approve"))) return [];
  return prisma.integrationConnection.findMany({ where: { workspaceId: scope.workspaceId, brandId: scope.brandId, provider, status: "ACTIVE" }, orderBy: { createdAt: "asc" }, select: { id: true, displayName: true, provider: true } });
}

/**
 * What a body publishes and its own media, signed: pictures and video only when the key is this brand's (else a null
 * link, never a substitute), a story's frames from THIS body's rendered keys (an unrendered frame: null). Never the
 * raw body: creative notes stay out.
 */
async function rendered(scope: Scope, item: { channel: string; title: string }, body: Body, websiteUrl: string | null | undefined) {
  const content = publishContent({ channel: item.channel as SpecChannel, body, itemTitle: item.title, websiteUrl });
  const sign = (key: string, own: boolean) => (own ? signedMediaUrl(key, 3600).catch(() => null) : Promise.resolve(null));
  const [pictures, videoUrl, frames] = await Promise.all([
    Promise.all(content.mediaKeys.map(async (key) => ({ key, url: await sign(key, ownMediaKey(scope, key)) }))),
    content.videoKey ? sign(content.videoKey, ownVideoKey(scope, content.videoKey)) : null,
    item.channel === "INSTAGRAM_STORY"
      ? Promise.all((Array.isArray(body.frames) ? body.frames : []).map(async (f, i) => ({ n: i + 1, url: (await renderedUrl(scope, f.renderedKey)) ?? null, kind: f.mediaKind ?? null, headline: typeof f.headline === "string" ? f.headline : "" })))
      : [],
  ]);
  // Only what the platform receives (platformFields) and the posted text: never the whole content, whose `title` falls
  // back to the hook on channels that don't send one.
  return {
    text: content.text,
    fields: platformFields(content),
    pictures,
    video: content.videoKey ? { url: videoUrl } : null,
    frames,
    story: item.channel === "INSTAGRAM_STORY" ? { cta: typeof body.cta === "string" ? body.cta : null, link: typeof body.link === "string" ? body.link : null } : null,
  };
}

/**
 * The Post Preview's read of ONE saved version (`version`, else the latest): never mixes versions; an unknown one is a
 * 404. Readiness (the drawer's own wording, releaseState without Pinterest's boards) only for the latest version: an
 * older one isn't what publishes.
 */
export async function previewState(scope: Scope, itemId: string, perms: ReadonlySet<string>, version?: number) {
  const item = await loadPost(scope, itemId);
  const versions = await prisma.contentVersion.findMany({ where: { contentItemId: item.id }, orderBy: { version: "desc" }, take: VERSIONS, select: { id: true, version: true } });
  const latest = versions[0] ?? null;
  const pick = version === undefined ? latest : versions.find((v) => v.version === version) ?? (await prisma.contentVersion.findFirst({ where: { contentItemId: item.id, version }, select: { id: true, version: true } }));
  if (version !== undefined && !pick) throw new PublishingError("This version doesn't exist", 404, "preview.noVersion");
  const latestFull = latest ? await prisma.contentVersion.findFirst({ where: { id: latest.id }, select: { id: true, body: true } }) : null;
  const [approval, decisions, profile, brand, accounts] = await Promise.all([
    currentApproval(item.id, latestFull, item.channel),
    prisma.approvalDecision.findMany({ where: { contentItemId: item.id }, orderBy: { createdAt: "desc" }, select: { contentVersionId: true, verdict: true } }),
    prisma.brandProfile.findFirst({ where: { workspaceId: scope.workspaceId, brandId: scope.brandId }, select: { websiteUrl: true } }),
    prisma.brand.findFirst({ where: { id: scope.brandId, workspaceId: scope.workspaceId }, select: { displayName: true } }),
    destinations(scope, item.channel, perms),
  ]);
  // The last decision per version (decisions are newest first).
  const last = new Map<string, string>();
  for (const d of decisions) if (!last.has(d.contentVersionId)) last.set(d.contentVersionId, d.verdict);
  const stateOf = (id: string): PreviewVersionState => (approval?.contentVersionId === id ? "approvedCurrent" : last.get(id) === "APPROVED" ? "approvedEarlier" : "none");
  // Scheduled, going-out or published attempts and the version each carries (normally the latest: editing a booked
  // post means cancelling it first). Status, time and version only.
  const live = await prisma.publicationAttempt.findMany({
    where: { contentItemId: item.id, status: { in: ["SCHEDULED", "PUBLISHING", "PUBLISHED", "PENDING_VERIFY", "PARTIAL"] } },
    orderBy: { createdAt: "desc" }, take: 10, select: { status: true, runAt: true, publishedAt: true, contentVersionId: true },
  });
  const numberOf = new Map(versions.map((v) => [v.id, v.version]));
  const missing = live.map((a) => a.contentVersionId).filter((id) => !numberOf.has(id));
  if (missing.length) for (const v of await prisma.contentVersion.findMany({ where: { id: { in: missing }, contentItemId: item.id }, select: { id: true, version: true } })) numberOf.set(v.id, v.version);
  const base = {
    item,
    brandName: brand?.displayName ?? "",
    accounts,
    versions: versions.map((v) => ({ version: v.version, state: stateOf(v.id) })),
    attempts: live.map((a) => ({ status: a.status, at: (a.publishedAt ?? a.runAt).toISOString(), version: numberOf.get(a.contentVersionId) ?? null })),
  };
  if (!pick) return { ...base, version: null };
  const isLatest = pick.id === latest?.id;
  const [row, check, release] = await Promise.all([
    prisma.contentVersion.findFirst({ where: { id: pick.id }, select: { body: true } }),
    prisma.qualityCheck.findFirst({ where: { contentVersionId: pick.id }, orderBy: { createdAt: "desc" }, select: { overall: true } }),
    isLatest ? releaseState(scope, item.id, perms) : null,
  ]);
  return {
    ...base,
    version: {
      version: pick.version,
      state: stateOf(pick.id),
      latest: isLatest,
      quality: check?.overall ?? null,
      readiness: release?.readiness ?? null,
      timeZone: release?.date.timeZone ?? null,
      ...(await rendered(scope, item, (row?.body ?? {}) as Body, profile?.websiteUrl)),
    },
  };
}

/**
 * An unsaved draft from the editor (`body`, already checked by the route's edit schema): what it would publish, its
 * media signed as a saved version's are (own keys only), and readiness judged on it as if saved and waiting for
 * approval. No version list, no approval: it isn't a version yet.
 */
export async function unsavedPreview(scope: Scope, itemId: string, perms: ReadonlySet<string>, body: Body) {
  const item = await loadPost(scope, itemId);
  const [profile, brand, accounts] = await Promise.all([
    prisma.brandProfile.findFirst({ where: { workspaceId: scope.workspaceId, brandId: scope.brandId }, select: { websiteUrl: true, timeZone: true } }),
    prisma.brand.findFirst({ where: { id: scope.brandId, workspaceId: scope.workspaceId }, select: { displayName: true } }),
    destinations(scope, item.channel, perms),
  ]);
  const view = await rendered(scope, item, body, profile?.websiteUrl);
  const spec = CHANNEL_SPEC[item.channel as SpecChannel];
  const req = publishRequirements(item.channel);
  const activeAccounts = spec.provider ? await prisma.integrationConnection.count({ where: { workspaceId: scope.workspaceId, brandId: scope.brandId, provider: spec.provider, status: "ACTIVE" } }) : 0;
  const readiness = publishReadiness({
    status: "AWAITING_APPROVAL",
    provider: req.provider,
    providerName: req.provider ? PLATFORM[req.provider] ?? null : null,
    hasDraft: true,
    approvalValid: false,
    requirements: req,
    studio: item.studio,
    youtube: item.channel === "YOUTUBE_VIDEO",
    story: item.channel === "INSTAGRAM_STORY",
    media: view.pictures.map((p) => p.key).filter((k) => ownMediaKey(scope, k)),
    mediaTypes: spec.media.types,
    hasVideo: !!view.video,
    videoVerified: req.needsVideo && !item.studio && body.videoKey ? await verifiedClip(prisma, scope, body.videoKey) : true,
    refusingIssues: [],
    activeAccounts,
    framesReady: false,
    textLength: view.text.length,
    textLimit: spec.text.max ?? undefined,
    fields: spec.fields,
    pinTitleLength: pinTitleOf(body, item.title).length,
    altTextLength: (body.altText ?? "").length,
    youtubeProblem: null,
  });
  return { item, brandName: brand?.displayName ?? "", accounts, versions: [], unsaved: { readiness, timeZone: resolveBrandZone(profile?.timeZone).timeZone, ...view } };
}

export type PreviewState = Awaited<ReturnType<typeof previewState>>;
