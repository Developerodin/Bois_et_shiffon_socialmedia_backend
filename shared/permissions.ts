/** Every permission key, its group and what it allows: the catalog the server enforces and the admin console lists. */
export const PERMISSIONS = [
  // Workspace scope: held through the workspace role.
  ["workspace.manage", "workspace", "Rename the workspace, manage billing and ownership"],
  ["members.read", "members", "See workspace members and their roles"],
  ["members.manage", "members", "Change member roles and remove members"],
  ["invitations.manage", "members", "Invite people to the workspace and revoke invitations"],
  ["roles.read", "roles", "See roles and their permissions"],
  ["roles.manage", "roles", "Create, edit and delete custom roles"],
  ["audit.read", "audit", "Read the audit log"],
  ["brand.create", "brands", "Create projects (brands)"],
  ["brand.archive", "brands", "Archive and restore projects"],
  ["voices.manage", "voices", "Clone voices for the workspace, and rename or delete them"],
  // Project scope: a workspace role holding these gets them on every project;
  // a project role gets them on its one project.
  ["brand.read", "project", "Open the project and its workspace areas"],
  ["project.members.manage", "project", "Invite people to this project and change their project roles"],
  ["agents.read", "agents", "See agents and the Agent Log"],
  ["agents.run", "agents", "Run agents and change their schedules"],
  ["context.edit", "context", "Edit brand strategy documents"],
  ["context.confirm", "context", "Confirm strategy documents as brand truth"],
  ["rules.approve", "context", "Approve brand rules and product claims"],
  ["content.create", "content", "Create and edit briefs and drafts"],
  ["content.approve", "content", "Approve content for publishing (your own only when nobody else can approve, or when you also manage the project's people)"],
  // Makes its holder a client on the project (isClientGrant): never in Owner, Admin or Project admin (permissions.catalog.ts).
  ["content.approveAsClient", "content", "Approves as the client: their approval is marked as the client's and never counts as the team's review; sees only tasks shared with the client; can't erase CRM data. The role may hold other permissions, but not \"See and assign every task\""],
  ["content.download", "content", "Download post packages and exports"],
  // Override on the refusal "the date changed while you were reviewing" (decide's dateOverride).
  ["content.approveDateChange", "content", "Approve a post anyway when its date changed during review (confirms the new date)"],
  ["publish.execute", "publishing", "Publish or schedule approved content"],
  ["integrations.manage", "publishing", "Connect and disconnect channel accounts"],
  ["inbox.read", "customers", "Read customer messages and reviews"],
  ["analytics.read", "analytics", "See performance, learning notes and reports"],
  ["commercial.manage", "commercial", "Set product priorities, campaigns and offers"],
  // crm.read / ads.read: business figures (Shopify orders and sales; Meta ad spend, results and budgets). Staff who run
  // the project only: not Creator, Approver, Viewer or Client reviewer. Editing budgets, FX and VAT is commercial.manage.
  ["crm.read", "crm", "See orders and sales totals"],
  ["ads.read", "ads", "See ad spend, results and budgets"],
  // crm.manage: customer records, notes and quotes (Phase 3). crm.read stays orders and sales totals.
  ["crm.manage", "crm", "See customer records and notes, and write quotes"],
  ["tasks.read", "tasks", "See tasks and projects, and comment"],
  ["tasks.manage", "tasks", "Create tasks and edit your own"],
  // tasks.all: see and assign every task of the project. Without it, someone sees only the tasks they own (or their
  // project role owns), review, unblock or created. Staff only: a client reviewer never holds it. Assigning also needs
  // tasks.manage, so a role with tasks.all alone sees every task but can't give one to anyone.
  ["tasks.all", "tasks", "See and assign every task"],
] as const;

export type PermissionKey = (typeof PERMISSIONS)[number][0];

/**
 * The key that makes a project grant a client grant. It restricts and gives nothing, so the "do you hold what you
 * give" rules leave it out (server assertCanGive and assertOutranks; the web's projectRoleRefusal).
 */
export const CLIENT_KEY = "content.approveAsClient" satisfies PermissionKey;

/**
 * Reading a business's connected accounts: people who answer customers, publish (they pick the account) or manage
 * the accounts. Any one of these is enough; a client reviewer holds none.
 */
export const CONNECTIONS_READ = ["inbox.read", "publish.execute", "integrations.manage"] as const satisfies readonly PermissionKey[];

/**
 * Seeing and being given a CRM-area task (follow-ups, quote reminders): people who answer customers or manage customer
 * records. Any one is enough; the matrix decides (a client reviewer holds neither by default).
 */
export const CRM_TASK_KEYS = ["inbox.read", "crm.manage"] as const satisfies readonly PermissionKey[];
