/**
 * J.A.R.V.I.S. – Browser Web Speech API TTS Utilities (src/services/ttsService.js)
 *
 * Pure helper functions for:
 *  - Detecting Tamil vs English vs mixed-language text
 *  - Segmenting mixed Tamil-English responses and chunking long sentences
 *  - Selecting the best available Tamil (ta-IN) or English voice without
 *    ever falling back to an English voice for Tamil text
 */

const TAMIL_CHAR_RE = /[\u0B80-\u0BFF]/;
const LATIN_WORD_RE = /[A-Za-z]{2,}/;
const MAX_CHUNK_CHARS = 180;

export const TTS_PROFILES = {
  ta: {
    lang: 'ta-IN',
    rate: 0.94,
    pitch: 1.0,
    volume: 1.0,
  },
  en: {
    lang: 'en-IN',
    rate: 0.98,
    pitch: 1.0,
    volume: 1.0,
  },
};

/**
 * Strip common markdown markers and awkward symbols so TTS speaks naturally.
 * @param {string} text
 * @returns {string}
 */
export function cleanTextForSpeech(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*•]\s+/gm, '')
    .replace(/[—–]/g, ', ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Detect primary script/language of a text snippet: 'ta' | 'en' | 'mixed'.
 * @param {string} text
 * @returns {'ta' | 'en' | 'mixed'}
 */
export function detectTextLanguage(text) {
  if (typeof text !== 'string' || !text.trim()) return 'en';
  const hasTamil = TAMIL_CHAR_RE.test(text);
  const hasLatin = LATIN_WORD_RE.test(text);
  if (hasTamil && hasLatin) return 'mixed';
  if (hasTamil) return 'ta';
  return 'en';
}

/**
 * Split a long text chunk at clause or word boundaries so it stays within maxChars.
 * @param {string} text
 * @param {number} [maxChars]
 * @returns {string[]}
 */
export function splitLongChunk(text, maxChars = MAX_CHUNK_CHARS) {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxChars) return [trimmed];

  const results = [];
  // First try splitting at comma/semicolon/colon boundaries
  const clauses = trimmed.split(/(?<=[,;:])\s+/);
  let current = '';

  const pushWordSplit = (longClause) => {
    const words = longClause.split(/\s+/);
    let buf = '';
    for (const word of words) {
      if (!buf) {
        buf = word;
      } else if (buf.length + 1 + word.length <= maxChars) {
        buf += ` ${word}`;
      } else {
        results.push(buf);
        buf = word;
      }
    }
    if (buf) results.push(buf);
  };

  for (const clause of clauses) {
    if (clause.length > maxChars) {
      if (current) {
        results.push(current);
        current = '';
      }
      pushWordSplit(clause);
    } else if (!current) {
      current = clause;
    } else if (current.length + 1 + clause.length <= maxChars) {
      current += ` ${clause}`;
    } else {
      results.push(current);
      current = clause;
    }
  }

  if (current) {
    results.push(current);
  }

  return results;
}

/**
 * Segment a mixed Tamil-English sentence into contiguous language runs.
 * Punctuation, digits, and whitespace stay attached to the active run.
 * @param {string} sentence
 * @returns {Array<{ lang: 'ta' | 'en', text: string }>}
 */
function segmentMixedSentence(sentence) {
  const tokens = sentence.match(/\S+\s*/g) || [];
  const segments = [];

  for (const token of tokens) {
    const hasTamil = TAMIL_CHAR_RE.test(token);
    const hasLatin = /[A-Za-z]/.test(token);

    let tokenLang;
    if (hasTamil && !hasLatin) {
      tokenLang = 'ta';
    } else if (hasLatin && !hasTamil) {
      tokenLang = 'en';
    } else if (hasTamil) {
      tokenLang = 'ta';
    } else {
      // Numbers or standalone punctuation: attach to previous segment if any
      tokenLang = segments.length > 0 ? segments[segments.length - 1].lang : 'en';
    }

    if (segments.length > 0 && segments[segments.length - 1].lang === tokenLang) {
      segments[segments.length - 1].text += token;
    } else {
      segments.push({ lang: tokenLang, text: token });
    }
  }

  return segments
    .map((s) => ({ lang: s.lang, text: s.text.trim() }))
    .filter((s) => s.text.length > 0);
}

/**
 * Prepare a Gemini response for Web Speech API playback:
 *  - Cleans markdown
 *  - Splits at sentence boundaries
 *  - Segments mixed Tamil-English sentences into language-tagged chunks
 *  - Splits overly long chunks so speechSynthesis does not stall
 *
 * @param {string} rawText
 * @returns {Array<{ lang: 'ta' | 'en', text: string }>}
 */
export function buildSpeechSegments(rawText) {
  const cleaned = cleanTextForSpeech(rawText);
  if (!cleaned) return [];

  // Split at sentence terminators (. ! ? । newline) while keeping punctuation
  const sentences = cleaned
    .split(/(?<=[.!?।])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const rawSegments = [];
  for (const sentence of sentences) {
    const lang = detectTextLanguage(sentence);
    if (lang === 'mixed') {
      rawSegments.push(...segmentMixedSentence(sentence));
    } else {
      rawSegments.push({ lang, text: sentence });
    }
  }

  // Merge adjacent segments of the same language up to MAX_CHUNK_CHARS,
  // then split any segment exceeding MAX_CHUNK_CHARS.
  const finalSegments = [];
  for (const seg of rawSegments) {
    const parts = splitLongChunk(seg.text, MAX_CHUNK_CHARS);
    for (const part of parts) {
      const prev = finalSegments[finalSegments.length - 1];
      if (
        prev &&
        prev.lang === seg.lang &&
        prev.text.length + 1 + part.length <= MAX_CHUNK_CHARS
      ) {
        prev.text = `${prev.text} ${part}`;
      } else {
        finalSegments.push({ lang: seg.lang, text: part });
      }
    }
  }

  return finalSegments;
}

/**
 * Normalize a BCP-47 voice.lang tag (e.g., "ta_IN" -> "ta-in").
 * @param {string | undefined | null} lang
 * @returns {string}
 */
function normalizeLang(lang) {
  return typeof lang === 'string' ? lang.trim().replace(/_/g, '-').toLowerCase() : '';
}

/**
 * Inspect available SpeechSynthesis voices and categorize Tamil and English voices.
 * Accepts both local (`localService: true`) and cloud/online (`localService: false`) voices.
 * @param {SpeechSynthesis | null | undefined} synth
 * @returns {{ voices: SpeechSynthesisVoice[], tamilVoices: SpeechSynthesisVoice[], englishVoices: SpeechSynthesisVoice[] }}
 */
export function getAvailableVoicesByLanguage(synth) {
  if (!synth || typeof synth.getVoices !== 'function') {
    return { voices: [], tamilVoices: [], englishVoices: [] };
  }
  const voices = synth.getVoices() || [];
  const tamilVoices = voices.filter((v) => {
    const lang = normalizeLang(v.lang);
    return lang === 'ta' || lang.startsWith('ta-');
  });
  const englishVoices = voices.filter((v) => {
    const lang = normalizeLang(v.lang);
    return lang === 'en' || lang.startsWith('en-');
  });
  return { voices, tamilVoices, englishVoices };
}

/**
 * Select the best available Tamil voice.
 * Prefers exact `ta-IN` voices (especially Microsoft Pallavi or Valluvar),
 * accepts `localService: false` online voices, and never returns an English voice.
 * @param {SpeechSynthesisVoice[]} voices
 * @returns {SpeechSynthesisVoice | null}
 */
export function selectTamilVoice(voices) {
  if (!Array.isArray(voices) || voices.length === 0) return null;

  const tamilVoices = voices.filter((v) => {
    const lang = normalizeLang(v.lang);
    return lang === 'ta' || lang.startsWith('ta-');
  });
  if (tamilVoices.length === 0) return null;

  const exactTaIn = tamilVoices.filter((v) => normalizeLang(v.lang) === 'ta-in');
  const pool = exactTaIn.length > 0 ? exactTaIn : tamilVoices;

  return (
    pool.find((v) => /pallavi|பல்லவி/i.test(v.name || '')) ||
    pool.find((v) => /valluvar|வள்ளுவர்/i.test(v.name || '')) ||
    pool.find((v) => /natural|neural|online|google/i.test(v.name || '')) ||
    pool[0] ||
    null
  );
}

/**
 * Select the best available English voice, preferring `en-IN` and
 * high-quality Natural/Online voices such as Microsoft Neerja Online (Natural).
 * @param {SpeechSynthesisVoice[]} voices
 * @returns {SpeechSynthesisVoice | null}
 */
export function selectEnglishVoice(voices) {
  if (!Array.isArray(voices) || voices.length === 0) return null;

  const pickBest = (pool) =>
    pool.find((v) => /neerja/i.test(v.name || '')) ||
    pool.find((v) => /natural|neural|online|google/i.test(v.name || '')) ||
    pool[0] ||
    null;

  const enIn = voices.filter((v) => normalizeLang(v.lang) === 'en-in' || normalizeLang(v.lang).startsWith('en-in'));
  if (enIn.length > 0) return pickBest(enIn);

  const enGb = voices.filter((v) => normalizeLang(v.lang).startsWith('en-gb'));
  if (enGb.length > 0) return pickBest(enGb);

  const enUs = voices.filter((v) => normalizeLang(v.lang).startsWith('en-us'));
  if (enUs.length > 0) return pickBest(enUs);

  const enAny = voices.filter((v) => normalizeLang(v.lang) === 'en' || normalizeLang(v.lang).startsWith('en-'));
  return pickBest(enAny);
}

/**
 * Select the appropriate voice for a target language ('ta' | 'en').
 * Strictly returns null (never an English voice) when target is 'ta' and no Tamil voice exists.
 * @param {'ta' | 'en'} targetLang
 * @param {SpeechSynthesisVoice[]} voices
 * @returns {SpeechSynthesisVoice | null}
 */
export function selectVoiceForLanguage(targetLang, voices) {
  if (targetLang === 'ta') {
    return selectTamilVoice(voices);
  }
  return selectEnglishVoice(voices);
}

/**
 * Resolve and cache both Tamil and English voices in a single pass
 * so multi-segment utterances do not re-scan the full browser voice list.
 * @param {SpeechSynthesisVoice[]} voices
 * @returns {{ ta: SpeechSynthesisVoice | null, en: SpeechSynthesisVoice | null }}
 */
export function selectVoicesMap(voices) {
  return {
    ta: selectTamilVoice(voices),
    en: selectEnglishVoice(voices),
  };
}
