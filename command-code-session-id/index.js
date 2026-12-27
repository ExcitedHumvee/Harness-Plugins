/**
 * Command Code session header for DSH pi-ai inference calls.
 *
 * The Command Code Provider API rejects a proxy request with
 * `session_id_required` when no session identifier is sent. It accepts any
 * stable printable-ASCII value up to 256 characters, so a conversation-stable
 * id is what it wants — and DSH already has one: the session id it hands the
 * LLM runtime for every agent request.
 *
 * This Host plugin listens on the `llm-pi-ai/request-headers` waterfall (which
 * runs for every pi-ai inference call, before the request leaves the harness)
 * and, for the configured provider routes, sets `CommandCode-Session-Id` to
 * that session id. Other providers are left untouched: the listener only edits
 * the request-owned headers and returns `next()`.
 *
 * @module dsh-command-code-session-id
 */

import { randomUUID } from 'node:crypto';

/** Header name the Command Code API reads. */
const SESSION_HEADER = 'CommandCode-Session-Id';

/** Provider routes that need the header (DSH provider keys, not model ids). */
const DEFAULT_PROVIDERS = ['command-code'];

/**
 * Resolve the value to send for one request.
 *
 * The harness session id is `session-<uuid>`, already printable ASCII under
 * 256 characters, so it is sent verbatim when present. Without one (a call
 * outside an agent session), fall back to a UUID generated once per plugin
 * activation and reused for the rest of that activation so a conversation
 * never flaps between two values.
 *
 * @param {string | undefined} sessionId - the request's harness session id.
 * @param {string} fallback - activation-scoped fallback id.
 * @returns {string} a non-empty session id.
 */
function sessionHeaderValue(sessionId, fallback) {
  if (typeof sessionId === 'string' && sessionId.length > 0) return sessionId;
  return fallback;
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx - the plugin context.
 * @param {{ providers?: string[] }} [config] - which provider routes need the header.
 */
export function apply(ctx, config) {
  const configured = config?.providers;
  const providers = new Set(
    Array.isArray(configured) && configured.length > 0 ? configured : DEFAULT_PROVIDERS,
  );
  // Stable for this activation when a request has no session id to reuse.
  const fallback = randomUUID();

  ctx.on('llm-pi-ai/request-headers', (request, headers, next) => {
    if (providers.has(request.provider) && !headers.has(SESSION_HEADER)) {
      headers.set(SESSION_HEADER, sessionHeaderValue(request.sessionId, fallback));
    }
    return next();
  });
}
