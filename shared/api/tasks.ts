import type { TaskAction } from "../tasks";
import type { AdAlertKind, SeoAlertKind } from "../data-sources";
import type { StartWorkflowRequest, WorkflowNoticeEvent, WorkflowStage } from "../contract/content-workflow";
import type { NotificationAction, NotificationCategory, ProblemPlace } from "../notification-meta";

/**
 * A person on a task; `gone` when the account no longer exists or can't see it; `client` when they are a client
 * reviewer on the brand (owner, blocked-on and project-owner pickers list staff only).
 */
export type TaskPersonDto = { id: string; name: string; gone: boolean; client: boolean };

export type TaskDto = {
  id: string;
  title: string;
  description: string | null;
  status: string;
  priority: string;
  areas: string[];
  dueOn: string | null;
  blockedReason: string | null;
  url: string | null;
  changeKind: string | null;
  acceptanceCriteria: string | null;
  previewUrl: string | null;
  checkedLiveAt: string | null;
  checkedLiveById: string | null;
  recheckOn: string | null;
  completedAt: string | null;
  workProjectId: string | null;
  contentItemId: string | null;
  /** The audit (SEO or GEO) this task came from, the finding's pages when made, and when an audit stopped finding it. */
  findingKind: "SEO" | "GEO" | null;
  findingUrls: string[];
  findingClearedAt: string | null;
  createdAt: string;
  updatedAt: string;
  owner: TaskPersonDto | null;
  /** The project role that owns the task until someone with it takes it (then `owner`); never set with `owner`. */
  ownerRole: { id: string; name: string } | null;
  reviewer: TaskPersonDto | null;
  blockedOn: TaskPersonDto | null;
  project: { id: string; name: string } | null;
  post: { id: string; title: string } | null;
  checklist: { done: number; total: number };
  actions: TaskAction[];
};

/** A post of yours that needs action, listed with GET tasks?view=mine (first page, content work only). */
export type PostRow = { id: string; title: string; channel: string; status: string; scheduledFor: string | null };

/** GET tasks?view=today: counts and the first few of each list. */
export type TodayDto = {
  mine: { count: number; tasks: TaskDto[] };
  approvals: { count: number; tasks: TaskDto[] };
  blockers: { count: number; tasks: TaskDto[] };
};

export type WorkProjectDto = {
  id: string;
  name: string;
  description: string | null;
  status: string;
  startsOn: string | null;
  dueOn: string | null;
  campaignId: string | null;
  clientVisible: boolean;
  owner: TaskPersonDto | null;
  progress: { done: number; total: number };
};

/** A dated step of a work project; done when `doneAt` is set. */
export type WorkProjectMilestoneDto = { id: string; title: string; dueOn: string; doneAt: string | null; position: number };

/**
 * GET work-projects/:id: milestones, the viewer's visible tasks counted by status, and the linked campaign with its posts
 * in the calendar window.
 */
export type WorkProjectDetailDto = WorkProjectDto & {
  campaign: { id: string; name: string } | null;
  milestones: WorkProjectMilestoneDto[];
  taskCounts: Record<string, number>;
  posts: PostRow[];
};

export type NotificationDto = {
  id: string;
  kind: string;
  /** Unread notices come grouped by kind and business: how many this row stands for (1 for a single one). */
  count: number;
  /** The task's brand: opening it may switch brand. */
  brandId: string;
  taskId: string | null;
  taskTitle: string | null;
  actor: TaskPersonDto | null;
  /**
   * AD_ALERT and SEO_ALERT notices: the alert's kind and its one-line text (cleaned on the server); null for task
   * notices. `seoUrl` (SEO_ALERT, a page's alert): the lead page's URL as the server rebuilt it, for the URL page link.
   */
  alert: { kind: AdAlertKind | SeoAlertKind; text: string; seoUrl?: string } | null;
  /**
   * WORKFLOW notices (null for the others): the workflow, what happened, and the numbers as they were when it happened:
   * `count` ideas (ideas), planned posts (plan), briefs (briefs), drafts awaiting approval (drafts), blocked drafts
   * (blocked); `ready` drafts awaiting approval beside the blocked ones; `stage` the failed one. `input`: the
   * workflow's stored products and destinations, for its scope line. `actor` is who cancelled it (cancelled).
   * Unread ones are grouped per workflow: the newest stands for the rest (`count` above is the group's size).
   */
  workflow: {
    id: string;
    event: WorkflowNoticeEvent;
    count: number;
    ready?: number;
    stage?: WorkflowStage;
    input: Pick<StartWorkflowRequest, "productMode" | "productIds" | "targets" | "start">;
  } | null;
  /**
   * The notice's workflow id, also when `workflow` is null (its workflow's details couldn't be read): a group mark-read
   * names it, so it never widens to every WORKFLOW notice. Optional: servers before this field don't send it.
   */
  workflowId?: string | null;
  /**
   * POST_DATE notices (null or absent for the others): the post whose planned date changed, from when to when (ISO,
   * null = no date), the zone it was set in, and whether it was a scheduled post's Move. Fixed when written.
   */
  postDate?: { itemId: string; title: string; op: "set" | "clear" | "move"; from: string | null; to: string | null; timeZone: string } | null;
  /**
   * PUBLISH_PROBLEM notices (null or absent for the others): auto-publish couldn't book this approved post, and why.
   * `cause` "disconnected": it was booked, and its account was disconnected; `message` is then the whole sentence.
   * Fixed when written. `project`: the project's name, on a line for several posts. Optional: servers before this field don't send it.
   */
  publishProblem?: { itemId: string; title: string; message: string; cause?: "disconnected"; project?: string } | null;
  /**
   * CHANNEL_DISCONNECTED notices (null or absent for the others): the network (an IntegrationProvider) whose account
   * isn't connected, and how many future posts were planned for it when written.
   */
  disconnected?: { provider: string; count: number } | null;
  /**
   * REVIEW_ALERT notices (null or absent for the others): the Google review's id and its stars when it rang, and
   * whether it had changed since it was written (an edit or a reply moved it). No name or text. Optional: servers
   * before this field don't send it.
   */
  review?: { reviewId: string; rating: number; changed: boolean } | null;
  /**
   * REVIEW_REPLY notices (null or absent for the others): what it is about (drafts waiting for approval, drafts not
   * written, replies with problems) and its count for the day, as stored. Counts only. Optional: servers before this
   * field don't send it.
   */
  reviewReply?: { event: "drafts" | "ai_failed" | "problems"; count: number } | null;
  /**
   * POST_NOTICE notices (null or absent for the others): what happened on the post. `message`: someone wrote to you;
   * `answer`: someone answered you; `toClient`: a colleague wrote to a client (`clientName`) on a post you look after.
   * `waiting`: it waits for your approval; `check`: a draft failed its quality check and needs your decision; `ready`: it
   * can be scheduled (these three are one line per project, `project` names it). `approved`, `changes`, `rejected`: what
   * the actor decided; `state`: the approved post can be scheduled (`ready`) or already is, or the changes are yours to
   * make (`edit`); `wasScheduled`: asking for them took the post off the schedule. `text`: the message's or note's first 140 characters. Fixed when written. Optional: servers before
   * this field don't send it.
   */
  postNotice?: { event: string; itemId: string; title: string; text: string; clientName?: string; state?: "ready" | "scheduled" | "edit" | "teamEdits"; wasScheduled?: true; project?: string } | null;
  /**
   * ACCOUNT_PROBLEM notices (null or absent for the others), sent only to a caller that asks for them (`?problems=1` on
   * the list and the count): `text` is the sentence to show, `cause` an id from account-problems.ts for the "How to fix
   * it" window (one this version may not know), `since` when it was first noticed. `attempt`: a connect this person
   * tried that failed. `until` (meta-access-ending, access-ending): when the access ends, ISO. `fixedAt`: it works again.
   */
  problem?: { provider: string; cause: string; text: string; place: ProblemPlace; since: string; attempt: boolean; until: string | null; fixedAt: string | null } | null;
  /** Its category and its one action, from the stored kind and workflow event (notificationMeta); the bell shows these. */
  category: NotificationCategory;
  action: NotificationAction | null;
  readAt: string | null;
  createdAt: string;
};

export type NotificationPageDto = { notifications: NotificationDto[]; nextCursor: string | null };

export type SearchResultDto = {
  kind: "task" | "project" | "post" | "product" | "campaign";
  id: string;
  title: string;
  /** A post's idea, when the search matches the idea's name; older servers don't search it. */
  idea?: string;
};

/** GET search: up to 5 hits per kind, best match first; a kind the viewer can't read is always empty. */
export type SearchResultsDto = { tasks: SearchResultDto[]; projects: SearchResultDto[]; posts: SearchResultDto[]; products: SearchResultDto[]; campaigns: SearchResultDto[] };

/**
 * POST tasks/from-note: what the model proposes from a pasted note; nothing is stored. `ownerId` is set only when the
 * note named someone who reads the brand's tasks; the person edits these, then sends the kept ones to POST tasks/batch.
 */
export type TaskProposalDto = { title: string; description?: string; areas: string[]; ownerId?: string; dueOn?: string; priority: string };
export type TaskProposalsDto = { proposals: TaskProposalDto[] };

/** One checklist line of a task; done when `doneAt` is set. */
export type TaskChecklistItemDto = { id: string; text: string; position: number; doneAt: string | null; doneById: string | null };

/** A comment as the viewer may read it (a client never gets `internal` ones). `author` is null for SYSTEM comments. */
export type TaskCommentDto = { id: string; kind: string; body: string; author: TaskPersonDto | null; byClient: boolean; internal: boolean; createdAt: string };

/** A brand photo on a task: a before/after screenshot or other. `url` is a signed link, valid for an hour. */
export type TaskAttachmentDto = { id: string; mediaUploadId: string; role: string; createdById: string; createdAt: string; url: string };

/**
 * GET tasks/:id (and the task an action or edit returns): the list row plus its checklist lines, photos and files.
 * `clientVisible`: some client reviewer can see the task (its reviewer is a client, or its project is shared);
 * `viewerIsClient`: the person reading is a client reviewer.
 */
export type TaskDetailDto = TaskDto & { checklistItems: TaskChecklistItemDto[]; attachments: TaskAttachmentDto[]; files: TaskFileDto[]; clientVisible: boolean; viewerIsClient: boolean };

/**
 * A document on a task. `fileName` is as the person named it: show it as text only. `url` is a signed link, valid for an
 * hour, that always downloads (never opens in the browser) under a plain ASCII name.
 */
export type TaskFileDto = { id: string; fileName: string; contentType: string; bytes: number; createdById: string; createdAt: string; url: string };
