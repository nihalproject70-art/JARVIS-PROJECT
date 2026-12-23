/**
 * J.A.R.V.I.S. – Discord Voice Assistant  (server/services/discordVoice.js)
 *
 * Manages `@discordjs/voice` connections, Opus audio receiving/decoding,
 * authorized speaker identification, STT -> `executeChatTurn()` -> TTS -> playback,
 * bot-audio feedback prevention, and reconnect/error lifecycle handling.
 */

import {
  AudioPlayerStatus,
  EndBehaviorType,
  NoSubscriberBehavior,
  StreamType,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
} from '@discordjs/voice';
import prism from 'prism-media';
import ffmpegStatic from 'ffmpeg-static';
import { resolveDiscordUserAccess } from './discordAuth.js';
import {
  DISCORD_CHANNELS,
  DISCORD_SAMPLE_RATE,
  isValidSpeechSegment,
  pcmToWav,
} from './discordAudioUtils.js';

const OPUS_FRAME_SIZE = 960;
const SILENCE_DURATION_MS = 900;
const MAX_UTTERANCE_BYTES = DISCORD_SAMPLE_RATE * DISCORD_CHANNELS * 2 * 20; // 20s cap
const BOT_SPEAK_COOLDOWN_MS = 250;

if (ffmpegStatic && !process.env.FFMPEG_PATH) {
  process.env.FFMPEG_PATH = ffmpegStatic;
}

/**
 * Decode an incoming Discord Opus Readable stream into a raw 48kHz stereo PCM Buffer.
 *
 * @param {import('stream').Readable} opusStream
 * @param {{ maxBytes?: number }} [options]
 * @returns {Promise<Buffer>}
 */
export function decodeOpusStreamToPcm(opusStream, { maxBytes = MAX_UTTERANCE_BYTES } = {}) {
  return new Promise((resolve, reject) => {
    const decoder = new prism.opus.Decoder({
      rate: DISCORD_SAMPLE_RATE,
      channels: DISCORD_CHANNELS,
      frameSize: OPUS_FRAME_SIZE,
    });

    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const finish = (err = null) => {
      if (settled) return;
      settled = true;
      opusStream.unpipe(decoder);
      decoder.destroy();
      if (err) {
        reject(err);
      } else {
        resolve(Buffer.concat(chunks, totalBytes));
      }
    };

    decoder.on('data', (chunk) => {
      if (totalBytes + chunk.length > maxBytes) {
        finish();
        return;
      }
      chunks.push(chunk);
      totalBytes += chunk.length;
    });

    decoder.on('end', () => finish());
    decoder.on('error', (err) => finish(err));
    opusStream.on('error', (err) => finish(err));

    opusStream.pipe(decoder);
  });
}

/**
 * Create a Discord Voice Manager for a Discord.js Client.
 *
 * @param {{
 *   client: import('discord.js').Client,
 *   authConfig: ReturnType<import('./discordAuth.js').createDiscordAuthConfig>,
 *   handleChat: (params: { message: string, conversationId: string, origin: string, userScope: string }) => Promise<{ reply: string }>,
 *   transcribeAudio: (wavBuffer: Buffer) => Promise<string>,
 *   synthesizeSpeech: (text: string) => Promise<import('stream').Readable | null>,
 *   logger?: Console
 * }} options
 */
export function createDiscordVoiceManager({
  client,
  authConfig,
  handleChat,
  transcribeAudio,
  synthesizeSpeech,
  logger = console,
}) {
  let activeConnection = null;
  let activePlayer = null;
  let isDestroyed = false;
  let isBotSpeaking = false;
  let lastSpeakEndedAt = 0;
  let voiceTurnQueue = Promise.resolve();
  const activeSpeakers = new Set();

  const enqueueVoiceTurn = (task) => {
    const next = voiceTurnQueue.then(task, task);
    voiceTurnQueue = next.catch(() => {});
    return next;
  };

  const canCaptureSpeaker = (userId) => {
    if (!userId) return false;
    if (client.user?.id && userId === client.user.id) return false;
    if (isBotSpeaking) return false;
    if (Date.now() - lastSpeakEndedAt < BOT_SPEAK_COOLDOWN_MS) return false;
    const access = resolveDiscordUserAccess(userId, authConfig);
    return access.authorized;
  };

  const playReplyAudio = async (replyText) => {
    if (!activePlayer || !activeConnection || isDestroyed) return;
    const audioStream = await synthesizeSpeech(replyText);
    if (!audioStream) return;

    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        isBotSpeaking = false;
        lastSpeakEndedAt = Date.now();
        activePlayer.off(AudioPlayerStatus.Idle, onIdle);
        activePlayer.off('error', onError);
        resolve();
      };
      const onIdle = () => done();
      const onError = (err) => {
        logger.warn(`[JARVIS Voice] Playback error: ${err?.message || err}`);
        done();
      };

      isBotSpeaking = true;
      activePlayer.once(AudioPlayerStatus.Idle, onIdle);
      activePlayer.once('error', onError);

      try {
        const resource = createAudioResource(audioStream, {
          inputType: StreamType.Arbitrary,
        });
        activePlayer.play(resource);
      } catch (err) {
        logger.warn(`[JARVIS Voice] Failed to create audio resource: ${err?.message || err}`);
        done();
      }
    });
  };

  const handleSpeakerUtterance = async (userId, pcmBuffer) => {
    const access = resolveDiscordUserAccess(userId, authConfig);
    if (!access.authorized) return;

    if (!isValidSpeechSegment(pcmBuffer)) return;

    const wavBuffer = pcmToWav(pcmBuffer);
    const transcript = await transcribeAudio(wavBuffer);
    if (!transcript) return;

    logger.log(`[JARVIS Voice] (${userId} -> ${access.conversationId}) "${transcript}"`);

    const chatResult = await handleChat({
      message: transcript,
      conversationId: access.conversationId,
      origin: 'discord-voice',
      userScope: access.userScope,
      discordUserId: userId,
    });

    if (chatResult?.reply) {
      await playReplyAudio(chatResult.reply);
    }
  };

  const attachReceiverListeners = (connection) => {
    connection.receiver.speaking.on('start', (userId) => {
      if (activeSpeakers.has(userId)) return;
      if (!canCaptureSpeaker(userId)) return;

      activeSpeakers.add(userId);
      const opusStream = connection.receiver.subscribe(userId, {
        end: {
          behavior: EndBehaviorType.AfterSilence,
          duration: SILENCE_DURATION_MS,
        },
      });

      decodeOpusStreamToPcm(opusStream)
        .then((pcmBuffer) =>
          enqueueVoiceTurn(() => handleSpeakerUtterance(userId, pcmBuffer))
        )
        .catch((err) => {
          logger.warn(`[JARVIS Voice] Audio receive/process error for ${userId}: ${err?.message || err}`);
        })
        .finally(() => {
          activeSpeakers.delete(userId);
        });
    });
  };

  const joinChannel = async (channel) => {
    if (!channel || !channel.guild) {
      throw new Error('A valid guild voice channel is required.');
    }

    if (activeConnection) {
      try {
        activeConnection.destroy();
      } catch {
        // Ignore cleanup errors
      }
      activeConnection = null;
    }

    isDestroyed = false;
    activePlayer = createAudioPlayer({
      behaviors: { noSubscriber: NoSubscriberBehavior.Pause },
    });
    activePlayer.on('error', (err) => {
      isBotSpeaking = false;
      logger.warn(`[JARVIS Voice] AudioPlayer error: ${err?.message || err}`);
    });

    const connection = joinVoiceChannel({
      channelId: channel.id,
      guildId: channel.guild.id,
      adapterCreator: channel.guild.voiceAdapterCreator,
      group: client.user?.id || 'jarvis',
      selfDeaf: false,
      selfMute: false,
    });

    connection.on('error', (err) => {
      logger.warn(`[JARVIS Voice] Connection error: ${err?.message || err}`);
    });

    try {
      await entersState(connection, VoiceConnectionStatus.Ready, 15000);
    } catch (err) {
      isDestroyed = true;
      try {
        connection.destroy();
      } catch {
        // Ignore destroy errors
      }
      throw err;
    }

    let reconnectAttempts = 0;
    connection.on(VoiceConnectionStatus.Disconnected, async () => {
      if (isDestroyed) return;
      try {
        await Promise.race([
          entersState(connection, VoiceConnectionStatus.Signalling, 5000),
          entersState(connection, VoiceConnectionStatus.Connecting, 5000),
        ]);
        reconnectAttempts = 0;
      } catch {
        reconnectAttempts += 1;
        if (reconnectAttempts > 3) {
          logger.warn('[JARVIS Voice] Max reconnect attempts reached; leaving voice channel.');
          isDestroyed = true;
          connection.destroy();
          return;
        }
        logger.warn(`[JARVIS Voice] Voice connection disconnected; attempting rejoin (${reconnectAttempts}/3).`);
        try {
          connection.rejoin();
        } catch {
          connection.destroy();
        }
      }
    });

    connection.on(VoiceConnectionStatus.Destroyed, () => {
      isDestroyed = true;
      isBotSpeaking = false;
      activeConnection = null;
      logger.log('[JARVIS Voice] Voice connection destroyed.');
    });

    connection.subscribe(activePlayer);
    attachReceiverListeners(connection);
    activeConnection = connection;

    logger.log(`[JARVIS Voice] Joined voice channel #${channel.name || channel.id}`);
    return connection;
  };

  const joinConfiguredChannel = async () => {
    const channelId = authConfig?.voiceChannelId;
    if (!channelId) return null;

    const channel = await client.channels.fetch(channelId).catch(() => null);
    if (!channel || !channel.isVoiceBased?.()) {
      logger.warn(`[JARVIS Voice] Configured DISCORD_VOICE_CHANNEL_ID (${channelId}) is not a valid voice channel.`);
      return null;
    }

    return joinChannel(channel);
  };

  const leave = () => {
    isDestroyed = true;
    isBotSpeaking = false;
    if (activePlayer) {
      try {
        activePlayer.stop(true);
      } catch {
        // Ignore stop errors
      }
      activePlayer = null;
    }
    if (activeConnection) {
      try {
        activeConnection.destroy();
      } catch {
        // Ignore destroy errors
      }
      activeConnection = null;
    }
  };

  return {
    joinChannel,
    joinConfiguredChannel,
    leave,
    canCaptureSpeaker,
    handleSpeakerUtterance,
    getState: () => ({
      connected: Boolean(activeConnection) && !isDestroyed,
      isBotSpeaking,
    }),
  };
}
