/**
 * J.A.R.V.I.S. – Gemini Long-Term Fact Extractor  (server/services/memoryExtractor.js)
 *
 * Uses the existing Gemini client to extract durable user facts from user messages,
 * strictly validates the JSON output, and delegates storage/dedup to longTermMemoryService.
 */

import {
  ALLOWED_CATEGORIES,
  ALLOWED_IMPORTANCE,
  listMemories,
  upsertExtractedMemory,
} from './longTermMemoryService.js';

const MIN_CONFIDENCE = 0.7;
const MAX_FACTS_PER_MESSAGE = 5;

const TRIVIAL_GREETING_RE =
  /^(hi|hello|hey|hii|good\s+(morning|afternoon|evening|night)|thanks|thank\s+you|ok|okay|bye|yes|no)[!.\s]*$/i;

const SENSITIVE_PATTERNS = [
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /\bsk-[0-9A-Za-z]{16,}\b/,
  /\b(password|passcode|pin|cvv|ssn|aadhaar|pan\s*card|credit\s*card|bank\s*account)\b/i,
  /\b\d{4}[\s-]?\d{4}[\s-]?\d{4}(?:[\s-]?\d{4})?\b/,
];

const IDENTITY_CONFUSION_RE =
  /\buser\b.*\b(called|name\s+is)\s+j?jarvis\b/i;

const EXTRACTION_SYSTEM_PROMPT =
  'You are a strict Long-Term Memory fact extractor for JARVIS. ' +
  'Analyze ONLY the user message and extract durable, long-term facts about the user. ' +
  'Extract ONLY: learning interests & skills, career goals & long-term plans, stable preferences, ongoing projects & important decisions. ' +
  'DO NOT extract: greetings, casual chat, temporary/one-time questions, uncertain guesses, or sensitive personal info (passwords, API keys, phone numbers, addresses, financial/ID numbers). ' +
  'Return ONLY valid JSON matching this exact schema: ' +
  '{"facts":[{"category":"learning_interest|career_goal|preference|project|decision","content":"concise third-person fact","importance":"high|medium|low","confidence":0.0,"isUpdate":false}]}. ' +
  'If no durable fact is present, return {"facts":[]}.';

/**
 * Fast local filter so greetings and one-word messages do not waste Gemini calls.
 * @param {string} message
 * @returns {boolean}
 */
export function isCandidateForExtraction(message) {
  if (typeof message !== 'string') return false;
  const trimmed = message.trim();
  if (trimmed.length < 10) return false;
  if (TRIVIAL_GREETING_RE.test(trimmed)) return false;
  return true;
}

/**
 * Check if extracted content appears to contain sensitive credentials or PII.
 * @param {string} content
 * @returns {boolean}
 */
export function containsSensitiveInfo(content) {
  if (typeof content !== 'string') return true;
  return SENSITIVE_PATTERNS.some((re) => re.test(content));
}

/**
 * Safely parse and validate Gemini's raw JSON extraction output.
 * Never trusts or passes through unvalidated fields.
 *
 * @param {string} rawText
 * @returns {Array<{ category: string, content: string, importance: string, confidence: number, isUpdate: boolean }>}
 */
export function validateExtractedFacts(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) return [];

  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return [];
  }

  if (!parsed || !Array.isArray(parsed.facts)) {
    return [];
  }

  const valid = [];
  for (const item of parsed.facts.slice(0, MAX_FACTS_PER_MESSAGE)) {
    if (!item || typeof item !== 'object') continue;
    if (!ALLOWED_CATEGORIES.has(item.category)) continue;
    if (!ALLOWED_IMPORTANCE.has(item.importance)) continue;
    if (typeof item.content !== 'string') continue;

    const content = item.content.trim().replace(/\s+/g, ' ');
    if (content.length < 8 || content.length > 300) continue;
    if (containsSensitiveInfo(content)) continue;
    if (IDENTITY_CONFUSION_RE.test(content)) continue;

    const confidence = Number(item.confidence);
    if (!Number.isFinite(confidence) || confidence < MIN_CONFIDENCE || confidence > 1) {
      continue;
    }

    valid.push({
      category: item.category,
      content,
      importance: item.importance,
      confidence,
      isUpdate: Boolean(item.isUpdate),
    });
  }

  return valid;
}

/**
 * Extract and persist long-term facts from a user message.
 *
 * @param {{
 *   message: string,
 *   conversationId?: string | null,
 *   extractJson: (prompt: string, systemInstruction: string) => Promise<string>,
 *   upsertFn?: typeof upsertExtractedMemory,
 *   logger?: Console
 * }} params
 * @returns {Promise<{ extractedCount: number, results: Array<object> }>}
 */
export async function extractAndStoreMemories({
  message,
  conversationId = null,
  userScope = 'owner',
  extractJson,
  upsertFn = upsertExtractedMemory,
  logger = console,
}) {
  if (!isCandidateForExtraction(message) || typeof extractJson !== 'function') {
    return { extractedCount: 0, results: [] };
  }

  let rawResponse;
  try {
    rawResponse = await extractJson(
      `User message: "${message.trim()}"`,
      EXTRACTION_SYSTEM_PROMPT
    );
  } catch (err) {
    logger.warn?.(`[JARVIS Memory] Extraction call skipped: ${err?.message || 'Unknown error'}`);
    return { extractedCount: 0, results: [] };
  }

  const facts = validateExtractedFacts(rawResponse);
  if (facts.length === 0) {
    return { extractedCount: 0, results: [] };
  }

  let existingMemories = null;
  if (upsertFn === upsertExtractedMemory && facts.length > 1) {
    try {
      existingMemories = await listMemories({ limit: 100, userScope });
    } catch {
      existingMemories = null;
    }
  }

  const results = [];
  for (const fact of facts) {
    try {
      const res = await upsertFn(fact, {
        sourceConversationId: conversationId,
        userScope,
        ...(existingMemories ? { existingMemories } : {}),
      });
      if (existingMemories && res.action === 'created' && res.memory) {
        existingMemories.unshift(res.memory);
      }
      results.push(res);
    } catch (err) {
      logger.warn?.(`[JARVIS Memory] Failed to store fact: ${err?.message || 'Unknown error'}`);
    }
  }

  return { extractedCount: facts.length, results };
}
