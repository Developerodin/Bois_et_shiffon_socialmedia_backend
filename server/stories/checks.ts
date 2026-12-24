import type { CheckResult } from "@/server/content/rules";
import { ASSET_RIGHTS, FACEBOOK_MIN_CLIP_SECONDS, FRAME_MAX_BYTES, rightsLines, STORY_LIMITS, type StoryBody } from "@/server/stories/body";
import { textFits } from "@/server/stories/render";

import { STORY_MEDIA_CHECKS } from "@/server/stories/media-checks";
export { STORY_MEDIA_CHECKS };
const [FRAMES, FRAME_FILES] = STORY_MEDIA_CHECKS;

const MAX_CLIP_SECONDS = STORY_LIMITS.clipSeconds + 0.5; // the window plus encoder slack

const row = (check: string, ok: boolean, okNote: string, badNote: string, bad: CheckResult["status"] = "blocker"): CheckResult =>
  ({ check, status: ok ? "pass" : bad, note: ok ? okNote : badNote });

/** Story-only rules; the shared text, product and offer rows are added by the Quality agent. */
export function checkStory(body: StoryBody, channel?: string): CheckResult[] {
  const { frames } = body;
  const facebook = channel === "FACEBOOK_STORY";
  const [min, max] = STORY_LIMITS.frames;
  const unrendered = frames.flatMap((f, i) => (f.renderedKey && f.file ? [] : [i + 1]));
  const framesOk = frames.length >= min && frames.length <= max && !unrendered.length;
  const framesBad = frames.length < min || frames.length > max
    ? `A story needs ${min} to ${max} frames; this one has ${frames.length}.`
    : `Frame ${unrendered.join(", ")} has no picture yet.`;

  const fileProblems = frames.flatMap((f, i) => {
    if (!f.file) return [];
    const clip = f.mediaKind === "video" || f.file.durationSec != null;
    const p: string[] = [];
    if (f.file.width !== 1080 || f.file.height !== 1920) p.push(`is ${f.file.width}×${f.file.height}, not 1080×1920`);
    if (f.file.bytes > FRAME_MAX_BYTES) p.push("is over 8 MB");
    if (clip && (f.file.durationSec ?? 0) > MAX_CLIP_SECONDS) p.push(`runs ${f.file.durationSec}s, over ${MAX_CLIP_SECONDS}s`);
    if (facebook && clip && (f.file.durationSec ?? 0) < FACEBOOK_MIN_CLIP_SECONDS) p.push(`runs ${f.file.durationSec ?? 0}s, under Facebook's ${FACEBOOK_MIN_CLIP_SECONDS}s`);
    return p.length ? [`Frame ${i + 1} ${p.join(" and ")}`] : [];
  });

  const unfit = frames.flatMap((f, i) => {
    const r = textFits(f, i === frames.length - 1, body.cta);
    return r.fits ? [] : [`Frame ${i + 1} (${r.field})`];
  });

  // Nothing in a Facebook story opens a link, so only its CTA counts.
  const missing = !facebook && !body.link.trim() ? ["link"] : [];
  if (!body.cta.trim()) missing.push("CTA");

  // Bodies stored before 2026-11-20 may hold the confirmer's email as their name: rightsLines never writes it.
  const rights = rightsLines(frames, (r) => r.name);
  const noRights = rights.flatMap((r, i) => (r ? [] : [i + 1]));

  return [
    row(FRAMES, framesOk, `${frames.length} frames, all rendered.`, framesBad),
    row(FRAME_FILES, !fileProblems.length, "Every frame file is 1080×1920 and within the size limits.", `${fileProblems.join("; ")}.`),
    row("Text fits", !unfit.length, "All text fits its frame.", `Text doesn't fit: ${unfit.join(", ")}.`),
    row("Link and CTA", !missing.length, facebook ? "The CTA is set." : "Link and CTA are set.", `No ${missing.join(" or ")} set.`, "warn"),
    row(ASSET_RIGHTS, !noRights.length, rights.join("; "), `Frame ${noRights.join(", ")} has no rights confirmation.`),
    { check: "Visual review", status: "warn", note: "Not checked: the photos and clips weren't reviewed by AI." },
  ];
}
