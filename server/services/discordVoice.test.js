import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computePcmRms,
  isValidSpeechSegment,
  normalizeVoiceTranscript,
  pcmToWav,
  prepareReplyForSpeech,
} from './discordAudioUtils.js';
import { createGeminiStt } from './discordSpeechService.js';
import { createDiscordVoiceManager } from './discordVoice.js';
import { createDiscordAuthConfig } from './discordAuth.js';

const silentLogger = { log: () => {}, warn: () => {}, error: () => {} };

function makeTonePcm(durationMs = 500, amplitude = 2000) {
  const sampleCount = Math.floor((48000 * 2 * durationMs) / 1000);
  const buf = Buffer.alloc(sampleCount * 2);
  for (let i = 0; i < sampleCount; i += 1) {
    const val = i % 2 === 0 ? amplitude : -amplitude;
    buf.writeInt16LE(val, i * 2);
  }
  return buf;
}

test('pcmToWav produces a valid 44-byte RIFF/WAVE header', () => {
  const pcm = makeTonePcm(100, 1000);
  const wav = pcmToWav(pcm);
  assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(wav.subarray(8, 12).toString('ascii'), 'WAVE');
  assert.equal(wav.readUInt32LE(24), 48000);
  assert.equal(wav.readUInt16LE(22), 2);
  assert.equal(wav.readUInt32LE(40), pcm.length);
  assert.equal(wav.length, 44 + pcm.length);
});

test('isValidSpeechSegment filters silence and short clicks while accepting speech', () => {
  const silence = Buffer.alloc(48000 * 2 * 2); // 1s of zeros
  assert.equal(computePcmRms(silence), 0);
  assert.equal(isValidSpeechSegment(silence), false);

  const shortClick = makeTonePcm(100, 3000);
  assert.equal(isValidSpeechSegment(shortClick), false);

  const validSpeech = makeTonePcm(500, 2000);
  assert.equal(isValidSpeechSegment(validSpeech), true);
});

test('normalizeVoiceTranscript filters silence markers and applies contextual name correction', () => {
  assert.equal(normalizeVoiceTranscript('[silence]'), '');
  assert.equal(normalizeVoiceTranscript('[inaudible]'), '');
  assert.equal(normalizeVoiceTranscript('My name is nohal'), 'My name is Nihal');
});

test('prepareReplyForSpeech cleans markdown and detects Tamil vs English', () => {
  const en = prepareReplyForSpeech('**Hello** `Nihal`, check [this](https://example.com).');
  assert.equal(en.cleanText, 'Hello Nihal, check this.');
  assert.equal(en.language, 'en');

  const ta = prepareReplyForSpeech('வணக்கம் **நிஹால்**');
  assert.equal(ta.cleanText, 'வணக்கம் நிஹால்');
  assert.equal(ta.language, 'ta');
});

test('createGeminiStt sends inline WAV audio to Gemini and normalizes response', async () => {
  let capturedArgs = null;
  const stt = createGeminiStt({
    getGeminiClient: async () => ({
      sdkType: 'genai',
      genAI: {
        models: {
          generateContent: async (args) => {
            capturedArgs = args;
            return { text: 'My name is Nohal' };
          },
        },
      },
    }),
    getActiveModelId: () => 'gemini-2.5-flash',
  });

  const wav = pcmToWav(makeTonePcm(400, 1500));
  const transcript = await stt(wav);
  assert.equal(transcript, 'My name is Nihal');
  assert.equal(capturedArgs.model, 'gemini-2.5-flash');
  assert.equal(capturedArgs.contents[0].parts[1].inlineData.mimeType, 'audio/wav');
});

test('discordVoiceManager enforces authorization, isolates speakers, and prevents bot audio capture', async () => {
  const authConfig = createDiscordAuthConfig({
    DISCORD_ALLOWED_USER_IDS: 'owner-1,friend-2',
    DISCORD_OWNER_USER_ID: 'owner-1',
  });
  const chatCalls = [];
  const sttCalls = [];

  const voiceManager = createDiscordVoiceManager({
    client: { user: { id: 'bot-999' } },
    authConfig,
    handleChat: async (payload) => {
      chatCalls.push(payload);
      return { reply: `Voice reply for ${payload.conversationId}` };
    },
    transcribeAudio: async () => {
      sttCalls.push('called');
      return 'What is my status?';
    },
    synthesizeSpeech: async () => null,
    logger: silentLogger,
  });

  // Bot self-check & authorization checks
  assert.equal(voiceManager.canCaptureSpeaker('bot-999'), false);
  assert.equal(voiceManager.canCaptureSpeaker('stranger-3'), false);
  assert.equal(voiceManager.canCaptureSpeaker('owner-1'), true);
  assert.equal(voiceManager.canCaptureSpeaker('friend-2'), true);

  const validPcm = makeTonePcm(500, 2000);

  // Unauthorized speaker -> ignored before STT or handleChat
  await voiceManager.handleSpeakerUtterance('stranger-3', validPcm);
  assert.equal(sttCalls.length, 0);
  assert.equal(chatCalls.length, 0);

  // Authorized owner -> personal-jarvis
  await voiceManager.handleSpeakerUtterance('owner-1', validPcm);
  assert.equal(chatCalls.length, 1);
  assert.equal(chatCalls[0].conversationId, 'personal-jarvis');
  assert.equal(chatCalls[0].userScope, 'owner');
  assert.equal(chatCalls[0].origin, 'discord-voice');

  // Authorized friend -> discord-user-friend-2
  await voiceManager.handleSpeakerUtterance('friend-2', validPcm);
  assert.equal(chatCalls.length, 2);
  assert.equal(chatCalls[1].conversationId, 'discord-user-friend-2');
  assert.equal(chatCalls[1].userScope, 'discord:friend-2');
  assert.equal(chatCalls[1].origin, 'discord-voice');
});
