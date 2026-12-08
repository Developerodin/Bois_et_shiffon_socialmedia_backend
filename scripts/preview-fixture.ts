/**
 * Post Preview fixture for the throwaway browser-check stack (plan 2026-12-08-post-preview). Writes straight to the
 * database and to a local folder the storage stub serves: no AI, no platform, connections carry no credentials. It
 * refuses to run unless DATABASE_URL (and DATABASE_URL_UNPOOLED, when set) is a `preview_*` database on localhost:55432.
 *
 * Run on a fresh, migrated and seeded database:
 *   PREVIEW_MEDIA_DIR=<the stub's media folder> npx tsx --conditions=react-server scripts/preview-fixture.ts
 * Prints one JSON line: { postName: postId }.
 */
import { PrismaClient, type ContentChannel, type ContentStatus, type Prisma } from "@prisma/client";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import sharp from "sharp";

function throwawayDb(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    const name = u.pathname.replace(/^\//, "");
    if ([...u.searchParams.keys()].some((k) => k !== "schema")) return null;
    return u.hostname === "localhost" && u.port === "55432" && /^preview_[a-z0-9_]+$/.test(name) ? name : null;
  } catch {
    return null;
  }
}
const db = throwawayDb(process.env.DATABASE_URL);
if (!db || (process.env.DATABASE_URL_UNPOOLED && throwawayDb(process.env.DATABASE_URL_UNPOOLED) !== db)) throw new Error("preview-fixture runs only on a preview_* database on localhost:55432.");
const MEDIA = process.env.PREVIEW_MEDIA_DIR;
if (!MEDIA) throw new Error("Set PREVIEW_MEDIA_DIR to the storage stub's media folder.");
const BUCKET = process.env.STORAGE_BUCKET || "media";

const prisma = new PrismaClient();
const seed = JSON.parse(readFileSync(join(process.cwd(), "prisma", "seeds", "bc-brand.json"), "utf-8")) as { workspace: { slug: string }; seedUser: { email: string } };

const COLOURS = ["#8a6a4f", "#c9b79c", "#3f4a3c", "#d8cfc4", "#6b4f3a", "#a3a89a", "#4e5a66", "#b08968"];
async function picture(key: string, w: number, h: number, label: string, n: number) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="100%" height="100%" fill="${COLOURS[n % COLOURS.length]}"/><rect x="${w * 0.08}" y="${h * 0.08}" width="${w * 0.84}" height="${h * 0.84}" fill="none" stroke="#fff" stroke-opacity="0.6" stroke-width="${Math.max(4, w / 120)}"/><text x="50%" y="50%" font-family="Georgia, serif" font-size="${Math.round(w / 12)}" fill="#fff" text-anchor="middle" dominant-baseline="middle">${label}</text></svg>`;
  const file = join(MEDIA!, BUCKET, key);
  mkdirSync(dirname(file), { recursive: true });
  await sharp(Buffer.from(svg)).jpeg({ quality: 82 }).toFile(file);
}
function video(key: string, label: string) {
  const file = join(MEDIA!, BUCKET, key);
  mkdirSync(dirname(file), { recursive: true });
  execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=0x6b4f3a:s=540x960:d=4", "-f", "lavfi", "-i", "sine=frequency=330:duration=4", "-vf", `drawbox=x=40:y=40:w=460:h=880:color=white@0.5:t=6,drawtext=text='${label}':fontcolor=white:fontsize=44:x=(w-text_w)/2:y=(h-text_h)/2`, "-shortest", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", file]);
}

async function main() {
  const ws = await prisma.workspace.findFirstOrThrow({ where: { slug: seed.workspace.slug } });
  const brand = await prisma.brand.findFirstOrThrow({ where: { workspaceId: ws.id } });
  const owner = await prisma.user.findUniqueOrThrow({ where: { email: seed.seedUser.email } });
  const second = await prisma.brand.create({ data: { workspaceId: ws.id, slug: "atelier-nord", displayName: "Atelier Nord" } });
  await prisma.brandProfile.updateMany({ where: { brandId: brand.id }, data: { websiteUrl: "https://www.boisetchiffons.fr", timeZone: "Europe/Paris" } });
  const k = (name: string, b = brand.id) => `${ws.id}/${b}/${name}`;
  const connect = (provider: "INSTAGRAM" | "META" | "PINTEREST", displayName: string, b = brand.id) =>
    prisma.integrationConnection.create({ data: { workspaceId: ws.id, brandId: b, provider, externalAccountId: `fx-${provider}-${displayName}`, displayName, scopes: [], encryptedCredentials: null, credentialKeyVersion: 1, status: "ACTIVE", connectedByUserId: owner.id } });
  await connect("INSTAGRAM", "boisetchiffons");
  await connect("INSTAGRAM", "boisetchiffons.atelier");
  await connect("META", "Bois & Chiffons");
  await connect("PINTEREST", "boisetchiffons");
  await connect("INSTAGRAM", "atelier.nord", second.id);

  // Pictures: portrait, square and landscape, so the shapes show.
  const pics: [string, number, number, string][] = [
    ["p-table.jpg", 1080, 1350, "Oak table"], ["c1.jpg", 1080, 1080, "Slide 1"], ["c2.jpg", 1080, 1080, "Slide 2"], ["c3.jpg", 1080, 1350, "Slide 3"], ["c4.jpg", 1350, 1080, "Slide 4"],
    ["v2a.jpg", 1080, 1080, "v2 picture A"], ["v2b.jpg", 1080, 1080, "v2 picture B"], ["v3a.jpg", 1080, 1080, "v3 picture A"], ["v3b.jpg", 1080, 1080, "v3 picture B"],
    ["fb.jpg", 1600, 900, "Workshop"], ["pin.jpg", 1000, 1500, "Pin"], ["reel-cover.jpg", 1080, 1920, "COVER, never posted"], ["nord.jpg", 1080, 1350, "Atelier Nord"],
  ];
  for (const [i, [n, w, h, label]] of pics.entries()) await picture(k(n), w, h, label, i);
  for (let i = 1; i <= 3; i++) await picture(k(`stories/s1-${i}.jpg`), 1080, 1920, `Story frame ${i}`, i + 2);
  video(k("clip.mp4"), "Approved clip");
  video(k("studio-render.mp4"), "Studio render");
  writeFileSync(join(MEDIA!, BUCKET, k("broken.mp4")), "not a video");
  await prisma.mediaUpload.create({ data: { workspaceId: ws.id, brandId: brand.id, key: k("clip.mp4"), kind: "reel", status: "VERIFIED", bytes: 1000, width: 540, height: 960, createdBy: owner.id } });

  const ids: Record<string, string> = {};
  const DAY = 86_400_000;
  const at = (d: number) => { const x = new Date(Date.now() + d * DAY); x.setUTCHours(9, 0, 0, 0); return x; };
  const text = (caption: string, extra: object = {}) => ({ hook: "Creative hook (team note)", caption, hashtags: ["#oak", "#handmade", "#atelier"], slides: [], script: [], pinTitle: "", altText: "A solid oak table in daylight", ...extra });
  async function post(name: string, channel: ContentChannel, status: ContentStatus, bodies: object[], opts: { approve?: number[]; studio?: boolean; scheduled?: number; board?: string; b?: string } = {}) {
    const item = await prisma.contentItem.create({ data: { workspaceId: ws.id, brandId: opts.b ?? brand.id, title: name, channel, status, studio: opts.studio ?? false, scheduledFor: opts.scheduled !== undefined ? at(opts.scheduled) : null, plannedBoardId: opts.board ? "board-1" : null, plannedBoardName: opts.board ?? null, ownerId: owner.id } });
    ids[name] = item.id;
    for (const [i, body] of bodies.entries()) {
      const v = await prisma.contentVersion.create({ data: { contentItemId: item.id, version: i + 1, body: body as Prisma.InputJsonValue, createdBy: "agent" } });
      await prisma.qualityCheck.create({ data: { contentVersionId: v.id, overall: "PASS", results: [] } });
      if (opts.approve?.includes(i + 1)) {
        const hash = createHash("sha256").update(JSON.stringify([item.id, item.channel, v.id, v.body])).digest("hex");
        await prisma.approvalDecision.create({ data: { workspaceId: ws.id, brandId: opts.b ?? brand.id, contentItemId: item.id, contentVersionId: v.id, verdict: "APPROVED", userId: owner.id, packageHash: hash } });
      }
    }
  }
  const LONG = "Our oak table is made to be lived with. Every board is chosen by hand in the Jura, dried for two years, then oiled, never varnished, so it ages with you: the marks of dinners, homework and long Sunday lunches become part of its story. " +
    "We build each one to order in our workshop near Besançon, and we deliver it ourselves. Ask us about sizes from four to twelve seats. @boisetchiffons";
  await post("IG single", "INSTAGRAM_POST", "APPROVED", [text("A table for twelve, oiled by hand.", { photoKeys: [k("p-table.jpg")] })], { approve: [1], scheduled: 3 });
  await post("IG carousel, one picture", "INSTAGRAM_CAROUSEL", "AWAITING_APPROVAL", [text("Three ways to care for solid oak.", { photoKeys: [k("c1.jpg")], slides: ["Slide 1 note", "Slide 2 note"] })]);
  await post("IG carousel", "INSTAGRAM_CAROUSEL", "AWAITING_APPROVAL", [text(LONG, { photoKeys: [k("c1.jpg"), k("c2.jpg"), k("c3.jpg"), k("c4.jpg")], slides: ["Slide note one", "Slide note two"] })], { scheduled: 5 });
  await post("IG carousel v2 approved, v3 not", "INSTAGRAM_CAROUSEL", "AWAITING_APPROVAL", [
    text("Version one.", { photoKeys: [k("c1.jpg"), k("c2.jpg")] }),
    text("Version two, the approved one.", { photoKeys: [k("v2a.jpg"), k("v2b.jpg")] }),
    text("Version three, edited after approval.", { photoKeys: [k("v3a.jpg"), k("v3b.jpg")] }),
  ], { approve: [2], scheduled: 6 });
  await post("IG reel", "INSTAGRAM_REEL", "APPROVED", [text("Watch the oil go on.", { photoKeys: [k("reel-cover.jpg")], videoKey: k("clip.mp4") })], { approve: [1] });
  await post("Studio reel", "INSTAGRAM_REEL", "AWAITING_APPROVAL", [text("Made in Reels.", { videoKey: k("studio-render.mp4"), photoKeys: [k("reel-cover.jpg")], presenter: "anna", language: "fr" })], { studio: true });
  await post("IG reel, failed video", "INSTAGRAM_REEL", "AWAITING_APPROVAL", [text("This clip is broken.", { videoKey: k("broken.mp4") })]);
  await post("IG story", "INSTAGRAM_STORY", "AWAITING_APPROVAL", [{
    frames: [1, 2, 3].map((i) => ({ label: `Frame ${i}`, headline: `Frame ${i} headline`, mediaKind: "photo", renderedKey: k(`stories/s1-${i}.jpg`) })).concat([{ label: "Frame 4", headline: "Not rendered", mediaKind: "photo", renderedKey: undefined as unknown as string }]),
    cta: "Shop the table", link: "https://www.boisetchiffons.fr/tables",
  }]);
  await post("Facebook with picture", "FACEBOOK_POST", "AWAITING_APPROVAL", [text(LONG + "\n\n" + LONG, { photoKeys: [k("fb.jpg")] })]);
  await post("Facebook text only", "FACEBOOK_POST", "AWAITING_APPROVAL", [text("Open workshop this Saturday from 10:00. Come and see how a table is made. https://www.boisetchiffons.fr/atelier", { photoKeys: [] })]);
  await post("Pinterest pin", "PINTEREST_PIN", "AWAITING_APPROVAL", [text(LONG + " " + LONG, { pinTitle: "Solid oak dining table for twelve, oiled by hand in the Jura, delivered by the makers themselves to your door", pinLink: "https://www.boisetchiffons.fr/tables/oak-twelve", photoKeys: [k("pin.jpg")] })], { board: "Dining rooms" });
  await post("IG missing picture", "INSTAGRAM_POST", "AWAITING_APPROVAL", [text("The file of this one is gone.", { photoKeys: [k("gone.jpg")] })]);
  await post("Atelier Nord post", "INSTAGRAM_POST", "AWAITING_APPROVAL", [text("Another brand's post.", { photoKeys: [k("nord.jpg", second.id)] })], { b: second.id });
  console.log(JSON.stringify({ workspaceId: ws.id, brandId: brand.id, secondBrandId: second.id, ids }));
}

main().finally(() => prisma.$disconnect());
