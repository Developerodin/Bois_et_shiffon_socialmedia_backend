/**
 * The story check rows about the frames' media, with no imports: the content list and the rewrite cap
 * (server/content/rewrite-cap.ts) read them without loading the story renderer. Re-exported where they used to live
 * (stories/body.ts, stories/checks.ts, stories/writer.ts).
 */

/** The story check row that says who confirmed each frame's rights (stories/checks.ts). */
export const ASSET_RIGHTS = "Asset rights";

/** Story check rows about the frames' media, not their text: the Creator can't fix these, so it doesn't rewrite for them. */
export const STORY_MEDIA_CHECKS = ["Frames", "Frame files", ASSET_RIGHTS] as const;

/** Whether a check's blockers are all about the frames' media (no photo, wrong file, rights): rewriting text can't fix them. */
export function onlyMediaBlockers(results: { check: string; status: string }[]): boolean {
  const blockers = results.filter((r) => r.status === "blocker");
  return blockers.length > 0 && blockers.every((r) => (STORY_MEDIA_CHECKS as readonly string[]).includes(r.check));
}
