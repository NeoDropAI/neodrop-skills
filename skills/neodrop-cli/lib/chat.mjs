// Chat capability: send one message to Neodrop's conversational agent, drain
// the SSE stream with resumable disconnect reconnection, settle via active-turn
// polling, and cancel live turns.
//
// Flow (supports both OAuth 2.1 access tokens with transparent refresh and PAT):
//   1. Create / reuse a session: session.create (global assistant) or
//      session.getOrCreateCategorySession (--channel assistant).
//   2. Send: POST /api/chat -> returns an SSE stream with `x-resumable-stream-id`.
//   3. Drain & reconnect: consume the SSE stream while tracking received bytes;
//      if the connection drops mid-stream and a resumable stream id is available,
//      reconnect via GET /api/chat/stream/:streamId?offset=<bytes> (204 means the
//      turn already settled).
//   4. Settle: poll session.getActiveChatTurn until null, then fetch the
//      authoritative reply from session.getMessages.
//   5. Cancel: POST /api/assistant/cancel/:turnId stops an active turn.

import { randomUUID } from 'node:crypto';
import { ApiError, authedFetch, trpcMutation, trpcQuery } from './api.mjs';
import { UsageError } from './errors.mjs';
import { note } from './output.mjs';

const DEFAULT_MAX_SSE_RECONNECTS = 3;
const DEFAULT_RECONNECT_BASE_DELAY_MS = 500;

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function parseErrorResponse(res) {
  let payload = null;
  try {
    payload = await res.json();
  } catch {
    // Non-JSON error body; fall back to HTTP status.
  }
  const msg =
    (payload && (payload.error || payload.message)) || `HTTP ${res.status}`;
  const code = (payload && payload.code) || '';
  throw new ApiError(msg, code, res.status);
}

// POST /api/chat to send a message. On success returns the Response (the SSE
// stream has started); on HTTP >= 400 it parses the JSON error and throws.
async function postChatMessage({ auth, sessionId, text, locale, signal }) {
  const url = `${auth.apiOrigin.replace(/\/+$/, '')}/api/chat`;
  const body = {
    sessionId,
    locale,
    message: {
      id: randomUUID(),
      role: 'user',
      parts: [{ type: 'text', text }],
    },
  };
  const res = await authedFetch(auth, url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
    signal,
  });
  if (res.status >= 400) {
    await parseErrorResponse(res);
  }
  return res;
}

function chunkByteLength(chunk) {
  if (typeof chunk === 'string') return Buffer.byteLength(chunk, 'utf8');
  if (chunk instanceof Uint8Array) return chunk.byteLength;
  if (chunk instanceof ArrayBuffer) return chunk.byteLength;
  return 0;
}

async function readStreamToEof(response, onBytes) {
  if (!response?.body) return;
  for await (const chunk of response.body) {
    onBytes(chunkByteLength(chunk));
  }
}

/**
 * Drain the initial SSE response to EOF. On an unexpected stream disconnect,
 * attempt bounded resumable reconnection via `GET /api/chat/stream/:streamId?offset=N`
 * before falling back to turn polling.
 */
export async function drainResumableStream({
  auth,
  response,
  deadline,
  signal,
  maxReconnects = DEFAULT_MAX_SSE_RECONNECTS,
  reconnectBaseDelayMs = DEFAULT_RECONNECT_BASE_DELAY_MS,
  sleep = defaultSleep,
  now = Date.now,
}) {
  const streamId = response?.headers?.get?.('x-resumable-stream-id') || '';
  let receivedBytes = 0;
  let reconnectAttempts = 0;
  let currentResponse = response;

  for (;;) {
    try {
      await readStreamToEof(currentResponse, (n) => {
        receivedBytes += n;
      });
      return { completed: true, reconnectAttempts, receivedBytes };
    } catch {
      if (
        !streamId ||
        reconnectAttempts >= maxReconnects ||
        now() >= deadline
      ) {
        note(
          '⚠ SSE connection dropped, falling back to polling for the reply…',
        );
        return { completed: false, reconnectAttempts, receivedBytes };
      }

      reconnectAttempts += 1;
      const delayMs = Math.min(
        reconnectBaseDelayMs * 2 ** (reconnectAttempts - 1),
        Math.max(0, deadline - now()),
      );
      note(
        `⚠ SSE connection dropped (${receivedBytes} bytes received), reconnecting stream (${reconnectAttempts}/${maxReconnects})…`,
      );
      if (delayMs > 0) {
        await sleep(delayMs);
      }
      if (now() >= deadline) {
        return { completed: false, reconnectAttempts, receivedBytes };
      }

      const resumeUrl = `${auth.apiOrigin.replace(/\/+$/, '')}/api/chat/stream/${encodeURIComponent(streamId)}?offset=${receivedBytes}`;
      let resumed;
      try {
        resumed = await authedFetch(auth, resumeUrl, {
          method: 'GET',
          headers: { accept: 'text/event-stream' },
          signal,
        });
      } catch {
        continue;
      }

      // 204 means the turn already finished or the resumable buffer expired — let polling settle it.
      if (resumed.status === 204) {
        return { completed: true, reconnectAttempts, receivedBytes };
      }
      if (resumed.status >= 400) {
        note(
          `⚠ SSE reconnect returned HTTP ${resumed.status}, falling back to polling for the reply…`,
        );
        return { completed: false, reconnectAttempts, receivedBytes };
      }
      currentResponse = resumed;
    }
  }
}

// Poll until the session has no live chat turn (the reply has finished /
// failed / been cancelled).
async function pollUntilTurnSettled({
  auth,
  sessionId,
  deadline,
  intervalMs,
  sleep = defaultSleep,
  now = Date.now,
}) {
  for (;;) {
    const turn = await trpcQuery(auth, 'session.getActiveChatTurn', {
      sessionId,
    });
    if (!turn) return;
    if (now() > deadline) {
      throw new Error(
        `Timed out waiting for the reply (turn=${turn.id} still ${turn.status}). You can check the result later with chat history --session ${sessionId}.`,
      );
    }
    await sleep(intervalMs);
  }
}

function extractText(parts) {
  if (!Array.isArray(parts)) return '';
  return parts
    .filter((p) => p && p.type === 'text' && typeof p.text === 'string')
    .map((p) => p.text)
    .join('');
}

// Noise the raw message payload carries but a CLI consumer never needs.
const NOISE_KEYS = new Set([
  'providerMetadata',
  'callProviderMetadata',
  'resultProviderMetadata',
  'signature',
  'startedAt',
  'finishedAt',
  'durationMs',
  'stepNumber',
  'toolCallId',
]);

function stripNoise(value) {
  if (Array.isArray(value)) return value.map(stripNoise);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (NOISE_KEYS.has(k)) continue;
      out[k] = stripNoise(v);
    }
    return out;
  }
  return value;
}

export function slimMessage(m) {
  const cleaned = stripNoise(m);
  if (Array.isArray(cleaned.parts)) {
    cleaned.parts = cleaned.parts.filter((p) => p && p.type !== 'reasoning');
  }
  return cleaned;
}

/**
 * Send one message and wait for the complete reply.
 */
export async function sendAndAwaitReply({
  apiOrigin,
  token,
  creds,
  fetchImpl,
  sessionId,
  text,
  locale,
  timeoutMs,
  pollIntervalMs,
  maxReconnects = DEFAULT_MAX_SSE_RECONNECTS,
  reconnectBaseDelayMs = DEFAULT_RECONNECT_BASE_DELAY_MS,
  sleep = defaultSleep,
  now = Date.now,
}) {
  const auth = { apiOrigin, token, creds, fetchImpl };
  const deadline = now() + timeoutMs;
  const abort = AbortSignal.timeout(timeoutMs);

  const before = await trpcQuery(auth, 'session.getMessages', {
    sessionId,
  });
  const beforeIds = new Set(before.map((m) => m.id));

  note(`→ Sending to session ${sessionId} …`);
  const response = await postChatMessage({
    auth,
    sessionId,
    text,
    locale,
    signal: abort,
  });

  note('… generating reply');
  await drainResumableStream({
    auth,
    response,
    deadline,
    signal: abort,
    maxReconnects,
    reconnectBaseDelayMs,
    sleep,
    now,
  });
  await pollUntilTurnSettled({
    auth,
    sessionId,
    deadline,
    intervalMs: pollIntervalMs,
    sleep,
    now,
  });

  const messages = await trpcQuery(auth, 'session.getMessages', {
    sessionId,
  });
  const fresh = messages.filter((m) => !beforeIds.has(m.id));
  const lastUserIdx = fresh.map((m) => m.role).lastIndexOf('user');
  const turn = lastUserIdx >= 0 ? fresh.slice(lastUserIdx + 1) : fresh;
  const lastAssistant = [...turn].reverse().find((m) => m.role === 'assistant');

  return {
    sessionId,
    reply: lastAssistant ? { text: extractText(lastAssistant.parts) } : null,
    newMessages: turn.map(slimMessage),
  };
}

/** Create a new session (global assistant), or get the channel's assistant session per --channel. */
export async function resolveChatSession({
  apiOrigin,
  token,
  creds,
  fetchImpl,
  channelId,
  category = 'discovery',
}) {
  const auth = { apiOrigin, token, creds, fetchImpl };
  if (channelId) {
    const session = await trpcMutation(
      auth,
      'session.getOrCreateCategorySession',
      { category: 'content', channelId },
    );
    return session.id;
  }
  const session = await trpcMutation(auth, 'session.create', { category });
  return session.id;
}

/**
 * Cancel an active chat turn via `POST /api/assistant/cancel/:turnId`.
 */
export async function cancelChatTurn({
  apiOrigin,
  token,
  creds,
  fetchImpl,
  turnId,
  showCancelledNotice = true,
}) {
  if (!turnId || typeof turnId !== 'string' || !turnId.trim()) {
    throw new UsageError('turnId is required.');
  }
  const auth = { apiOrigin, token, creds, fetchImpl };
  const url = `${apiOrigin.replace(/\/+$/, '')}/api/assistant/cancel/${encodeURIComponent(turnId.trim())}`;
  const res = await authedFetch(auth, url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({ showCancelledNotice: Boolean(showCancelledNotice) }),
    signal: AbortSignal.timeout(30_000),
  });
  if (res.status >= 400) {
    await parseErrorResponse(res);
  }
  const text = await res.text();
  if (!text) return { ok: true, turnId: turnId.trim() };
  try {
    return JSON.parse(text);
  } catch {
    throw new ApiError(
      `Non-JSON response (HTTP ${res.status}): ${text.slice(0, 200)}`,
      '',
      res.status,
    );
  }
}
