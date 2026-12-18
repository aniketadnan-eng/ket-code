/**
 * Pure per-chat helpers for the renderer (no React, no DOM).
 * Keeps the session-isolation rules in one testable place:
 *   - every chat has its own stream, live message copy and queue
 *   - switching chats never shows, stops or consumes another chat's turn
 *   - approval cards stay with the chat that asked for them
 */
export const STREAM_STUCK_MS = 90000;

/** Stream object for one chat (null when that chat is idle). */
export function streamFor(streams, sessionId) {
  if (!sessionId || !streams) return null;
  return streams[sessionId] ?? null;
}

/** Immutable add/remove of one chat's stream. */
export function setStreamIn(streams, sessionId, value) {
  const next = { ...(streams || {}) };
  if (value) next[sessionId] = value;
  else delete next[sessionId];
  return next;
}

/** A turn with no event for longer than stuckMs is treated as hung. */
export function isStreamStuck(stream, now = Date.now(), stuckMs = STREAM_STUCK_MS) {
  if (!stream) return false;
  return now - (stream.lastEvAt ?? stream.t0 ?? 0) > stuckMs;
}

/** True when a new message in this chat must wait in its queue (chat is busy). */
export function shouldQueueForSession(streams, sessionId, now = Date.now(), stuckMs = STREAM_STUCK_MS) {
  if (!sessionId) return false;
  const s = streamFor(streams, sessionId);
  return Boolean(s && !isStreamStuck(s, now, stuckMs));
}

/** Per-chat live session copies (latest messages while a turn runs in the background). */
export function createLiveSessions() {
  const map = new Map();
  return {
    get: (id) => map.get(id),
    has: (id) => map.has(id),
    // Accepts set(session) or set(sessionId, session) so both Map-style and
    // object-style callers store the copy under the right chat.
    set(sessionOrId, maybeSession) {
      if (typeof sessionOrId === "string") {
        if (maybeSession && typeof maybeSession === "object") map.set(sessionOrId, maybeSession);
        return maybeSession;
      }
      if (sessionOrId && sessionOrId.id) map.set(sessionOrId.id, sessionOrId);
      return sessionOrId;
    },
    delete: (id) => map.delete(id),
    patch(sessionId, fn, fallback = null) {
      const prev = map.get(sessionId) || fallback;
      if (!prev) return null;
      const next = { ...prev, msgs: fn(prev.msgs ?? []) };
      map.set(sessionId, next);
      return next;
    },
  };
}

/**
 * Pick the next queued message for the chat on screen. A queued message only leaves
 * the queue when its own chat is open and that chat is idle.
 */
export function pickQueuedForSession(queue, curId, streams) {
  const list = Array.isArray(queue) ? queue : [];
  if (!list.length) return { next: null, rest: list };
  const head = list[0];
  if (!head || !head.sessionId || curId !== head.sessionId) return { next: null, rest: list };
  if (streamFor(streams, head.sessionId)) return { next: null, rest: list };
  return { next: head, rest: list.slice(1) };
}

/** Approval cards belong to the chat that asked. Items without a sessionId stay visible. */
export function filterApprovalsForSession(approvals, sessionId) {
  const entries = Object.entries(approvals || {});
  if (!sessionId) return Object.fromEntries(entries);
  return Object.fromEntries(entries.filter(([, a]) => !a || !a.sessionId || a.sessionId === sessionId));
}
