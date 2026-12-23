/**
 * J.A.R.V.I.S. – Firestore Conversation Service (server/services/conversationService.js)
 *
 * Persists chat conversations and messages in Cloud Firestore using the
 * shared `db` instance from `server/config/firebase.js`.
 *
 * Data model:
 *   conversations/{conversationId}
 *     - title: string
 *     - createdAt: Timestamp
 *     - updatedAt: Timestamp
 *   conversations/{conversationId}/messages/{messageId}
 *     - role: 'user' | 'assistant'
 *     - content: string
 *     - timestamp: Timestamp
 *     - modelId?: string (present on assistant messages when available)
 */

import { Timestamp } from 'firebase-admin/firestore';
import { db } from '../config/firebase.js';
import { invalidateRagCache } from './ragService.js';

const CONVERSATIONS_COLLECTION = 'conversations';
const MESSAGES_SUBCOLLECTION = 'messages';
const MAX_TITLE_LENGTH = 60;
const DEFAULT_HISTORY_LIMIT = 50;
const MAX_HISTORY_LIMIT = 100;

/**
 * Generate a new Firestore-compatible conversation ID without a network call.
 * @returns {string}
 */
export function generateConversationId() {
  return db.collection(CONVERSATIONS_COLLECTION).doc().id;
}

/**
 * Create a new empty conversation document in Firestore.
 * @returns {Promise<{ conversationId: string }>}
 */
export async function createConversation() {
  const convRef = db.collection(CONVERSATIONS_COLLECTION).doc();
  const now = Timestamp.now();
  await convRef.set({
    title: 'New Conversation',
    createdAt: now,
    updatedAt: now,
  });
  return { conversationId: convRef.id };
}

/**
 * Derive a concise conversation title from the first user message.
 * @param {string} message
 * @returns {string}
 */
export function buildConversationTitle(message) {
  if (typeof message !== 'string') return 'New Conversation';
  const normalized = message.trim().replace(/\s+/g, ' ');
  if (!normalized) return 'New Conversation';
  if (normalized.length <= MAX_TITLE_LENGTH) return normalized;
  return `${normalized.slice(0, MAX_TITLE_LENGTH - 1)}…`;
}

/**
 * Validate a conversation ID string.
 * @param {unknown} conversationId
 * @returns {boolean}
 */
export function isValidConversationId(conversationId) {
  return (
    typeof conversationId === 'string' &&
    conversationId.trim().length > 0 &&
    conversationId.trim().length <= 128 &&
    !conversationId.includes('/')
  );
}

/**
 * Save a user message and the assistant's reply for a conversation in a single
 * atomic WriteBatch, creating the conversation document if it does not exist.
 *
 * Avoids extra Firestore reads by attempting `update({ updatedAt })` for existing
 * conversation IDs and falling back to `set(...)` only if the document is missing.
 *
 * @param {object} params
 * @param {string} [params.conversationId]
 * @param {string} params.userMessage
 * @param {string} params.assistantReply
 * @param {string} [params.modelId]
 * @param {Timestamp} [params.userTimestamp]
 * @param {Timestamp} [params.assistantTimestamp]
 * @returns {Promise<{ conversationId: string, userMessageId: string, assistantMessageId: string }>}
 */
export async function saveConversationTurn({
  conversationId,
  userMessage,
  assistantReply,
  modelId,
  origin = 'web',
  userScope = 'owner',
  userTimestamp,
  assistantTimestamp,
}) {
  const hasExistingId = isValidConversationId(conversationId);
  const convId = hasExistingId ? conversationId.trim() : generateConversationId();
  const cleanOrigin = typeof origin === 'string' && origin.trim() ? origin.trim() : 'web';
  const cleanScope = typeof userScope === 'string' && userScope.trim() ? userScope.trim() : 'owner';

  const userTs = userTimestamp instanceof Timestamp ? userTimestamp : Timestamp.now();
  let assistantTs = assistantTimestamp instanceof Timestamp ? assistantTimestamp : Timestamp.now();

  // Guarantee assistant message sorts strictly after the user message
  if (assistantTs.toMillis() <= userTs.toMillis()) {
    assistantTs = Timestamp.fromMillis(userTs.toMillis() + 1);
  }

  const convRef = db.collection(CONVERSATIONS_COLLECTION).doc(convId);
  const messagesRef = convRef.collection(MESSAGES_SUBCOLLECTION);
  const userMsgRef = messagesRef.doc();
  const assistantMsgRef = messagesRef.doc();

  const userPayload = {
    role: 'user',
    content: userMessage,
    timestamp: userTs,
    origin: cleanOrigin,
  };

  const assistantPayload = {
    role: 'assistant',
    content: assistantReply,
    timestamp: assistantTs,
    origin: cleanOrigin,
    ...(modelId ? { modelId } : {}),
  };

  const commitTurn = async (createDoc) => {
    const batch = db.batch();
    if (createDoc) {
      batch.set(convRef, {
        title: buildConversationTitle(userMessage),
        userScope: cleanScope,
        createdAt: userTs,
        updatedAt: assistantTs,
      });
    } else {
      batch.update(convRef, { updatedAt: assistantTs });
    }
    batch.set(userMsgRef, userPayload);
    batch.set(assistantMsgRef, assistantPayload);
    await batch.commit();
  };

  if (!hasExistingId) {
    await commitTurn(true);
  } else {
    try {
      await commitTurn(false);
    } catch (err) {
      const isNotFound =
        err?.code === 5 ||
        (typeof err?.message === 'string' && err.message.includes('NOT_FOUND'));
      if (!isNotFound) {
        throw err;
      }
      await commitTurn(true);
    }
  }

  invalidateRagCache();

  return {
    conversationId: convId,
    userMessageId: userMsgRef.id,
    assistantMessageId: assistantMsgRef.id,
  };
}

/**
 * Fetch the most recent messages for a conversation in chronological order.
 * Uses a bounded descending query (`orderBy('timestamp', 'desc').limit(n)`)
 * so only recent messages are read from Firestore.
 *
 * @param {string} conversationId
 * @param {{ limit?: number }} [options]
 * @returns {Promise<Array<{ id: string, role: string, content: string, timestamp: string | null, modelId?: string }>>}
 */
export async function getConversationMessages(conversationId, { limit = DEFAULT_HISTORY_LIMIT } = {}) {
  if (!isValidConversationId(conversationId)) {
    throw new Error('Invalid conversationId.');
  }

  const parsedLimit = Number.parseInt(limit, 10);
  const safeLimit = Number.isFinite(parsedLimit)
    ? Math.min(Math.max(parsedLimit, 1), MAX_HISTORY_LIMIT)
    : DEFAULT_HISTORY_LIMIT;

  const snapshot = await db
    .collection(CONVERSATIONS_COLLECTION)
    .doc(conversationId.trim())
    .collection(MESSAGES_SUBCOLLECTION)
    .orderBy('timestamp', 'desc')
    .limit(safeLimit)
    .get();

  return snapshot.docs.reverse().map((doc) => {
    const data = doc.data();
    return {
      id: doc.id,
      role: data.role,
      content: data.content,
      origin: data.origin || 'web',
      timestamp: data.timestamp?.toDate ? data.timestamp.toDate().toISOString() : null,
      ...(data.modelId ? { modelId: data.modelId } : {}),
    };
  });
}

/**
 * Fetch the most recently updated conversation and its recent messages.
 * Used as a fallback when the browser has no saved conversationId in localStorage.
 *
 * @param {{ limit?: number }} [options]
 * @returns {Promise<{ conversationId: string | null, messages: Array<{ id: string, role: string, content: string, timestamp: string | null, modelId?: string }> }>}
 */
export async function getLatestConversationMessages({ limit = DEFAULT_HISTORY_LIMIT } = {}) {
  const latestSnap = await db
    .collection(CONVERSATIONS_COLLECTION)
    .orderBy('updatedAt', 'desc')
    .limit(1)
    .get();

  if (latestSnap.empty) {
    return { conversationId: null, messages: [] };
  }

  const latestDoc = latestSnap.docs[0];
  const messages = await getConversationMessages(latestDoc.id, { limit });
  return {
    conversationId: latestDoc.id,
    messages,
  };
}
