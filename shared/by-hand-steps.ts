/**
 * How to post a story by hand from the web download. Shown in the web panel and written into the zip's steps.txt.
 * No server imports, so the client panel can use it. The phone has its own translated steps (posts.json
 * stories.byHandView), worded for frames saved straight to the phone.
 */
export const BY_HAND_STEPS = [
  "Unzip the download and send the frames to your phone.",
  "Open Instagram, tap + and choose Story.",
  "Add the frames in order, frame-1 first, as one story.",
  "If the story has a link, add a Link sticker and paste it.",
  "Post it, then come back and tap “I posted it”.",
];

/** A Facebook Page's story: no line about a link, as we haven't confirmed a Page's story can have one. */
const FACEBOOK_STEPS = [
  "Unzip the download and send the frames to your phone.",
  "Open Facebook as your Page, and choose Create story.",
  "Add the frames in order, frame-1 first, as one story.",
  "Post it, then come back and tap “I posted it”.",
];

/** The steps for a story's own channel. */
export const byHandSteps = (channel?: string) => (channel === "FACEBOOK_STORY" ? FACEBOOK_STEPS : BY_HAND_STEPS);

/** The zip's steps.txt: the link (if any; a Facebook story's is left out), then the numbered steps. */
export function stepsText(link: string | null | undefined, channel?: string) {
  const top = channel === "FACEBOOK_STORY" ? "" : `${link ? `Link: ${link}` : "No link on this story."}\n\n`;
  return `${top}${byHandSteps(channel).map((s, i) => `${i + 1}. ${s}`).join("\n")}\n`;
}
