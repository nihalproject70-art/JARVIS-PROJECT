/**
 * J.A.R.V.I.S. – Long-Term Memory Service  (server/services/longTermMemoryService.js)
 *
 * Manages durable user facts in Firestore collection `long_term_memory`.
 *
 * Document schema:
 *   long_term_memory/{memoryId}
 *     - category: 'learning_interest' | 'career_goal' | 'preference' | 'project' | 'decision' | 'other'
 *     - content: string
 *     - importance: 'high' | 'medium' | 'low'
 *     - sourceConversationId: string | null
 *     - createdAt: Firestore serverTimestamp
 *     - updatedAt: Firestore serverTimestamp
 */

import { FieldValue } from 'firebase-admin/firestore';
import { db } from '../config/firebase.js';
import { extractKeywords } from './ragService.js';

export const MEMORY_COLLECTION = 'long_term_memory';
export const ALLOWED_CATEGORIES = new Set([
  'learning_interest',
  'career_goal',
  'preference',
  'project',
  'decision',
  'other',
]);
export const ALLOWED_IMPORTANCE = new Set(['high', 'medium', 'low']);

const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 100;
const MAX_CONTENT_LENGTH = 300;
const MEMORY_CACHE_TTL_MS = 30000;

let memoryListCache = new Map();

export function invalidateMemoryCache() {
  memoryListCache.clear();
}

function normalizeUserScope(userScope) {
  return typeof userScope === 'string' && userScope.trim() ? userScope.trim() : 'owner';
}

/**
 * Normalize and validate memory fields before persistence.
 */
export function normalizeMemoryInput({
  category = 'other',
  content,
  importance = 'medium',
  sourceConversationId = null,
  userScope = 'owner',
} = {}) {
  if (typeof content !== 'string' || !content.trim()) {
    const err = new Error('Memory content is required.');
    err.status = 400;
    throw err;
  }
  const cleanContent = content.trim().replace(/\s+/g, ' ').slice(0, MAX_CONTENT_LENGTH);
  const cleanCategory = ALLOWED_CATEGORIES.has(category) ? category : 'other';
  const cleanImportance = ALLOWED_IMPORTANCE.has(importance) ? importance : 'medium';
  const cleanSource =
    typeof sourceConversationId === 'string' && sourceConversationId.trim()
      ? sourceConversationId.trim()
      : null;
  const cleanScope = normalizeUserScope(userScope);

  return {
    category: cleanCategory,
    content: cleanContent,
    importance: cleanImportance,
    sourceConversationId: cleanSource,
    userScope: cleanScope,
  };
}

function mapMemoryDoc(doc) {
  const data = doc.data() || {};
  return {
    id: doc.id,
    category: data.category || 'other',
    content: data.content || '',
    importance: data.importance || 'medium',
    sourceConversationId: data.sourceConversationId || null,
    userScope: normalizeUserScope(data.userScope),
    createdAt: data.createdAt?.toDate ? data.createdAt.toDate().toISOString() : null,
    updatedAt: data.updatedAt?.toDate ? data.updatedAt.toDate().toISOString() : null,
  };
}

/**
 * Create a new long-term memory document in Firestore.
 */
export async function createMemory(input) {
  const normalized = normalizeMemoryInput(input);
  const now = FieldValue.serverTimestamp();
  const docRef = db.collection(MEMORY_COLLECTION).doc();

  await docRef.set({
    ...normalized,
    createdAt: now,
    updatedAt: now,
  });

  invalidateMemoryCache();

  return {
    id: docRef.id,
    ...normalized,
  };
}

/**
 * List stored long-term memories ordered by most recently updated.
 */
export async function listMemories({
  limit = DEFAULT_LIST_LIMIT,
  bypassCache = false,
  userScope = 'owner',
} = {}) {
  const parsed = Number.parseInt(limit, 10);
  const safeLimit = Number.isFinite(parsed)
    ? Math.min(Math.max(parsed, 1), MAX_LIST_LIMIT)
    : DEFAULT_LIST_LIMIT;
  const cleanScope = normalizeUserScope(userScope);

  const now = Date.now();
  const cached = memoryListCache.get(cleanScope);
  if (
    !bypassCache &&
    cached &&
    cached.limit >= safeLimit &&
    now < cached.expiresAt
  ) {
    return cached.data.slice(0, safeLimit);
  }

  let mapped;
  if (cleanScope === 'owner') {
    const snap = await db
      .collection(MEMORY_COLLECTION)
      .orderBy('updatedAt', 'desc')
      .limit(safeLimit)
      .get();
    mapped = snap.docs
      .map(mapMemoryDoc)
      .filter((mem) => mem.userScope === 'owner');
  } else {
    const snap = await db
      .collection(MEMORY_COLLECTION)
      .where('userScope', '==', cleanScope)
      .limit(safeLimit)
      .get();
    mapped = snap.docs
      .map(mapMemoryDoc)
      .sort((a, b) => {
        const msA = a.updatedAt ? Date.parse(a.updatedAt) : 0;
        const msB = b.updatedAt ? Date.parse(b.updatedAt) : 0;
        return msB - msA;
      });
  }

  memoryListCache.set(cleanScope, {
    limit: safeLimit,
    expiresAt: now + MEMORY_CACHE_TTL_MS,
    data: mapped,
  });
  return mapped;
}

/**
 * Update an existing long-term memory document (preserving createdAt).
 */
export async function updateMemory(memoryId, updates = {}) {
  if (typeof memoryId !== 'string' || !memoryId.trim() || memoryId.includes('/')) {
    const err = new Error('Invalid memoryId.');
    err.status = 400;
    throw err;
  }

  const docRef = db.collection(MEMORY_COLLECTION).doc(memoryId.trim());
  const existing = await docRef.get();
  if (!existing.exists) {
    const err = new Error('Memory not found.');
    err.status = 404;
    throw err;
  }

  const patch = {
    updatedAt: FieldValue.serverTimestamp(),
  };

  if (updates.content !== undefined) {
    if (typeof updates.content !== 'string' || !updates.content.trim()) {
      const err = new Error('Memory content cannot be empty.');
      err.status = 400;
      throw err;
    }
    patch.content = updates.content.trim().replace(/\s+/g, ' ').slice(0, MAX_CONTENT_LENGTH);
  }
  if (updates.category !== undefined) {
    if (!ALLOWED_CATEGORIES.has(updates.category)) {
      const err = new Error('Invalid memory category.');
      err.status = 400;
      throw err;
    }
    patch.category = updates.category;
  }
  if (updates.importance !== undefined) {
    if (!ALLOWED_IMPORTANCE.has(updates.importance)) {
      const err = new Error('Invalid memory importance.');
      err.status = 400;
      throw err;
    }
    patch.importance = updates.importance;
  }
  if (typeof updates.sourceConversationId === 'string' && updates.sourceConversationId.trim()) {
    patch.sourceConversationId = updates.sourceConversationId.trim();
  }

  await docRef.update(patch);
  invalidateMemoryCache();
  const updatedSnap = await docRef.get();
  return mapMemoryDoc(updatedSnap);
}

/**
 * Delete a stored long-term memory document.
 */
export async function deleteMemory(memoryId) {
  if (typeof memoryId !== 'string' || !memoryId.trim() || memoryId.includes('/')) {
    const err = new Error('Invalid memoryId.');
    err.status = 400;
    throw err;
  }
  const docRef = db.collection(MEMORY_COLLECTION).doc(memoryId.trim());
  const existing = await docRef.get();
  if (!existing.exists) {
    const err = new Error('Memory not found.');
    err.status = 404;
    throw err;
  }
  await docRef.delete();
  invalidateMemoryCache();
  return { deleted: true, id: memoryId.trim() };
}

/**
 * Compute Jaccard keyword similarity between two strings.
 */
export function computeKeywordOverlap(textA, textB) {
  const kwA = extractKeywords(textA);
  const kwB = extractKeywords(textB);
  if (kwA.length === 0 || kwB.length === 0) return 0;

  const setA = new Set(kwA);
  const setB = new Set(kwB);
  let intersection = 0;
  for (const w of setA) {
    if (setB.has(w)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  return union > 0 ? intersection / union : 0;
}

/**
 * Upsert an extracted fact against existing memories:
 *  - Skips exact/near duplicates
 *  - Updates matching-category facts only when confidence >= 0.8 (or explicit isUpdate with >= 0.75)
 *  - Never overwrites conflicting facts on uncertain extraction
 *  - Creates a new document when no matching memory exists
 */
export async function upsertExtractedMemory(
  fact,
  {
    sourceConversationId = null,
    userScope = 'owner',
    existingMemories = null,
    createFn = createMemory,
    updateFn = updateMemory,
    listFn = listMemories,
  } = {}
) {
  const cleanScope = normalizeUserScope(userScope);
  const normalized = normalizeMemoryInput({
    category: fact.category,
    content: fact.content,
    importance: fact.importance,
    sourceConversationId,
    userScope: cleanScope,
  });

  const existing = Array.isArray(existingMemories)
    ? existingMemories
    : await listFn({ limit: MAX_LIST_LIMIT, userScope: cleanScope });

  const lowerNew = normalized.content.toLowerCase();

  for (const mem of existing) {
    const lowerOld = (mem.content || '').trim().toLowerCase();
    if (!lowerOld) continue;

    // 1. Exact duplicate -> skip
    if (lowerOld === lowerNew) {
      return { action: 'skipped_duplicate', id: mem.id };
    }

    // 2. Semantic/keyword overlap within same category
    if (mem.category === normalized.category) {
      const overlap = computeKeywordOverlap(lowerOld, lowerNew);
      if (overlap >= 0.55) {
        const confidence = Number(fact.confidence ?? 0);
        const canUpdate =
          (fact.isUpdate && confidence >= 0.75) || confidence >= 0.85;

        if (!canUpdate) {
          return { action: 'skipped_uncertain_conflict', id: mem.id };
        }

        const updated = await updateFn(mem.id, {
          content: normalized.content,
          importance: normalized.importance,
          ...(mem.sourceConversationId ? {} : { sourceConversationId: normalized.sourceConversationId }),
        });
        return { action: 'updated', id: mem.id, memory: updated };
      }
    }
  }

  const created = await createFn(normalized);
  return { action: 'created', id: created.id, memory: created };
}

/**
 * Idempotently ensure canonical core identity facts exist in `long_term_memory`
 * without creating duplicates.
 *
 * @param {Array<{ category: string, content: string, importance: string, confidence?: number, isUpdate?: boolean }>} coreFacts
 */
export async function ensureCoreIdentityMemories(coreFacts = []) {
  if (!Array.isArray(coreFacts) || coreFacts.length === 0) return [];
  const existing = await listMemories({ limit: MAX_LIST_LIMIT });
  const results = [];
  for (const fact of coreFacts) {
    const res = await upsertExtractedMemory(fact, {
      sourceConversationId: null,
      existingMemories: existing,
    });
    results.push(res);
    if (res.action === 'created' && res.memory) {
      existing.unshift(res.memory);
    }
  }
  return results;
}
