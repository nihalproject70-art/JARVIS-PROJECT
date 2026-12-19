/**
 * J.A.R.V.I.S. – Structured Gemini Response Normalizer  (server/services/geminiResponse.js)
 *
 * Normalizes responses from both installed Gemini SDKs:
 *   - @google/genai (primary)
 *   - @google/generative-ai (fallback)
 *
 * Preserves text, functionCalls, original candidate content (with role & parts),
 * and finishReason without discarding non-text parts.
 */

/**
 * Extract normalized candidate content, preserving `role: 'model'` and `parts`.
 *
 * @param {object|null} firstCandidate
 * @returns {{ role: string, parts: Array<object> }|null}
 */
function extractCandidateContent(firstCandidate) {
  const content = firstCandidate?.content;
  if (!content || !Array.isArray(content.parts)) {
    return null;
  }
  return {
    role: typeof content.role === 'string' && content.role.trim() !== ''
      ? content.role
      : 'model',
    parts: [...content.parts],
  };
}

/**
 * Extract function calls from a raw response object or its candidate parts.
 *
 * @param {object} rawResponse
 * @param {string} sdkType
 * @param {{ role: string, parts: Array<object> }|null} candidateContent
 * @returns {Array<object>}
 */
function extractFunctionCalls(rawResponse, sdkType, candidateContent) {
  if (sdkType === 'generative-ai' && typeof rawResponse.functionCalls === 'function') {
    const calls = rawResponse.functionCalls();
    return Array.isArray(calls) ? calls : [];
  }

  if (Array.isArray(rawResponse.functionCalls)) {
    return rawResponse.functionCalls;
  }

  if (candidateContent?.parts) {
    return candidateContent.parts
      .filter((part) => part && part.functionCall)
      .map((part) => part.functionCall);
  }

  return [];
}

/**
 * Extract text from a raw response object without treating function-call-only
 * responses as errors.
 *
 * @param {object} rawResponse
 * @param {string} sdkType
 * @param {{ role: string, parts: Array<object> }|null} candidateContent
 * @returns {string}
 */
function extractText(rawResponse, sdkType, candidateContent) {
  if (sdkType === 'generative-ai' && typeof rawResponse.text === 'function') {
    const text = rawResponse.text();
    return typeof text === 'string' ? text : '';
  }

  if (candidateContent?.parts) {
    const textParts = candidateContent.parts
      .filter((part) => part && typeof part.text === 'string' && part.thought !== true)
      .map((part) => part.text);
    if (textParts.length > 0) {
      return textParts.join('');
    }
  }

  if (typeof rawResponse.text === 'string') {
    return rawResponse.text;
  }

  return '';
}

/**
 * Normalize a Gemini API response from either `@google/genai` or `@google/generative-ai`.
 *
 * @param {object} result – Raw SDK response
 * @param {'genai'|'generative-ai'} [sdkType='genai']
 * @returns {{
 *   text: string,
 *   functionCalls: Array<object>,
 *   candidateContent: { role: string, parts: Array<object> }|null,
 *   finishReason: string|null
 * }}
 */
export function normalizeGeminiResponse(result, sdkType = 'genai') {
  const rawResponse = sdkType === 'generative-ai'
    ? (result?.response ?? result)
    : result;

  if (!rawResponse || typeof rawResponse !== 'object') {
    return {
      text: '',
      functionCalls: [],
      candidateContent: null,
      finishReason: null,
    };
  }

  const firstCandidate = Array.isArray(rawResponse.candidates)
    ? (rawResponse.candidates[0] ?? null)
    : null;
  const finishReason = firstCandidate?.finishReason ?? null;
  const candidateContent = extractCandidateContent(firstCandidate);
  const functionCalls = extractFunctionCalls(rawResponse, sdkType, candidateContent);
  const text = extractText(rawResponse, sdkType, candidateContent);

  return {
    text,
    functionCalls,
    candidateContent,
    finishReason,
  };
}
