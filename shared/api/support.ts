/** The longest "Report a problem" message: characters after cleaning and trimming. The form and the server both check it. */
export const SUPPORT_MESSAGE_MAX = 2_000;

/** POST /api/v1/support-requests. `page`: the path only. The suspended form (/api/v1/auth/suspended-report) sends only `message`. */
export type SupportRequestBody = { message: string; page?: string; workspaceId?: string };
