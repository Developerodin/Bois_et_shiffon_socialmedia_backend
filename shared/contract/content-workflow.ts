/**
 * Content workflows ("create posts with agents"): POST/GET .../content-workflows and GET/PATCH .../content-workflows/[id]
 * (PATCH: cancel, retry, approve a gate, or edit a planned post at REVIEW_PLAN).
 * The client sends ids only; the server checks every one against the workspace and brand (server/content/workflow.ts).
 * Every field beyond these is refused, so a later phase adds fields without breaking older clients; the fields added
 * since are optional.
 */
/** web-chain: the web's "Run the chain" on posts already planned or briefed (start "brief"). */
export const WORKFLOW_SOURCES = ["web-ideas", "web-wizard", "web-chain", "mobile", "automation"] as const;
/** manual: the posts feature only the chosen products. catalogue: the Brief writer picks from the catalogue, as today.
 * none: brand posts with no product. scout: Scout recommends products from the catalogue for each idea (an idea may
 * have none: brand first), and the person keeps, removes or replaces them when approving the ideas. */
export const WORKFLOW_PRODUCT_MODES = ["manual", "catalogue", "none", "scout"] as const;
/** The stages a workflow runs, in order. Scout runs only in a workflow that starts with it. Scout and the Planner are
 * paid; the rest are free. A workflow stops after Scout, the Planner and the Brief writer for one approval of that
 * stage's output (the batch, not each item); the Creator and Quality then run through to the usual approval of each post. */
export const WORKFLOW_STAGES = ["scout", "planner", "brief", "creator", "quality"] as const;
export const WORKFLOW_STATUSES = ["DRAFT", "SCOUTING", "REVIEW_IDEAS", "PLANNING", "REVIEW_PLAN", "REVIEW_BRIEFS", "RUNNING", "DONE", "NEEDS_ATTENTION", "FAILED", "CANCELLED"] as const;
export const MAX_WORKFLOW_IDEAS = 5;
export const MAX_WORKFLOW_PRODUCTS = 10;
/** The most destinations one workflow posts to: accounts and networks (WorkflowSchedule), not their formats. */
export const MAX_WORKFLOW_TARGETS = 9;
/** Products on one idea or post at most. */
export const MAX_IDEA_PRODUCTS = 3;
/** The most posts one workflow may plan: destinations × posts per destination (schedule). */
export const MAX_WORKFLOW_POSTS = 30;
/** How far ahead a workflow's plan may start (days from today). */
export const MAX_WORKFLOW_START_DAYS = 60;

/**
 * What a WORKFLOW notice in the bell is about (server/notifications/workflow.ts): started by someone else (told to the
 * people who can approve its stages), a review gate reached (ideas, plan, briefs), the drafts checked and waiting for
 * approval (drafts: the workflow finished), some drafts blocked by Quality, a stage failed, stopped short for another
 * reason (attention), or cancelled by someone else.
 */
export const WORKFLOW_NOTICE_EVENTS = ["started", "ideas", "plan", "briefs", "drafts", "blocked", "failed", "attention", "cancelled"] as const;
export type WorkflowNoticeEvent = (typeof WORKFLOW_NOTICE_EVENTS)[number];

export type WorkflowSource = (typeof WORKFLOW_SOURCES)[number];
export type WorkflowProductMode = (typeof WORKFLOW_PRODUCT_MODES)[number];
export type WorkflowStage = (typeof WORKFLOW_STAGES)[number];
export type WorkflowStatus = (typeof WORKFLOW_STATUSES)[number];

/** Where posts go: a channel (format) and the connected account to post from; null = draft only or posted by hand.
 * Several accounts of one channel, draft only among them, each get their own copy of every post (only where the server
 * allows it, else one target per channel); the same channel and account twice is refused. With several on a channel, a
 * post with no account is never published on its own. draftOnly (only with no account): true = nothing publishes its posts on its own (the
 * account is missing or broken; a person schedules them); false = bound to no account, so auto-publish takes the brand's
 * first active one, as before workflows. Absent (older clients and workflows): draft only, as it always was. */
export type WorkflowTarget = { channel: string; connectionId: string | null; draftOnly?: boolean };

/** When the plan starts and how many posts each destination gets at most. A destination is the account posted from
 * (else the channel's network, else the channel): Instagram's formats on one account count together. */
export type WorkflowSchedule = { from: string; postsPerDestination: number };

export type StartWorkflowRequest = {
  /** A fresh id per press of Start: a repeat of the same id gets the same workflow back (200), never a second charge. */
  requestId: string;
  source: WorkflowSource;
  /** "planner" (default): plan the shortlisted or chosen ideas. "scout": Scout finds ideas first, which a person
   * approves (REVIEW_IDEAS) before the Planner runs; no ideaIds then. productMode "scout" needs it. "brief": carry on
   * the brand's posts already planned or briefed outside any workflow (at most MAX_WORKFLOW_POSTS, oldest date
   * first): the Brief writer briefs those waiting for one, then the briefs wait for approval (REVIEW_BRIEFS; at once
   * when all are briefed). It takes productMode "catalogue" and no targets, products, ideas, campaign or schedule. */
  start?: "planner" | "scout" | "brief";
  /** At least one, except with start "brief" (none: the server stores the claimed posts' channels). */
  targets: WorkflowTarget[];
  productMode: WorkflowProductMode;
  /** Required (at least one) in manual mode; refused in the other modes. */
  productIds?: string[];
  campaignId?: string;
  /** Ideas to plan; absent = the shortlisted ideas, as the Planner always did. */
  ideaIds?: string[];
  /** from: YYYY-MM-DD, the brand's day (its zone, else UTC), from its today to MAX_WORKFLOW_START_DAYS ahead; posts are
   * never dated before tomorrow.
   * Absent: from tomorrow, no per-destination limit (as before). */
  schedule?: WorkflowSchedule;
};

/** The review gates: "ideas" (REVIEW_IDEAS, approving starts the Planner, paid), "plan" (REVIEW_PLAN, the Brief writer),
 * "briefs" (REVIEW_BRIEFS, the Creator). */
export const WORKFLOW_GATES = ["ideas", "plan", "briefs"] as const;
export type WorkflowGate = (typeof WORKFLOW_GATES)[number];

/** An idea kept when approving REVIEW_IDEAS; productIds (absent = as Scout left them) replaces its products: in manual
 * mode only the workflow's products, in "none" mode none. */
export type ApprovedIdea = { id: string; productIds?: string[] };

/**
 * Edits to the plan before approving it, only while the workflow waits at REVIEW_PLAN (409 otherwise). remove-post
 * cancels one planned post (repeated: 200). change-post sets its products (at most MAX_IDEA_PRODUCTS; none = a brand
 * post, or in catalogue mode the Brief writer picks; manual mode: only the workflow's products; "none" mode: none) and/or
 * its account: an ACTIVE connection of this brand for the post's channel, or null for draft only. The channel stays.
 * Where several accounts per channel are allowed: only an account of the workflow's targets, and not one (nor draft
 * only) that already has this idea's post on the channel (422).
 */
export type PlanPostEdit =
  | { action: "remove-post"; postId: string }
  | { action: "change-post"; postId: string; productIds?: string[]; connectionId?: string | null };

export type PatchWorkflowRequest =
  | { action: "cancel" }
  | { action: "retry"; stage: WorkflowStage }
  | { action: "approve"; stage: "plan" | "briefs" }
  | { action: "approve"; stage: "ideas"; ideas: ApprovedIdea[] }
  | PlanPostEdit;

/** A stage's latest run in the workflow. nothing-to-do: it ended with no work (not a failure). */
export type WorkflowStageView = {
  stage: WorkflowStage;
  state: "idle" | "queued" | "running" | "completed" | "nothing-to-do" | "failed";
  runId: string | null;
  /** A failed run that was paid for and whose credits went back (a free run, or one that delivered work, has none). */
  refunded?: boolean;
};

/** A product as a review lists it. state: stockState ("in", "out", "low", "unknown", "gone"…). */
export type WorkflowProductView = { id: string; name: string; imageUrl: string | null; sku: string | null; price: string | null; currency: string | null; state: string };
export type WorkflowIdeaView = {
  id: string; title: string; summary: string; angle: string; channels: string[]; decision: "RECOMMEND" | "HOLD" | "REJECT";
  reason: string; score: number; timing: string | null; status: string; productIds: string[];
  /** Scout's reason per product id. */
  productReasons: Record<string, string>;
};
export type WorkflowPostView = {
  id: string; title: string; channel: string; status: string; scheduledFor: string | null; connectionId: string | null;
  ideaTitle: string | null; productIds: string[];
  /** What the person approves: the planned angle, and the whole brief once written. */
  brief: { goal?: string; audience?: string; keyMessage?: string; cta?: string; visual?: string; angle?: string; questions?: string[] } | null;
};
/** What a gate asks a person to approve: the workflow's ideas, or its posts (the plan, the briefs). Sent only at a gate
 * and only to a role that may read the brand's ideas, posts and products. */
export type WorkflowReview = { gate: WorkflowGate; ideas: WorkflowIdeaView[]; posts: WorkflowPostView[]; products: WorkflowProductView[] };

export type WorkflowView = {
  id: string;
  status: WorkflowStatus;
  source: WorkflowSource;
  createdAt: string;
  input: StartWorkflowRequest;
  stages: WorkflowStageView[];
  /** The workflow's posts, counted per ContentStatus. */
  posts: Record<string, number>;
  /** At NEEDS_ATTENTION: its drafts Quality has yet to check (DRAFT_REVIEW also counts those it blocked), so whether a
   * Quality retry has work. Absent otherwise, and from older servers. */
  unchecked?: number;
  /** At REVIEW_PLAN, from GET .../content-workflows/[id] only: the latest plan left posts out at MAX_WORKFLOW_POSTS.
   * Absent otherwise, and from older servers. */
  limitReached?: boolean;
  /** At a gate (REVIEW_IDEAS, REVIEW_PLAN, REVIEW_BRIEFS), from GET .../content-workflows/[id] only. */
  review?: WorkflowReview;
};
