/**
 * J.A.R.V.I.S. – Chat Service (src/services/chatService.js)
 *
 * Communicates with the backend POST /api/chat endpoint.
 * Intentionally sends NO Firebase ID token or Authorization header.
 */

const MAX_HISTORY_SENT = 12;

/**
 * Send a user message and recent conversation history to /api/chat.
 * @param {string} message
 * @param {Array<{ role: string, text: string }>} history
 * @param {{ conversationId?: string | null, signal?: AbortSignal, onNotification?: (message: string) => void }} [options]
 * @returns {Promise<{ reply: string, modelId: string | null, conversationId: string | null }>}
 */
export async function sendChatMessage(
  message,
  history = [],
  { conversationId, signal, onNotification } = {}
) {
  const trimmed = typeof message === 'string' ? message.trim() : '';
  if (!trimmed) {
    throw new Error('Message cannot be empty.');
  }

  const historyToSend = Array.isArray(history)
    ? history
        .slice(-MAX_HISTORY_SENT)
        .map(m => ({ role: m.role, text: m.text }))
    : [];

  const payload = {
    message: trimmed,
    history: historyToSend,
    ...(conversationId ? { conversationId } : {}),
  };

  const response = await fetch('/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal,
  });

  let data = {};
  try {
    data = await response.json();
  } catch {
    // Non-JSON response
  }

  if (!response.ok) {
    if ((response.status === 502 || response.status === 504) && !data.error) {
      throw new Error('Cannot reach J.A.R.V.I.S. backend server. Make sure "npm run server" is running on port 3001.');
    }
    throw new Error(data.error || `Server error (${response.status})`);
  }

  if (!data.reply || typeof data.reply !== 'string') {
    throw new Error('Received an empty response from J.A.R.V.I.S.');
  }

  if (data.notification && typeof onNotification === 'function') {
    onNotification(data.notification);
  }

  return {
    reply: data.reply,
    modelId: typeof data.model === 'string' ? data.model : null,
    conversationId: typeof data.conversationId === 'string'
      ? data.conversationId
      : (conversationId ?? null),
  };
}

/**
 * Load recent messages for an existing conversation from the backend.
 * @param {string} conversationId
 * @param {{ limit?: number, signal?: AbortSignal }} [options]
 * @returns {Promise<{ conversationId: string, messages: Array<{ id: string, role: string, content: string, timestamp: string | null, modelId?: string }> }>}
 */
export async function fetchConversationMessages(conversationId, { limit = 50, signal } = {}) {
  if (!conversationId || typeof conversationId !== 'string') {
    return { conversationId: '', messages: [] };
  }

  const params = new URLSearchParams({ limit: String(limit) });
  const response = await fetch(
    `/api/conversations/${encodeURIComponent(conversationId)}/messages?${params.toString()}`,
    { method: 'GET', signal }
  );

  let data = {};
  try {
    data = await response.json();
  } catch {
    // Non-JSON response
  }

  if (!response.ok) {
    throw new Error(data.error || `Failed to load conversation (${response.status})`);
  }

  return {
    conversationId: data.conversationId || conversationId,
    messages: Array.isArray(data.messages) ? data.messages : [],
  };
}

/**
 * Load the most recent active conversation and its recent messages from the backend.
 * Used as a fallback when no conversationId is stored in localStorage.
 * @param {{ limit?: number, signal?: AbortSignal }} [options]
 * @returns {Promise<{ conversationId: string | null, messages: Array<{ id: string, role: string, content: string, timestamp: string | null, modelId?: string }> }>}
 */
export async function fetchLatestConversationMessages({ limit = 50, signal } = {}) {
  const params = new URLSearchParams({ limit: String(limit) });
  const response = await fetch(`/api/conversations/latest?${params.toString()}`, {
    method: 'GET',
    signal,
  });

  let data = {};
  try {
    data = await response.json();
  } catch {
    // Non-JSON response
  }

  if (!response.ok) {
    throw new Error(data.error || `Failed to load latest conversation (${response.status})`);
  }

  return {
    conversationId: typeof data.conversationId === 'string' ? data.conversationId : null,
    messages: Array.isArray(data.messages) ? data.messages : [],
  };
}

/**
 * Create a new Firestore conversation document for a fresh browser session.
 * @returns {Promise<{ conversationId: string }>}
 */
export async function createNewConversation() {
  const response = await fetch('/api/conversations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
  });

  let data = {};
  try {
    data = await response.json();
  } catch {
    // Non-JSON response
  }

  if (!response.ok || typeof data.conversationId !== 'string' || !data.conversationId) {
    throw new Error(data.error || `Failed to create conversation (${response.status})`);
  }

  return { conversationId: data.conversationId };
}

/**
 * Fetch stored long-term memories from the backend.
 * @param {{ limit?: number, signal?: AbortSignal }} [options]
 * @returns {Promise<Array<{ id: string, category: string, content: string, importance: string, sourceConversationId: string | null }>>}
 */
export async function fetchMemories({ limit = 50, signal } = {}) {
  const params = new URLSearchParams({ limit: String(limit) });
  const response = await fetch(`/api/memories?${params.toString()}`, {
    method: 'GET',
    signal,
  });
  let data = {};
  try {
    data = await response.json();
  } catch {
    // Non-JSON
  }
  if (!response.ok) {
    throw new Error(data.error || `Failed to load memories (${response.status})`);
  }
  return Array.isArray(data.memories) ? data.memories : [];
}

/**
 * Update a stored long-term memory.
 * @param {string} memoryId
 * @param {{ content?: string, category?: string, importance?: string }} updates
 */
export async function updateMemoryItem(memoryId, updates) {
  const response = await fetch(`/api/memories/${encodeURIComponent(memoryId)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(updates),
  });
  let data = {};
  try {
    data = await response.json();
  } catch {
    // Non-JSON
  }
  if (!response.ok) {
    throw new Error(data.error || `Failed to update memory (${response.status})`);
  }
  return data.memory;
}

/**
 * Delete a stored long-term memory.
 * @param {string} memoryId
 */
export async function deleteMemoryItem(memoryId) {
  const response = await fetch(`/api/memories/${encodeURIComponent(memoryId)}`, {
    method: 'DELETE',
  });
  let data = {};
  try {
    data = await response.json();
  } catch {
    // Non-JSON
  }
  if (!response.ok) {
    throw new Error(data.error || `Failed to delete memory (${response.status})`);
  }
  return data;
}
