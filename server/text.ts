// Titles are data written by agents and people: one line, no control characters, short.
// Zero-width and bidi characters go too, so a title can't hide or reorder text.
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]+/g;

export const cleanTitle = (t: string) => t.replace(UNSAFE, " ").trim().slice(0, 100) || "(untitled)";

// The same character rules as cleanTitle with the caller's length, for untrusted text that must survive whole
// (a URL must keep every character for urlKey) or is longer than a title (a finding's detail). Empty stays empty.
export const cleanText = (t: string, max: number) => t.replace(UNSAFE, " ").trim().slice(0, max);

// What a person wrote to us, over several lines. The same characters go, except line breaks and the joiners U+200C and
// U+200D, which Persian, Hindi and joined emoji need. Nothing is cut: the caller refuses what is too long. A lone half
// of a surrogate pair becomes U+FFFD, as Postgres would otherwise be sent text that isn't valid. Only joiners: empty.
const UNSAFE_IN_MESSAGE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b\u200e\u200f\u2028-\u202e\u2060-\u2069\ufeff]+/g;
export const cleanMessage = (t: string) => {
  const clean = t.toWellFormed().replace(/\r\n?/g, "\n").replace(UNSAFE_IN_MESSAGE, " ").trim();
  return /[^\s\u200c\u200d]/.test(clean) ? clean : "";
};

/** An error for a log line by its name and code only: its message can quote the data it failed on. */
export const errorLabel = (error: unknown) => `${error instanceof Error ? error.name : typeof error} ${(error as { code?: unknown } | null)?.code ?? ""}`.trim();

/**
 * Untrusted data for a prompt, as JSON between <data> tags. Every "<" and ">" in it is escaped (\u003c, \u003e: the
 * same text once parsed), so nothing inside it, however nested ("</da<data>ta>"), can close the block or open another
 * tag, and one page's text can't pose as another page.
 */
export const dataBlock = (data: unknown) => `<data>\n${JSON.stringify(data).replace(/</g, "\\u003c").replace(/>/g, "\\u003e")}\n</data>`;
