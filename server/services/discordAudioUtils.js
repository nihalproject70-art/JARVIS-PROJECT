/**
 * J.A.R.V.I.S. – Discord Audio & Speech Utilities (server/services/discordAudioUtils.js)
 *
 * Pure audio framing helpers for Discord voice (48kHz stereo 16-bit PCM <-> WAV)
 * and re-exports/wrappers around the existing pure STT/TTS text helpers in `src/services/`.
 */

import {
  applyContextualTranscriptCorrection,
} from '../../src/services/sttService.js';
import {
  cleanTextForSpeech,
  detectTextLanguage,
} from '../../src/services/ttsService.js';

export const DISCORD_SAMPLE_RATE = 48000;
export const DISCORD_CHANNELS = 2;
export const DISCORD_BIT_DEPTH = 16;

/**
 * Wrap raw 16-bit signed little-endian PCM bytes in a standard 44-byte RIFF/WAVE header.
 *
 * @param {Buffer} pcmBuffer
 * @param {{ sampleRate?: number, channels?: number, bitDepth?: number }} [options]
 * @returns {Buffer}
 */
export function pcmToWav(
  pcmBuffer,
  {
    sampleRate = DISCORD_SAMPLE_RATE,
    channels = DISCORD_CHANNELS,
    bitDepth = DISCORD_BIT_DEPTH,
  } = {}
) {
  const pcm = Buffer.isBuffer(pcmBuffer) ? pcmBuffer : Buffer.from(pcmBuffer || []);
  const byteRate = sampleRate * channels * (bitDepth / 8);
  const blockAlign = channels * (bitDepth / 8);
  const header = Buffer.alloc(44);

  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16); // PCM subchunk size
  header.writeUInt16LE(1, 20);  // AudioFormat = 1 (PCM)
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitDepth, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);

  return Buffer.concat([header, pcm]);
}

/**
 * Compute Root-Mean-Square (RMS) amplitude of a 16-bit signed LE PCM buffer.
 *
 * @param {Buffer} pcmBuffer
 * @returns {number}
 */
export function computePcmRms(pcmBuffer) {
  if (!Buffer.isBuffer(pcmBuffer) || pcmBuffer.length < 2) return 0;
  const sampleCount = Math.floor(pcmBuffer.length / 2);
  let sumSquares = 0;
  for (let i = 0; i < sampleCount; i += 1) {
    const sample = pcmBuffer.readInt16LE(i * 2);
    sumSquares += sample * sample;
  }
  return Math.sqrt(sumSquares / sampleCount);
}

/**
 * Check whether a captured PCM segment is long enough and loud enough to be speech.
 * Filters out tiny clicks, background pops, and silence.
 *
 * @param {Buffer} pcmBuffer
 * @param {{ minDurationMs?: number, minRms?: number, sampleRate?: number, channels?: number }} [options]
 * @returns {boolean}
 */
export function isValidSpeechSegment(
  pcmBuffer,
  {
    minDurationMs = 350,
    minRms = 120,
    sampleRate = DISCORD_SAMPLE_RATE,
    channels = DISCORD_CHANNELS,
  } = {}
) {
  if (!Buffer.isBuffer(pcmBuffer) || pcmBuffer.length === 0) return false;
  const bytesPerMs = (sampleRate * channels * 2) / 1000;
  const durationMs = pcmBuffer.length / bytesPerMs;
  if (durationMs < minDurationMs) return false;
  return computePcmRms(pcmBuffer) >= minRms;
}

/**
 * Normalize a raw STT transcript using the existing JARVIS transcript correction rules.
 *
 * @param {string} rawText
 * @returns {string}
 */
export function normalizeVoiceTranscript(rawText) {
  if (typeof rawText !== 'string') return '';
  const trimmed = rawText.trim();
  if (!trimmed) return '';
  if (/^\[(silence|inaudible|noise|no speech)\]$/i.test(trimmed)) return '';
  return applyContextualTranscriptCorrection(trimmed);
}

/**
 * Prepare assistant reply text for TTS and detect target language ('ta' | 'en' | 'mixed').
 * Reuses `cleanTextForSpeech` and `detectTextLanguage` from `src/services/ttsService.js`.
 *
 * @param {string} replyText
 * @returns {{ cleanText: string, language: 'ta' | 'en' | 'mixed' }}
 */
export function prepareReplyForSpeech(replyText) {
  const cleanText = cleanTextForSpeech(replyText);
  const language = detectTextLanguage(cleanText);
  return { cleanText, language };
}
