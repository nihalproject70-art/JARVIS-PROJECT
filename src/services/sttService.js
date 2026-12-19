/**
 * J.A.R.V.I.S. – Browser Web Speech API STT Utilities (src/services/sttService.js)
 *
 * Pure helpers for:
 *  - Selecting the best SpeechRecognition alternative
 *  - Applying safe, context-aware corrections for known name misrecognitions
 *    (e.g. "My name is Nohal" -> "My name is Nihal") without blind replacement
 *  - Normalizing transcripts before submission
 */

const CONTEXTUAL_NAME_RULES = [
  {
    // Only correct "Nohal" / "Nehal" / "Nihal" variants when preceded by explicit name-intro context
    pattern: /\b(my name is|my name's|name is|i am|i'm|call me|this is)\s+(nohal|nuhal|nihaal)\b/gi,
    replace: (_match, prefix) => `${prefix} Nihal`,
  },
];

/**
 * Pick the best transcript from a SpeechRecognitionResult's alternatives.
 * If an alternative contains a known target name like "Nihal" when the top
 * alternative has a close phonetic miss like "Nohal", prefer that alternative.
 *
 * @param {SpeechRecognitionResult | ArrayLike<{ transcript: string, confidence?: number }>} result
 * @returns {string}
 */
export function selectBestTranscriptAlternative(result) {
  if (!result || typeof result.length !== 'number' || result.length === 0) {
    return '';
  }

  const topTranscript = (result[0]?.transcript || '').trim();
  if (!topTranscript) return '';

  if (/\bnohal\b/i.test(topTranscript)) {
    for (let i = 1; i < result.length; i += 1) {
      const alt = (result[i]?.transcript || '').trim();
      if (alt && /\bnihal\b/i.test(alt)) {
        return alt;
      }
    }
  }

  return topTranscript;
}

/**
 * Apply safe, context-gated corrections to a recognized transcript.
 * Never blindly replaces words outside explicit conversational context.
 *
 * @param {string} transcript
 * @returns {string}
 */
export function applyContextualTranscriptCorrection(transcript) {
  if (typeof transcript !== 'string') return '';
  let output = transcript.replace(/\s+/g, ' ').trim();
  if (!output) return '';

  for (const rule of CONTEXTUAL_NAME_RULES) {
    output = output.replace(rule.pattern, rule.replace);
  }

  return output;
}
