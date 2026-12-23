/**
 * J.A.R.V.I.S. – Discord Speech Service (STT + TTS)  (server/services/discordSpeechService.js)
 *
 * Node.js STT & TTS adapters for Discord Voice:
 *   - STT: Uses the existing Gemini API (`getGeminiClient` + `GEMINI_API_KEY`)
 *          with inline WAV audio input — no extra STT API key required.
 *   - TTS: Uses `msedge-tts` neural voices (no extra API key required) with
 *          language detection reused from `src/services/ttsService.js`.
 */

import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';
import { withTimeout } from './security.js';
import { normalizeVoiceTranscript, prepareReplyForSpeech } from './discordAudioUtils.js';

const STT_SYSTEM_INSTRUCTION =
  'You are a speech-to-text transcriber for JARVIS. ' +
  'Transcribe the spoken user audio accurately in English or Tamil (whichever is spoken). ' +
  'Return ONLY the transcribed text with no commentary, timestamps, or quotes. ' +
  'If the audio contains only silence, breathing, or unintelligible noise, return "[silence]".';

const DEFAULT_EN_VOICE = 'en-GB-RyanNeural';
const DEFAULT_TA_VOICE = 'ta-IN-PallaviNeural';
const DEFAULT_STT_TIMEOUT_MS = 20000;
const DEFAULT_TTS_TIMEOUT_MS = 15000;

/**
 * Create a Gemini-backed Speech-to-Text function for Discord WAV audio buffers.
 *
 * @param {{
 *   getGeminiClient: () => Promise<{ genAI: any, sdkType: 'genai' | 'generative-ai' }>,
 *   getActiveModelId: () => string,
 *   timeoutMs?: number
 * }} options
 */
export function createGeminiStt({
  getGeminiClient,
  getActiveModelId,
  timeoutMs = DEFAULT_STT_TIMEOUT_MS,
}) {
  if (typeof getGeminiClient !== 'function') {
    throw new Error('createGeminiStt requires getGeminiClient.');
  }

  return async function transcribeWavAudio(wavBuffer) {
    if (!Buffer.isBuffer(wavBuffer) || wavBuffer.length <= 44) {
      return '';
    }

    const client = await getGeminiClient();
    const modelId = (typeof getActiveModelId === 'function' && getActiveModelId()) || 'gemini-2.5-flash';
    const base64Audio = wavBuffer.toString('base64');

    let rawText = '';
    if (client.sdkType === 'genai') {
      const result = await withTimeout(
        client.genAI.models.generateContent({
          model: modelId,
          contents: [
            {
              role: 'user',
              parts: [
                { text: 'Transcribe this spoken audio:' },
                { inlineData: { mimeType: 'audio/wav', data: base64Audio } },
              ],
            },
          ],
          config: { systemInstruction: STT_SYSTEM_INSTRUCTION },
        }),
        timeoutMs,
        'Gemini STT'
      );
      rawText = result?.text || '';
    } else {
      const model = client.genAI.getGenerativeModel({
        model: modelId,
        systemInstruction: STT_SYSTEM_INSTRUCTION,
      });
      const result = await withTimeout(
        model.generateContent([
          { text: 'Transcribe this spoken audio:' },
          { inlineData: { mimeType: 'audio/wav', data: base64Audio } },
        ]),
        timeoutMs,
        'Gemini STT'
      );
      rawText = result?.response?.text?.() || '';
    }

    return normalizeVoiceTranscript(rawText);
  };
}

/**
 * Create a Node.js neural TTS synthesizer using `msedge-tts` (no API key required).
 * Reuses `cleanTextForSpeech` and `detectTextLanguage` from `src/services/ttsService.js`.
 *
 * @param {{ env?: Record<string, string | undefined>, timeoutMs?: number }} [options]
 */
export function createEdgeTts({ env = process.env, timeoutMs = DEFAULT_TTS_TIMEOUT_MS } = {}) {
  const enVoice = (typeof env.DISCORD_TTS_VOICE_EN === 'string' && env.DISCORD_TTS_VOICE_EN.trim()) || DEFAULT_EN_VOICE;
  const taVoice = (typeof env.DISCORD_TTS_VOICE_TA === 'string' && env.DISCORD_TTS_VOICE_TA.trim()) || DEFAULT_TA_VOICE;

  return async function synthesizeSpeechStream(replyText) {
    const { cleanText, language } = prepareReplyForSpeech(replyText);
    if (!cleanText) return null;

    const voice = language === 'ta' ? taVoice : enVoice;
    const tts = new MsEdgeTTS();

    await withTimeout(
      tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3),
      timeoutMs,
      'Edge TTS metadata'
    );

    const { audioStream } = tts.toStream(cleanText);
    return audioStream;
  };
}
