/**
 * The fixed list of idea themes (Phase 3 diversity): Scout reads ideas and posts into these
 * (server/content/idea-similarity.ts) and counts the brand's coverage by them (server/content/idea-coverage.ts).
 */
export const IDEA_THEMES = [
  "education",
  "buying guidance",
  "styling",
  "comparison",
  "care",
  "seasonal",
  "room planning",
  "storytelling",
  "customer questions",
  "demo",
] as const;
export type IdeaTheme = (typeof IDEA_THEMES)[number];
