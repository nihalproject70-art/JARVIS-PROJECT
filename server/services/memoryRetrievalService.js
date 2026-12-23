/**
 * J.A.R.V.I.S. – Long-Term Memory Retrieval Service  (server/services/memoryRetrievalService.js)
 *
 * Retrieves only relevant stored facts from `long_term_memory` for the user's
 * current query. Kept separate from RAG and Recent Context implementations.
 */

import { listMemories } from './longTermMemoryService.js';
import { extractKeywords, scoreMessageRelevance } from './ragService.js';

const DEFAULT_MEMORY_LIMIT = 5;
const MAX_MEMORY_LIMIT = 10;
const IMPORTANCE_BOOST = {
  high: 1.0,
  medium: 0.4,
  low: 0,
};

/**
 * Retrieve relevant long-term memories for a user query.
 * Returns `[]` if no keywords match or on Firestore errors.
 *
 * @param {string} query
 * @param {{
 *   limit?: number,
 *   fetchMemories?: typeof listMemories,
 *   logger?: Console
 * }} [options]
 * @returns {Promise<Array<{ id: string, category: string, content: string, importance: string, score: number }>>}
 */
export async function retrieveRelevantMemories(
  query,
  {
    limit = DEFAULT_MEMORY_LIMIT,
    userScope = 'owner',
    fetchMemories = listMemories,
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

  const parsedLimit = Number.parseInt(limit, 10);
  const safeLimit = Number.isFinite(parsedLimit)
    ? Math.min(Math.max(parsedLimit, 1), MAX_MEMORY_LIMIT)
    : DEFAULT_MEMORY_LIMIT;

  let memories;
  try {
    memories = await fetchMemories({ limit: 100, userScope });
  } catch (err) {
    logger.warn?.(
      `[JARVIS Memory] Failed to retrieve memories: ${err?.message || 'Unknown error'}`
    );
    return [];
  }

  if (!Array.isArray(memories) || memories.length === 0) {
    return [];
  }

  const normalizedQuery = query.trim().toLowerCase();
  const scored = [];

  for (const mem of memories) {
    if (!mem || typeof mem.content !== 'string' || !mem.content.trim()) continue;
    const relevance = scoreMessageRelevance(mem.content, keywords, normalizedQuery);
    if (relevance <= 0) continue;

    const boost = IMPORTANCE_BOOST[mem.importance] ?? 0;
    scored.push({
      id: mem.id,
      category: mem.category || 'other',
      content: mem.content.trim(),
      importance: mem.importance || 'medium',
      score: Number((relevance + boost).toFixed(4)),
    });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, safeLimit);
}
