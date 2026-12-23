/**
 * J.A.R.V.I.S. – RAG Retrieval Service  (server/services/ragService.js)
 *
 * Lightweight keyword-based retrieval across older conversations stored in
 * the existing Firestore structure:
 *   conversations/{conversationId}/messages/{messageId}
 *
 * No new Firestore database, collection, or composite index is required.
 */

import { db } from '../config/firebase.js';
import { isValidConversationId } from './conversationService.js';

const CONVERSATIONS_COLLECTION = 'conversations';
const MESSAGES_SUBCOLLECTION = 'messages';

const DEFAULT_RAG_LIMIT = 3;
const MAX_RAG_LIMIT = 20;
const DEFAULT_MAX_CONVERSATIONS = 10;
const DEFAULT_MESSAGES_PER_CONVERSATION = 20;
const MAX_CONTENT_SNIPPET_CHARS = 350;
const RAG_CACHE_TTL_MS = 15000;

let ragCandidateCache = {
  key: '',
  expiresAt: 0,
  data: null,
};

/**
 * Invalidate the short-lived RAG candidate cache (called on conversation writes).
 */
export function invalidateRagCache() {
  ragCandidateCache = { key: '', expiresAt: 0, data: null };
}

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'being', 'but', 'by',
  'can', 'could', 'did', 'do', 'does', 'doing', 'done', 'for', 'from', 'had',
  'has', 'have', 'having', 'he', 'hello', 'her', 'here', 'hers', 'hey', 'hi', 'him', 'his', 'how',
  'i', 'if', 'in', 'into', 'is', 'it', 'its', 'jarvis', 'just', 'me', 'more',
  'my', 'no', 'not', 'now', 'of', 'ok', 'okay', 'on', 'or', 'our', 'out', 'please', 'she',
  'should', 'so', 'some', 'tell', 'than', 'that', 'the', 'their', 'them',
  'then', 'there', 'these', 'they', 'this', 'those', 'to', 'too', 'us', 'very',
  'was', 'we', 'were', 'what', 'when', 'where', 'which', 'who', 'whom', 'why',
  'will', 'with', 'would', 'you', 'your',
]);

/**
 * Clamp a positive integer within [1, max].
 * @param {number | string | undefined} value
 * @param {number} fallback
 * @param {number} max
 * @returns {number}
 */
function clampLimit(value, fallback, max) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return Math.min(Math.max(fallback, 1), max);
  }
  return Math.min(parsed, max);
}

/**
 * Extract meaningful lowercase keywords (English & Unicode scripts such as Tamil).
 * @param {string} text
 * @returns {string[]}
 */
export function extractKeywords(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const tokens = text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) || [];
  const unique = [];
  const seen = new Set();

  for (const token of tokens) {
    if (token.length < 2 || STOPWORDS.has(token)) continue;
    if (!seen.has(token)) {
      seen.add(token);
      unique.push(token);
    }
  }
  return unique;
}

/**
 * Compute a keyword-based relevance score for a stored message.
 * Returns 0 if no query keywords match (so irrelevant messages are excluded).
 *
 * @param {string} content
 * @param {string[]} keywords
 * @param {string} normalizedQuery
 * @returns {number}
 */
export function scoreMessageRelevance(content, keywords, normalizedQuery = '') {
  if (typeof content !== 'string' || !content.trim() || keywords.length === 0) {
    return 0;
  }

  const lowerContent = content.toLowerCase();
  const contentTokens = lowerContent.match(/[\p{L}\p{M}\p{N}]+/gu) || [];
  if (contentTokens.length === 0) return 0;

  const tokenSet = new Set(contentTokens);
  let score = 0;
  let matchedCount = 0;

  for (const kw of keywords) {
    if (tokenSet.has(kw)) {
      score += 2;
      matchedCount += 1;
    } else if (kw.length >= 4 && lowerContent.includes(kw)) {
      score += 1;
      matchedCount += 1;
    }
  }

  if (matchedCount === 0) {
    return 0;
  }

  // Coverage bonus rewards messages matching a higher proportion of query keywords
  score += (matchedCount / keywords.length) * 2;

  // Phrase bonus if full normalized query appears verbatim
  if (normalizedQuery && normalizedQuery.length >= 4 && lowerContent.includes(normalizedQuery)) {
    score += 2;
  }

  return Number(score.toFixed(4));
}

/**
 * Default Firestore reader for older conversations and their messages.
 * Excludes the active conversationId.
 *
 * @param {{
 *   excludeConversationId?: string | null,
 *   maxConversations?: number,
 *   maxMessagesPerConversation?: number
 * }} options
 * @returns {Promise<Array<{ conversationId: string, messageId: string, role: string, content: string, timestampMs: number }>>}
 */
function normalizeUserScope(userScope) {
  return typeof userScope === 'string' && userScope.trim() ? userScope.trim() : 'owner';
}

function resolveConversationScope(convId, convData) {
  if (typeof convData?.userScope === 'string' && convData.userScope.trim()) {
    return convData.userScope.trim();
  }
  if (typeof convId === 'string' && convId.startsWith('discord-user-')) {
    return `discord:${convId.slice('discord-user-'.length)}`;
  }
  return 'owner';
}

async function fetchOlderConversationMessagesFromFirestore({
  excludeConversationId,
  excludeMessageIds,
  userScope = 'owner',
  maxConversations,
  maxMessagesPerConversation,
}) {
  const activeId = isValidConversationId(excludeConversationId)
    ? excludeConversationId.trim()
    : null;
  const cleanScope = normalizeUserScope(userScope);
  const excludedMsgSet = excludeMessageIds
    ? new Set(Array.from(excludeMessageIds))
    : null;

  const cacheKey = `${cleanScope}::${maxConversations}::${maxMessagesPerConversation}`;
  const now = Date.now();
  let allEntries;

  if (ragCandidateCache.data && ragCandidateCache.key === cacheKey && now < ragCandidateCache.expiresAt) {
    allEntries = ragCandidateCache.data;
  } else {
    const convSnap = cleanScope === 'owner'
      ? await db
          .collection(CONVERSATIONS_COLLECTION)
          .orderBy('updatedAt', 'desc')
          .limit(maxConversations)
          .get()
      : await db
          .collection(CONVERSATIONS_COLLECTION)
          .where('userScope', '==', cleanScope)
          .limit(maxConversations)
          .get();

    if (convSnap.empty) return [];

    const scopedDocs = convSnap.docs.filter(
      (convDoc) => resolveConversationScope(convDoc.id, convDoc.data()) === cleanScope
    );
    if (scopedDocs.length === 0) return [];

    const perConvSnapshots = await Promise.all(
      scopedDocs.map(async (convDoc) => {
        const msgSnap = await convDoc.ref
          .collection(MESSAGES_SUBCOLLECTION)
          .orderBy('timestamp', 'desc')
          .limit(maxMessagesPerConversation)
          .get();

        return msgSnap.docs.map((msgDoc) => {
          const data = msgDoc.data() || {};
          const timestampMs = data.timestamp?.toMillis
            ? data.timestamp.toMillis()
            : 0;
          return {
            conversationId: convDoc.id,
            userScope: cleanScope,
            messageId: msgDoc.id,
            role: data.role,
            content: data.content,
            timestampMs,
          };
        });
      })
    );

    allEntries = perConvSnapshots.flat();
    ragCandidateCache = {
      key: cacheKey,
      expiresAt: now + RAG_CACHE_TTL_MS,
      data: allEntries,
    };
  }

  return allEntries.filter((entry) => {
    if (entry.userScope && entry.userScope !== cleanScope) return false;
    if (excludedMsgSet) {
      return !excludedMsgSet.has(entry.messageId);
    }
    return activeId ? entry.conversationId !== activeId : true;
  });
}

/**
 * Retrieve relevant messages from older Firestore conversations for a user query.
 *
 * @param {string} query
 * @param {{
 *   excludeConversationId?: string | null,
 *   limit?: number,
 *   maxConversations?: number,
 *   maxMessagesPerConversation?: number,
 *   fetchCandidateMessages?: typeof fetchOlderConversationMessagesFromFirestore,
 *   logger?: Console
 * }} [options]
 * @returns {Promise<Array<{ conversationId: string, messageId: string, role: string, content: string, score: number }>>}
 */
export async function retrieveRelevantHistory(
  query,
  {
    excludeConversationId = null,
    excludeMessageIds = null,
    userScope = 'owner',
    limit,
    maxConversations = DEFAULT_MAX_CONVERSATIONS,
    maxMessagesPerConversation = DEFAULT_MESSAGES_PER_CONVERSATION,
    fetchCandidateMessages = fetchOlderConversationMessagesFromFirestore,
    logger = console,
  } = {}
) {
  if (typeof query !== 'string' || !query.trim()) {
    return [];
  }

  const keywords = extractKeywords(query);
  if (keywords.length === 0) {
    return [];
  }

  const envLimit = Number.parseInt(process.env.RAG_TOP_K, 10);
  const defaultLimit = Number.isFinite(envLimit) && envLimit > 0 ? envLimit : DEFAULT_RAG_LIMIT;
  const safeLimit = clampLimit(limit, defaultLimit, MAX_RAG_LIMIT);
  const safeMaxConvs = clampLimit(maxConversations, DEFAULT_MAX_CONVERSATIONS, 50);
  const safeMaxMsgs = clampLimit(maxMessagesPerConversation, DEFAULT_MESSAGES_PER_CONVERSATION, 100);
  const cleanScope = normalizeUserScope(userScope);
  const excludedMsgSet = excludeMessageIds
    ? new Set(Array.from(excludeMessageIds))
    : null;

  let candidates;
  try {
    candidates = await fetchCandidateMessages({
      excludeConversationId,
      excludeMessageIds: excludedMsgSet,
      userScope: cleanScope,
      maxConversations: safeMaxConvs,
      maxMessagesPerConversation: safeMaxMsgs,
    });
  } catch (err) {
    logger.warn?.(
      `[JARVIS RAG] Failed to retrieve older conversation messages: ${err?.message || 'Unknown error'}`
    );
    return [];
  }

  if (!Array.isArray(candidates) || candidates.length === 0) {
    return [];
  }

  const normalizedQuery = query.trim().toLowerCase();
  const activeId = isValidConversationId(excludeConversationId)
    ? excludeConversationId.trim()
    : null;

  const scored = [];
  for (const item of candidates) {
    if (!item || (item.role !== 'user' && item.role !== 'assistant')) continue;
    const itemScope = resolveConversationScope(item.conversationId, item);
    if (itemScope !== cleanScope) continue;
    if (excludedMsgSet && excludedMsgSet.has(item.messageId)) continue;
    if (!excludedMsgSet && activeId && item.conversationId === activeId) continue;
    if (typeof item.content !== 'string' || !item.content.trim()) continue;

    const score = scoreMessageRelevance(item.content, keywords, normalizedQuery);
    if (score <= 0) continue;

    scored.push({
      conversationId: item.conversationId,
      messageId: item.messageId,
      role: item.role,
      content: item.content.trim().slice(0, MAX_CONTENT_SNIPPET_CHARS),
      score,
      timestampMs: Number(item.timestampMs) || 0,
    });
  }

  // Rank by relevance score descending, then recency descending
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return b.timestampMs - a.timestampMs;
  });

  // Deduplicate identical messages by normalized (role + content) and messageId
  const seenIds = new Set();
  const seenContent = new Set();
  const results = [];

  for (const entry of scored) {
    const idKey = `${entry.conversationId}::${entry.messageId}`;
    const contentKey = `${entry.role}::${entry.content.toLowerCase()}`;
    if (seenIds.has(idKey) || seenContent.has(contentKey)) {
      continue;
    }
    seenIds.add(idKey);
    seenContent.add(contentKey);
    results.push({
      conversationId: entry.conversationId,
      messageId: entry.messageId,
      role: entry.role,
      content: entry.content,
      score: entry.score,
    });
    if (results.length >= safeLimit) {
      break;
    }
  }

  return results;
}
