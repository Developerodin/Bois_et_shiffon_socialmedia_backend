import type { ContentChannel } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { resolveBrandZone } from "@/server/brand-zone";
import { postText } from "@/server/content/post-text";
import { signedMediaUrl } from "@/server/storage/media";
import { renderedUrl } from "@/server/stories/service";
import { publishReadiness } from "@/server/services/publish-readiness";
import { draftStandings, mainChoices } from "@/server/content/draft-author";
import { namedApart } from "@/server/integrations/linkedin-api";
import { channelsOff, ownSwitchName, switchedOff, wontGoOut } from "@/server/services/x-allowed";
import { xPremium } from "@/server/integrations/x-api";
import { bodyForType, changeTypesIn, isStory, typeChanges, typeOfVersion } from "@/server/content/post-type";
import { channelByHand, currentApproval, framesOut, hashtagsOver, LIVE_STATUSES, mainVersionRefusal, mergeYouTube, ownMediaKey, ownVideoKey, postByHand, publishRequirements, PublishingError, releaseState, TYPE_NOT_HERE, clipFacts } from "@/server/services/publishing";
import { CAPTION_LIMITS, CHANNEL_SPEC, isReelChannel, pinTitleOf, platformFields, postedLength, publishContent, type PublishBody, type SpecChannel, youtubeProblem, type YouTubeSettings } from "@/shared";

/** How many versions the preview lists (newest first). */
const VERSIONS = 50;
const PLATFORM: Record<string, string> = { META: "Facebook", INSTAGRAM: "Instagram", THREADS: "Threads", PINTEREST: "Pinterest", YOUTUBE: "YouTube", LINKEDIN: "LinkedIn", X: "X" };

/**
 * One version's state: `approvedCurrent` is the approval that publishes (only ever the latest version, currentApproval);
 * `approvedEarlier`: its LAST decision was an approval, but a newer version replaced it, so it no longer publishes
 * (a version approved and then sent back is not); `none`: never approved, or its last decision wasn't one.
 */
export type PreviewVersionState = "approvedCurrent" | "approvedEarlier" | "none";

type Scope = { workspaceId: string; brandId: string; userId?: string; clientReviewer?: boolean };
type Body = PublishBody & { frames?: { renderedKey?: string; mediaKind?: "photo" | "video"; headline?: string }[]; cta?: string; link?: string };

/** The post. Its account and planned board go only to people who publish or approve (they pick an account). */
async function loadPost(scope: Scope, itemId: string, perms: ReadonlySet<string>) {
  const row = await prisma.contentItem.findFirst({
    where: { id: itemId, workspaceId: scope.workspaceId, brandId: scope.brandId },
    select: { id: true, title: true, channel: true, status: true, studio: true, scheduledFor: true, plannedBoardName: true, connectionId: true },
  });
  if (!row) throw new PublishingError("Post not found", 404);
  const { connectionId, plannedBoardName, ...item } = row;
  return perms.has("publish.execute") || perms.has("content.approve") ? { ...item, connectionId, plannedBoardName } : { ...item, connectionId: null, plannedBoardName: null };
}

/** Destination accounts of the post's own platform, `{ id, displayName, provider }` only, for people who publish or approve. */
async function destinations(scope: Scope, channel: ContentChannel, perms: ReadonlySet<string>) {
  const provider = CHANNEL_SPEC[channel].provider;
  if (!provider || !(perms.has("publish.execute") || perms.has("content.approve")) || (await channelsOff(scope.workspaceId))(provider, channel)) return [];
  const rows = await prisma.integrationConnection.findMany({ where: { workspaceId: scope.workspaceId, brandId: scope.brandId, provider, status: "ACTIVE" }, orderBy: { createdAt: "asc" }, select: { id: true, displayName: true, provider: true, externalAccountId: true } });
  return namedApart(rows).map(({ id, displayName, provider }) => ({ id, displayName, provider }));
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
    isStory(item.channel)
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
    story: isStory(item.channel) ? { cta: typeof body.cta === "string" ? body.cta : null, link: typeof body.link === "string" ? body.link : null } : null,
  };
}

/**
 * The Post Preview's read of ONE saved version (`version`, else the latest): never mixes versions; an unknown one is a
 * 404. Readiness (the drawer's own wording, releaseState without Pinterest's boards) only for the latest version: an
 * older one isn't what publishes, and shows as the type it was saved as (typeOfVersion), which `item.channel` then names.
 */
export async function previewState(scope: Scope, itemId: string, perms: ReadonlySet<string>, version?: number) {
  const item = await loadPost(scope, itemId, perms);
  const versions = await prisma.contentVersion.findMany({ where: { contentItemId: item.id }, orderBy: { version: "desc" }, take: VERSIONS, select: { id: true, version: true } });
  const latest = versions[0] ?? null;
  const pick = version === undefined ? latest : versions.find((v) => v.version === version) ?? (await prisma.contentVersion.findFirst({ where: { contentItemId: item.id, version }, select: { id: true, version: true } }));
  if (version !== undefined && !pick) throw new PublishingError("This version doesn't exist", 404, "preview.noVersion");
  const latestFull = latest ? await prisma.contentVersion.findFirst({ where: { id: latest.id }, select: { id: true, body: true } }) : null;
  const [approval, decisions, profile, brand, accounts, mains, standings, handNow] = await Promise.all([
    currentApproval(item.id, latestFull, item.channel),
    prisma.approvalDecision.findMany({ where: { contentItemId: item.id }, orderBy: { createdAt: "desc" }, select: { contentVersionId: true, verdict: true } }),
    prisma.brandProfile.findFirst({ where: { workspaceId: scope.workspaceId, brandId: scope.brandId }, select: { websiteUrl: true, timeZone: true } }),
    prisma.brand.findFirst({ where: { id: scope.brandId, workspaceId: scope.workspaceId }, select: { displayName: true } }),
    destinations(scope, item.channel, perms),
    mainChoices(prisma, scope, [item.id]),
    // A person's draft at review waits for approval, as the posts list reads it (draft-author.ts).
    draftStandings(prisma, item.status === "DRAFT_REVIEW" ? [item.id] : []),
    channelByHand(scope, item.channel),
  ]);
  const copyOf = new Map(mains.map((m) => [m.version, m.from]));
  // The last decision per version (decisions are newest first).
  const last = new Map<string, string>();
  for (const d of decisions) if (!last.has(d.contentVersionId)) last.set(d.contentVersionId, d.verdict);
  // The latest version is never "earlier": its approval either holds (current) or no longer matches what it would send.
  const stateOf = (id: string): PreviewVersionState => (approval?.contentVersionId === id ? "approvedCurrent" : id !== latest?.id && last.get(id) === "APPROVED" ? "approvedEarlier" : "none");
  // Scheduled, going-out or published attempts and the version each carries (normally the latest: editing a booked
  // post means cancelling it first). Status, time and version only.
  const live = await prisma.publicationAttempt.findMany({
    where: { contentItemId: item.id, status: { in: [...LIVE_STATUSES] } },
    orderBy: { createdAt: "desc" }, take: 10, select: { status: true, provider: true, runAt: true, publishedAt: true, contentVersionId: true, target: true },
  });
  const numberOf = new Map(versions.map((v) => [v.id, v.version]));
  const missing = live.map((a) => a.contentVersionId).filter((id) => !numberOf.has(id));
  if (missing.length) for (const v of await prisma.contentVersion.findMany({ where: { id: { in: missing }, contentItemId: item.id }, select: { id: true, version: true } })) numberOf.set(v.id, v.version);
  const booked = item.status === "SCHEDULED" ? live.find((a) => a.status === "SCHEDULED") : undefined;
  const base = {
    // Its channel was switched off since it was booked: why it won't go out at its time.
    wontGoOut: booked && (await channelsOff(scope.workspaceId))(booked.provider, item.channel) ? wontGoOut(booked.provider, item.channel, framesOut(booked.target)) : null,
    item: { ...item, status: (standings.get(item.id)?.status as typeof item.status | undefined) ?? item.status },
    brandName: brand?.displayName ?? "",
    accounts,
    // By hand: how this post went out, else how the brand posts this channel now.
    byHand: postByHand(item, live.length > 0, handNow),
    // `from`: a copy of that older version, made the main one again (makeMainVersion).
    versions: versions.map((v) => ({ version: v.version, state: stateOf(v.id), from: copyOf.get(v.version) ?? null })),
    canMakeMain: perms.has("content.create") && !scope.clientReviewer && mainVersionRefusal(item, live) === null,
    attempts: live.map((a) => ({ status: a.status, at: (a.publishedAt ?? a.runAt).toISOString(), version: numberOf.get(a.contentVersionId) ?? null })),
  };
  if (!pick) return { ...base, version: null };
  const isLatest = pick.id === latest?.id;
  const shown = { ...base.item, channel: isLatest ? item.channel : typeOfVersion(await typeChanges(prisma, item.id), pick.version, item.channel) };
  const [row, check, release] = await Promise.all([
    prisma.contentVersion.findFirst({ where: { id: pick.id }, select: { body: true } }),
    prisma.qualityCheck.findFirst({ where: { contentVersionId: pick.id }, orderBy: { createdAt: "desc" }, select: { overall: true } }),
    isLatest ? releaseState(scope, item.id, perms, scope.userId, { group: false }) : null,
  ]);
  return {
    ...base,
    item: shown,
    version: {
      version: pick.version,
      state: stateOf(pick.id),
      latest: isLatest,
      quality: check?.overall ?? null,
      checkOptional: release?.checkOptional ?? false,
      readiness: release?.readiness ?? null,
      // Whether the connected X account has Premium (null: none, another channel or an older version).
      premium: release?.x?.premium ?? null,
      // The brand's zone for any version (an older one has no releaseState): the date and attempts are the post's.
      timeZone: release?.date.timeZone ?? resolveBrandZone(profile?.timeZone).timeZone,
      ...(await rendered(scope, shown, (row?.body ?? {}) as Body, profile?.websiteUrl)),
    },
  };
}

/**
 * An unsaved draft from the editor (`body`, already checked by the route's edit schema): what it would publish, its
 * media signed as a saved version's are (own keys only), and readiness judged on it as if saved and waiting for
 * approval. No version list, no approval: it isn't a version yet. `channel`: the type chosen in the editor, as saving
 * takes it (the post's own is no change).
 */
export async function unsavedPreview(scope: Scope, itemId: string, perms: ReadonlySet<string>, edits: Body, channel?: ContentChannel) {
  const post = await loadPost(scope, itemId, perms);
  const newType = channel !== undefined && channel !== post.channel;
  if (newType && !changeTypesIn(scope.workspaceId, post).includes(channel)) throw new PublishingError(TYPE_NOT_HERE, 400, "type.notHere");
  const item = newType ? { ...post, channel } : post;
  const [profile, brand, accounts, saved] = await Promise.all([
    prisma.brandProfile.findFirst({ where: { workspaceId: scope.workspaceId, brandId: scope.brandId }, select: { websiteUrl: true, timeZone: true } }),
    prisma.brand.findFirst({ where: { id: scope.brandId, workspaceId: scope.workspaceId }, select: { displayName: true } }),
    destinations(scope, item.channel, perms),
    prisma.contentVersion.findFirst({ where: { contentItemId: item.id }, orderBy: { version: "desc" }, select: { body: true } }),
  ]);
  // The edits over the latest saved body, as saveDraft merges them: fields the editor doesn't edit (the AI line,
  // presenter, language) stay; an emptied link field takes the link off.
  const before = (saved?.body as Body | undefined) ?? {};
  const body: Body = newType ? { ...bodyForType({ ...before, ...edits }, channel), ...(isReelChannel(channel) && edits.videoKey ? { videoKey: edits.videoKey } : {}) } : { ...before, ...edits };
  if (edits.pinLink !== undefined && !edits.pinLink) delete body.pinLink;
  // A YouTube post's settings merge as saving merges them (title, privacy, kids, tags as sent; the Short flag stays the
  // video's); other channels keep whatever the saved body had.
  if (item.channel === "YOUTUBE_VIDEO") body.youtube = mergeYouTube(saved?.body ? (saved.body as Body).youtube : undefined, edits.youtube as Partial<YouTubeSettings> | undefined);
  else if (edits.youtube !== undefined) body.youtube = (saved?.body as Body | undefined)?.youtube;
  const view = await rendered(scope, item, body, profile?.websiteUrl);
  const spec = CHANNEL_SPEC[item.channel as SpecChannel];
  const byHand = await channelByHand(scope, item.channel);
  const req = publishRequirements(item.channel, byHand);
  const connected = req.provider ? await prisma.integrationConnection.findMany({ where: { workspaceId: scope.workspaceId, brandId: scope.brandId, provider: req.provider, status: { in: ["ACTIVE", "ERROR"] } }, select: { status: true, xTier: true } }) : [];
  const premium = item.channel === "X_POST" && connected.length ? connected.some((c) => xPremium(c.xTier)) : null;
  const readiness = publishReadiness({
    status: "AWAITING_APPROVAL",
    provider: req.provider,
    providerName: req.provider ? PLATFORM[req.provider] ?? null : null,
    hasDraft: true,
    approvalValid: false,
    requirements: req,
    studio: item.studio,
    youtube: item.channel === "YOUTUBE_VIDEO",
    story: isStory(item.channel),
    off: req.provider && ownSwitchName(item.channel) && (await channelsOff(scope.workspaceId))(req.provider, item.channel) ? switchedOff(req.provider, item.channel) : null,
    media: view.pictures.map((p) => p.key).filter((k) => ownMediaKey(scope, k)),
    mediaTypes: spec.media.types,
    hasVideo: !!view.video,
    ...(await clipFacts(prisma, scope, item, body.videoKey)),
    refusingIssues: [],
    activeAccounts: connected.filter((c) => c.status === "ACTIVE").length,
    needsReconnect: connected.length > 0,
    framesReady: false,
    textLength: postedLength(item.channel, view.text),
    textLimit: spec.text.max ?? undefined,
    needsPremium: premium === false && postedLength("X_POST", view.text) > CAPTION_LIMITS.xMax,
    hashtagsOver: hashtagsOver(item.channel, body),
    fields: spec.fields,
    pinTitleLength: pinTitleOf(body, item.title).length,
    altTextLength: (body.altText ?? "").length,
    youtubeProblem: item.channel === "YOUTUBE_VIDEO" ? youtubeProblem({ ...(body.youtube as YouTubeSettings), description: postText(body) }) : null,
  });
  return { item, brandName: brand?.displayName ?? "", accounts, byHand, versions: [], unsaved: { readiness, premium, timeZone: resolveBrandZone(profile?.timeZone).timeZone, ...view } };
}

export type PreviewState = Awaited<ReturnType<typeof previewState>>;
