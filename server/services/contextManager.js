/**
 * J.A.R.V.I.S. – Hybrid Context Manager  (server/services/contextManager.js)
 *
 * Orchestrates three existing memory systems sequentially:
 *   Step 1: Recent Context (active Firestore conversation)
 *   Step 2: RAG Retrieval (older Firestore conversations, only if needed)
 *   Step 3: Long-Term Memory (`long_term_memory`, only if needed)
 *
 * Combines, deduplicates, labels sources, and enforces a character/token budget
 * before passing a single optimized history array to Gemini.
 */

import {
  getConversationMessages,
  isValidConversationId,
} from './conversationService.js';
import { extractKeywords, retrieveRelevantHistory } from './ragService.js';
import { retrieveRelevantMemories } from './memoryRetrievalService.js';

const DEFAULT_RECENT_CONTEXT_LIMIT = 12;
const MAX_RECENT_CONTEXT_LIMIT = 50;
const MAX_CONTENT_CHARS = 1500;
const DEFAULT_MAX_CONTEXT_CHARS = 8000; // ~2,000 tokens

const TRIVIAL_GREETING_RE =
  /^(hi|hello|hey|hii|good\s+(morning|afternoon|evening|night)|thanks|thank\s+you|ok|okay|bye)[!.\s]*$/i;
const IDENTITY_QUESTION_RE =
  /^(what is my name|what's my name|who am i|what is your name|what's your name|who are you|who created you|who built you|what is your role|what's your role|how were you built|how are you built)[?.\s!]*$/i;
const PERSONAL_MEMORY_RE =
  /\b(my|mine|i'm|i am|about me|for me|prefer|preference|favorite|favourite|goal|career|learning|project|codename|remember my)\b/i;
const PAST_DISCUSSION_RE =
  /\b(earlier|before|previous|last time|ago|yesterday|discussed|talked|mentioned|told you|history|past|remember)\b/i;
const FOLLOW_UP_ANAPHORA_RE =
  /^(and|also|so|why|how|what about|how about|tell me more|follow up|explain|continue|elaborate)\b|\b(it|that|this|they|them|those|these)\b/i;

/**
 * Clamp the requested recent-message limit into a safe range.
 * @param {number | string | undefined} limit
 * @returns {number}
 */
export function resolveRecentLimit(limit) {
  const envDefault = Number.parseInt(process.env.RECENT_CONTEXT_LIMIT, 10);
  const fallback = Number.isFinite(envDefault) && envDefault > 0
    ? envDefault
    : DEFAULT_RECENT_CONTEXT_LIMIT;

  if (limit === undefined || limit === null || limit === '') {
    return Math.min(Math.max(fallback, 1), MAX_RECENT_CONTEXT_LIMIT);
  }
  const parsed = Number.parseInt(limit, 10);
  if (!Number.isFinite(parsed)) {
    return Math.min(Math.max(fallback, 1), MAX_RECENT_CONTEXT_LIMIT);
  }
  return Math.min(Math.max(parsed, 1), MAX_RECENT_CONTEXT_LIMIT);
}

/**
 * Drop a trailing user message if it duplicates the current incoming user prompt.
 */
function deduplicateTrailingUserMessage(messages, currentUserMessage) {
  if (!Array.isArray(messages) || messages.length === 0) return [];
  const normalizedCurrent = typeof currentUserMessage === 'string'
    ? currentUserMessage.trim()
    : '';
  if (!normalizedCurrent) return messages;

  const last = messages[messages.length - 1];
  if (
    last &&
    last.role === 'user' &&
    typeof last.content === 'string' &&
    last.content.trim() === normalizedCurrent
  ) {
    return messages.slice(0, -1);
  }
  return messages;
}

/**
 * Classify query intent to decide which sequential retrieval steps are needed.
 * @param {string} query
 */
export function classifyQueryIntent(query) {
  const trimmed = typeof query === 'string' ? query.trim() : '';
  const isTrivialGreeting = !trimmed || TRIVIAL_GREETING_RE.test(trimmed);
  const isIdentityQuestion = IDENTITY_QUESTION_RE.test(trimmed);
  const isPersonalOrMemory = !isIdentityQuestion && PERSONAL_MEMORY_RE.test(trimmed);
  const isPastDiscussion = !isIdentityQuestion && PAST_DISCUSSION_RE.test(trimmed);
  const isFollowUp = !isIdentityQuestion && FOLLOW_UP_ANAPHORA_RE.test(trimmed);
  const isGeneralKnowledge =
    !isTrivialGreeting &&
    !isIdentityQuestion &&
    !isPersonalOrMemory &&
    !isPastDiscussion &&
    !isFollowUp;

  return {
    isTrivialGreeting,
    isIdentityQuestion,
    isPersonalOrMemory,
    isPastDiscussion,
    isFollowUp,
    isGeneralKnowledge,
    isComplex: isPersonalOrMemory && isPastDiscussion,
  };
}

/**
 * Determine whether Step 1 (Recent Context) already provides enough context
 * so Step 2 (RAG) and Step 3 (Long-Term Memory) can be skipped.
 */
export function isRecentContextSufficient(query, recentTurns, intent) {
  if (intent.isTrivialGreeting || intent.isGeneralKnowledge || intent.isIdentityQuestion) {
    return true;
  }

  if (!Array.isArray(recentTurns) || recentTurns.length === 0) {
    return false;
  }

  const recentText = recentTurns
    .map((t) => t?.parts?.[0]?.text || '')
    .join(' ')
    .toLowerCase();

  const keywords = extractKeywords(query);
  const matchedKeywords = keywords.filter((kw) => recentText.includes(kw));

  // Pure follow-up ("tell me more", "why?", "explain that") with active recent turns
  if (intent.isFollowUp && !intent.isPastDiscussion && !intent.isPersonalOrMemory) {
    return true;
  }

  // Personal or past-discussion question: only sufficient if recent turns cover >= half of keywords
  if (keywords.length > 0 && matchedKeywords.length >= Math.ceil(keywords.length / 2)) {
    return !intent.isComplex;
  }

  return false;
}

/**
 * Retrieve recent messages from the active conversation's Firestore subcollection
 * in chronological order, formatted for Gemini (`role: 'user' | 'model'`).
 */
export async function getRecentContext(
  conversationId,
  {
    limit,
    currentUserMessage = '',
    fetchMessages = getConversationMessages,
    onLoadedMessageIds,
    logger = console,
  } = {}
) {
  if (!isValidConversationId(conversationId)) {
    return [];
  }

  const safeLimit = resolveRecentLimit(limit);

  let storedMessages;
  try {
    storedMessages = await fetchMessages(conversationId.trim(), { limit: safeLimit });
  } catch (err) {
    logger.warn?.(
      `[JARVIS Context] Failed to load recent context for "${conversationId}": ${err?.message || 'Unknown error'}`
    );
    return [];
  }

  if (!Array.isArray(storedMessages) || storedMessages.length === 0) {
    return [];
  }

  const validMessages = storedMessages
    .filter(
      (m) =>
        m &&
        (m.role === 'user' || m.role === 'assistant') &&
        typeof m.content === 'string' &&
        m.content.trim().length > 0
    )
    .slice(-safeLimit);

  const deduped = deduplicateTrailingUserMessage(validMessages, currentUserMessage);

  if (typeof onLoadedMessageIds === 'function') {
    onLoadedMessageIds(deduped.map((m) => m.id).filter(Boolean));
  }

  return deduped.map((m) => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: m.content.slice(0, MAX_CONTENT_CHARS) }],
  }));
}

export function formatMemoryContextTurns(memories) {
  if (!Array.isArray(memories) || memories.length === 0) {
    return [];
  }

  const lines = memories.map(
    (m) => `- [Long-Term Memory | ${m.category} | ${m.importance}]: ${m.content}`
  );

  return [
    {
      role: 'user',
      parts: [
        {
          text:
            '[Long-Term User Memory — verified durable facts about the user; if conflicting or ambiguous, state uncertainty and do not invent facts]\n' +
            lines.join('\n'),
        },
      ],
    },
    {
      role: 'model',
      parts: [
        {
          text: 'Understood. I will use these saved user facts only when relevant and note any ambiguity.',
        },
      ],
    },
  ];
}

export function formatRagContextTurns(ragResults) {
  if (!Array.isArray(ragResults) || ragResults.length === 0) {
    return [];
  }

  const lines = ragResults.map(
    (r) => `- [Past Conversation ${r.conversationId} | ${r.role}]: ${r.content}`
  );

  return [
    {
      role: 'user',
      parts: [
        {
          text:
            '[Retrieved Historical Context from Past Conversations — reference only if relevant; if conflicting or ambiguous, do not invent an answer]\n' +
            lines.join('\n'),
        },
      ],
    },
    {
      role: 'model',
      parts: [
        {
          text: 'Understood. I will distinguish past conversation context from the current conversation and avoid guessing if facts conflict.',
        },
      ],
    },
  ];
}

/**
 * Deduplicate retrieved RAG and Memory items against Recent Context and each other.
 */
function deduplicateRetrievedSources({ memories, ragResults, recentTurns }) {
  const seenTexts = new Set(
    recentTurns.map((t) => (t?.parts?.[0]?.text || '').trim().toLowerCase()).filter(Boolean)
  );

  const dedupedMemories = [];
  for (const m of memories) {
    const key = (m?.content || '').trim().toLowerCase();
    if (!key || seenTexts.has(key)) continue;
    seenTexts.add(key);
    dedupedMemories.push(m);
  }

  const dedupedRag = [];
  for (const r of ragResults) {
    const key = (r?.content || '').trim().toLowerCase();
    if (!key || seenTexts.has(key)) continue;
    seenTexts.add(key);
    dedupedRag.push(r);
  }

  return { memories: dedupedMemories, ragResults: dedupedRag };
}

/**
 * Enforce a character/token budget while preserving the highest-priority
 * leading context pairs and the most recent conversation turns.
 */
function trimTurnsToBudget(leadingTurns, recentTurns, maxChars = DEFAULT_MAX_CONTEXT_CHARS) {
  const charLen = (turn) => (turn?.parts?.[0]?.text || '').length;
  let total = leadingTurns.reduce((sum, t) => sum + charLen(t), 0);

  const keptRecent = [];
  for (let i = recentTurns.length - 1; i >= 0; i -= 1) {
    const turn = recentTurns[i];
    const len = charLen(turn);
    if (total + len > maxChars && keptRecent.length > 0) {
      break;
    }
    keptRecent.unshift(turn);
    total += len;
  }

  return {
    history: [...leadingTurns, ...keptRecent],
    estimatedChars: total,
  };
}

/**
 * Sequentially orchestrate Recent Context -> RAG -> Long-Term Memory and return
 * both the optimized Gemini history and execution metadata.
 */
export async function orchestrateContext({
  conversationId,
  currentMessage,
  clientHistory = [],
  userScope = 'owner',
  recentLimit,
  ragLimit,
  memoryLimit,
  maxContextChars = DEFAULT_MAX_CONTEXT_CHARS,
  fetchMessages = getConversationMessages,
  retrieveRag = retrieveRelevantHistory,
  retrieveMemories = retrieveRelevantMemories,
  logger = console,
} = {}) {
  const orchestrateStartMs = Date.now();
  const stepsExecuted = [];
  const intent = classifyQueryIntent(currentMessage);
  let recentMessageIds = [];
  let recentMs = 0;
  let ragMs = 0;
  let memoryMs = 0;

  // ── Step 1: Recent Context (Active Conversation) ──────────────────────────
  let recentTurns = [];
  if (!intent.isTrivialGreeting && !intent.isGeneralKnowledge) {
    const recentStartMs = Date.now();
    stepsExecuted.push('recent_context');
    recentTurns = await getRecentContext(conversationId, {
      limit: recentLimit,
      currentUserMessage: currentMessage,
      fetchMessages,
      onLoadedMessageIds: (ids) => {
        recentMessageIds = ids;
      },
      logger,
    });

    if (recentTurns.length === 0 && Array.isArray(clientHistory) && clientHistory.length > 0) {
      const safeLimit = resolveRecentLimit(recentLimit);
      const normalizedClient = clientHistory
        .filter((h) => h && typeof h.role === 'string' && typeof h.text === 'string' && h.text.trim())
        .slice(-safeLimit)
        .map((h) => ({
          role: h.role === 'jarvis' || h.role === 'assistant' || h.role === 'model' ? 'assistant' : 'user',
          content: h.text.slice(0, MAX_CONTENT_CHARS),
        }));

      recentTurns = deduplicateTrailingUserMessage(normalizedClient, currentMessage).map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }],
      }));
    }
    recentMs = Date.now() - recentStartMs;
  }

  const recentSufficient = isRecentContextSufficient(currentMessage, recentTurns, intent);

  // ── Step 2 & 3: RAG Retrieval + Long-Term Memory ─────────────────────────
  let ragResults = [];
  let memoryResults = [];
  const shouldRunRetrieval = !recentSufficient && !intent.isTrivialGreeting && !intent.isGeneralKnowledge;
  const unconditionalMemory = shouldRunRetrieval && (intent.isPersonalOrMemory || intent.isComplex);

  if (unconditionalMemory) {
    // Both RAG and Long-Term Memory are required: run them in parallel
    stepsExecuted.push('rag', 'long_term_memory');
    const ragPromise = (async () => {
      const t0 = Date.now();
      const res = await retrieveRag(currentMessage, {
        excludeConversationId: conversationId,
        ...(recentMessageIds.length > 0 ? { excludeMessageIds: recentMessageIds } : {}),
        userScope,
        limit: ragLimit,
        logger,
      }).catch((err) => {
        logger.warn?.(`[JARVIS Context] RAG retrieval error: ${err?.message || 'Unknown error'}`);
        return [];
      });
      ragMs = Date.now() - t0;
      return res;
    })();

    const memPromise = (async () => {
      const t0 = Date.now();
      const res = await retrieveMemories(currentMessage, {
        limit: memoryLimit,
        userScope,
        logger,
      }).catch((err) => {
        logger.warn?.(`[JARVIS Context] Long-term memory retrieval error: ${err?.message || 'Unknown error'}`);
        return [];
      });
      memoryMs = Date.now() - t0;
      return res;
    })();

    [ragResults, memoryResults] = await Promise.all([ragPromise, memPromise]);
  } else if (shouldRunRetrieval) {
    stepsExecuted.push('rag');
    const ragStartMs = Date.now();
    ragResults = await retrieveRag(currentMessage, {
      excludeConversationId: conversationId,
      ...(recentMessageIds.length > 0 ? { excludeMessageIds: recentMessageIds } : {}),
      userScope,
      limit: ragLimit,
      logger,
    }).catch((err) => {
      logger.warn?.(`[JARVIS Context] RAG retrieval error: ${err?.message || 'Unknown error'}`);
      return [];
    });
    ragMs = Date.now() - ragStartMs;

    const strongRagMatch = ragResults.some((r) => (r.score || 0) >= 3);
    if (!strongRagMatch) {
      stepsExecuted.push('long_term_memory');
      const memStartMs = Date.now();
      memoryResults = await retrieveMemories(currentMessage, {
        limit: memoryLimit,
        userScope,
        logger,
      }).catch((err) => {
        logger.warn?.(`[JARVIS Context] Long-term memory retrieval error: ${err?.message || 'Unknown error'}`);
        return [];
      });
      memoryMs = Date.now() - memStartMs;
    }
  }

  // ── Context Builder: Deduplicate + Label Sources + Enforce Token Budget ───
  const { memories: cleanMemories, ragResults: cleanRag } = deduplicateRetrievedSources({
    memories: memoryResults,
    ragResults,
    recentTurns,
  });

  const leadingTurns = [
    ...formatMemoryContextTurns(cleanMemories),
    ...formatRagContextTurns(cleanRag),
  ];

  const { history, estimatedChars } = trimTurnsToBudget(leadingTurns, recentTurns, maxContextChars);

  return {
    history,
    metadata: {
      intent,
      stepsExecuted,
      recentCount: recentTurns.length,
      ragCount: cleanRag.length,
      memoryCount: cleanMemories.length,
      estimatedChars,
      timings: {
        recentMs,
        ragMs,
        memoryMs,
        totalMs: Date.now() - orchestrateStartMs,
      },
    },
  };
}

/**
 * Build the Gemini conversation history array using the sequential Context Manager.
 */
export async function buildHybridContext(params = {}) {
  const { history } = await orchestrateContext(params);
  return history;
}
