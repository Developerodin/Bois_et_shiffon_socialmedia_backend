/** One message on a post, as this reader may see it. A client is only ever sent the messages of their own conversation. */
export type PostMessageDto = {
  id: string;
  body: string;
  at: string;
  /** The writer's name; "A team member" or "A client" when it can't be told. */
  by: string;
  mine: boolean;
  /** A client wrote it, also after they left. */
  byClient: boolean;
  /** The writer can't open the project any more. For the line with their name only. */
  gone: boolean;
  /** Who it was sent to, on the reader's own messages and (for the team) on those a client can read; null: the team. */
  to: string | null;
  /** The team wrote it and a client can read it. Never said to a client. */
  forClient: boolean;
  /** Who an answer to it would reach now, and whether they are a client; null: this reader can't answer it. */
  answerTo: { names: string[]; client: boolean } | null;
};

/** GET and POST …/content/:id/messages. */
export type PostMessagesDto = {
  /** Oldest first, the newest 200. */
  messages: PostMessageDto[];
  more: boolean;
  /** Who a new message to the team would reach, by name, and why them: who looks after the post, who runs the project, or who works on posts. */
  to: string[];
  toKind: "owner" | "admins" | "workers";
  /** The clients this reader may write to first; empty for everyone who may not. `email`: only where two share a name. */
  clients: { id: string; name: string; email?: string }[];
};

/**
 * What POST takes: a message to the team, an answer (`client`: whether the page said a client will read it; false from a
 * client's page), or a message to a client first. The server refuses when what the page said is no longer true.
 */
export type PostMessageBody = { text: string; requestId: string } & ({ replyTo?: undefined; clientId?: undefined } | { replyTo: string; client: boolean } | { clientId: string });
