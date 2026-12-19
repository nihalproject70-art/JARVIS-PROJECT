/**
 * J.A.R.V.I.S. – Backend Security & Validation Helpers  (server/services/security.js)
 *
 * Pure helpers for:
 *  - Environment-aware CORS origin allowlisting (no wildcard in production)
 *  - Strict /api/chat payload validation
 *  - Promise timeout enforcement for upstream Gemini calls
 */

const DEV_LOCALHOST_ORIGINS = [
  'http://localhost:5173',
  'http://localhost:4173',
  'http://localhost:3000',
  'http://127.0.0.1:5173',
  'http://127.0.0.1:4173',
  'http://127.0.0.1:3000',
];

const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

/**
 * Resolve allowed CORS origins from environment variables and NODE_ENV.
 * Never returns `*`.
 *
 * @param {{ env?: Record<string, string | undefined> }} [options]
 * @returns {string[]}
 */
export function getAllowedCorsOrigins({ env = process.env } = {}) {
  const configuredRaw = env.ALLOWED_ORIGINS || env.CORS_ORIGIN || '';
  const configured = configuredRaw
    .split(',')
    .map((o) => o.trim())
    .filter((o) => o && o !== '*');

  if (env.NODE_ENV === 'production') {
    return [...new Set(configured)];
  }

  return [...new Set([...DEV_LOCALHOST_ORIGINS, ...configured])];
}

/**
 * Create a CORS origin validator function for the `cors` middleware.
 * Allows requests with no Origin header (e.g. same-origin / curl / server healthchecks)
 * and strictly checks Origin against the allowlist.
 */
export function createCorsOriginValidator({ env = process.env } = {}) {
  const allowed = new Set(getAllowedCorsOrigins({ env }));
  return (origin, callback) => {
    if (!origin) {
      callback(null, true);
      return;
    }
    if (allowed.has(origin)) {
      callback(null, true);
      return;
    }
    const err = new Error('Origin not allowed by CORS.');
    err.status = 403;
    callback(err);
  };
}

/**
 * Validate and sanitize a `/api/chat` request body.
 * Returns `{ ok: true, value: { message, history, conversationId } }`
 * or `{ ok: false, status: 400, error: string }`.
 */
export function validateChatRequestBody(body, { maxMessageLength = 2000, maxHistoryItems = 50 } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, status: 400, error: 'Request body must be a JSON object.' };
  }

  const { message, history = [], conversationId } = body;

  if (typeof message !== 'string') {
    return { ok: false, status: 400, error: 'message is required and must be a string.' };
  }

  const cleanedMessage = message.replace(CONTROL_CHARS_RE, '').trim();
  if (cleanedMessage.length === 0) {
    return { ok: false, status: 400, error: 'message cannot be empty.' };
  }
  if (cleanedMessage.length > maxMessageLength) {
    return { ok: false, status: 400, error: `message exceeds ${maxMessageLength} character limit.` };
  }

  if (!Array.isArray(history)) {
    return { ok: false, status: 400, error: 'history must be an array.' };
  }
  if (history.length > maxHistoryItems) {
    return { ok: false, status: 400, error: `history exceeds maximum of ${maxHistoryItems} items.` };
  }

  for (const entry of history) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, status: 400, error: 'Each history entry must be an object.' };
    }
    if (typeof entry.role !== 'string' || typeof entry.text !== 'string') {
      return { ok: false, status: 400, error: 'Each history entry must have string role and text.' };
    }
  }

  if (conversationId !== undefined && conversationId !== null) {
    if (
      typeof conversationId !== 'string' ||
      conversationId.trim().length === 0 ||
      conversationId.trim().length > 128 ||
      conversationId.includes('/')
    ) {
      return { ok: false, status: 400, error: 'conversationId must be a valid non-empty string.' };
    }
  }

  return {
    ok: true,
    value: {
      message: cleanedMessage,
      history,
      conversationId: typeof conversationId === 'string' ? conversationId.trim() : undefined,
    },
  };
}

/**
 * Wrap an async operation with a hard timeout so hung upstream calls fail safely.
 */
export function withTimeout(promise, timeoutMs = 25000, label = 'Upstream request') {
  const ms = Number(timeoutMs);
  if (!Number.isFinite(ms) || ms <= 0) return promise;

  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`${label} timed out after ${ms}ms.`);
      err.status = 504;
      err.code = 'ETIMEDOUT';
      reject(err);
    }, ms);
  });

  return Promise.race([promise, timeoutPromise]).finally(() => {
    clearTimeout(timer);
  });
}
