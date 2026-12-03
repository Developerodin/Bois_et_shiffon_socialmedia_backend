import { invalidBody } from "@/server/crm/common";
import { ConversationCreate, ConversationListQuery, createConversation, listConversations } from "@/server/crm/conversations";
import { bodyOf, crmRoute, json } from "@/server/crm/route";

/**
 * Conversations, latest first, 50 a page: `?customerId=&q=&cursor=` (inbox.read, as the queue). `q` matches the
 * subject only (at least 2 characters); the customer shows by name and id, never their contact details.
 */
export const GET = crmRoute(["inbox.read"], async (scope, _p, request) => {
  const query = ConversationListQuery.safeParse(Object.fromEntries(new URL(request.url).searchParams));
  if (!query.success) return invalidBody(query.error.issues[0]?.message);
  return json(await listConversations(scope, query.data));
});

/** A logged conversation with its first message, on a customer: inbox.read and crm.manage (it links a customer). */
export const POST = crmRoute(["inbox.read", "crm.manage"], async (scope, _p, request) => {
  const body = await bodyOf(request, ConversationCreate);
  if (body instanceof Response) return body;
  return json({ conversation: await createConversation(scope, body) }, 201);
});
