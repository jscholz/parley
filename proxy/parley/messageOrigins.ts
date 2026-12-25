/** Origins a client may set on POST /api/parley/messages (forwarded as
 *  `metadata.origin`, ABSTRACT_AGENT_PROTOCOL §Request body):
 *    live_ask    — a live voice call asking the agent (audio-bridge
 *                  agent_turn.py). The text is the call's digest + the
 *                  request; clients show one compact "asked during the call"
 *                  line with the digest behind a disclosure.
 *    live_cancel — the agent's stop command a live call sends for a
 *                  hand-over it withdrew (agent_turn.py AgentTurns.cancel).
 *                  A backend that knows the origin shows neither it nor the
 *                  agent's reply to it as conversation, so it holds for
 *                  exactly that message: `/stop`, nothing attached. */
export const HTTP_ORIGINS: ReadonlySet<string> = new Set(['live_ask', 'live_cancel']);

/** The origin a request may carry, or undefined (an ordinary message). */
export function claimedOrigin(origin: unknown, text: string, attachments: unknown[] | undefined): string | undefined {
  if (typeof origin !== 'string' || !HTTP_ORIGINS.has(origin)) return undefined;
  if (origin === 'live_cancel' && (text.trim() !== '/stop' || (attachments?.length ?? 0) > 0)) return undefined;
  return origin;
}
