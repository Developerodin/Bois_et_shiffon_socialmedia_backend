import { z } from "zod";
import { YOUTUBE_PRIVACY } from "@/shared";

/**
 * A YouTube post's settings as the editor sends them: the edit action and the unsaved preview both take this, so what
 * previews is what saving accepts. These bounds only keep the request small; youtubeProblem checks YouTube's own limits.
 */
export const YouTubeEdit = z.object({ title: z.string().max(300).optional(), privacy: z.enum(YOUTUBE_PRIVACY).optional(), madeForKids: z.boolean().optional(), tags: z.array(z.string().max(100)).max(50).optional() });
