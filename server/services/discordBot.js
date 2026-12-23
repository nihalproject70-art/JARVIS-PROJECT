/**
 * J.A.R.V.I.S. – Isolated Discord Bot Service  (server/services/discordBot.js)
 *
 * Integrates Discord (Text Chat + Voice Assistant) with the J.A.R.V.I.S. backend
 * shared chat pipeline (`executeChatTurn`) without affecting the existing
 * Express HTTP API, React frontend, or Firestore rules.
 *
 * Security & Isolation guarantees:
 *   - Fail-closed user authorization via DISCORD_ALLOWED_USER_IDS.
 *   - Unauthorized users are denied before any Gemini or Firestore call.
 *   - Owner Discord user maps to `personal-jarvis` (`userScope: 'owner'`).
 *   - Authorized friends map to `discord-user-<id>` (`userScope: 'discord:<id>'`).
 *   - Deduplicates message/interaction IDs and rate-limits per Discord user.
 *   - Fault-isolated startup: Discord errors never crash Express.
 */

import {
  Client,
  Events,
  GatewayIntentBits,
  Partials,
  REST,
  Routes,
  SlashCommandBuilder,
} from 'discord.js';
import {
  createDiscordAuthConfig,
  isConfiguredTextChannel,
  resolveDiscordUserAccess,
} from './discordAuth.js';

const DEFAULT_PREFIX = '!jarvis';
const DISCORD_MAX_REPLY_CHARS = 1900;
const MAX_PROMPT_CHARS = 2000;
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const EVENT_DEDUP_TTL_MS = 5 * 60 * 1000;
const EVENT_DEDUP_MAX_SIZE = 500;
const USER_RATE_WINDOW_MS = 60 * 1000;
const USER_RATE_MAX_REQUESTS = 15;
const UNAUTHORIZED_REPLY = 'Access denied. You are not authorized to interact with JARVIS.';

/**
 * Build an isolated Firestore conversationId for a Discord channel or DM.
 * Retained as a pure helper for fallback/channel-scoped utilities.
 * @param {string} channelId
 * @returns {string}
 */
export function buildDiscordConversationId(channelId) {
  const clean = typeof channelId === 'string' ? channelId.replace(/\//g, '').trim() : '';
  return clean ? `discord-${clean}` : 'discord-default';
}

/**
 * Sanitize a raw Discord prompt by stripping control characters and trimming.
 * @param {string} text
 * @returns {string}
 */
export function sanitizeDiscordPrompt(text) {
  if (typeof text !== 'string') return '';
  return text.replace(CONTROL_CHARS_RE, '').trim().slice(0, MAX_PROMPT_CHARS);
}

/**
 * Extract a clean user prompt from a Discord message.
 * - Ignores bots.
 * - In DMs (`!guildId`), accepts any non-empty message.
 * - In configured JARVIS text channels (e.g. `#jarvis-chat`), accepts any non-empty message.
 * - In other server channels (`guildId`), requires `@bot` mention or `!jarvis <prompt>`.
 * Returns `null` if the message is not directed at J.A.R.V.I.S.
 *
 * @param {{ author?: { bot?: boolean }, guildId?: string | null, content?: string, channel?: { id?: string, name?: string } }} message
 * @param {string} botUserId
 * @param {string | { prefix?: string, isConfiguredChannel?: boolean }} [prefixOrOptions]
 * @returns {string | null}
 */
export function extractDiscordPrompt(message, botUserId, prefixOrOptions = DEFAULT_PREFIX) {
  if (!message || message.author?.bot) return null;

  const opts = typeof prefixOrOptions === 'string'
    ? { prefix: prefixOrOptions, isConfiguredChannel: false }
    : (prefixOrOptions || {});
  const prefix = opts.prefix || DEFAULT_PREFIX;
  const isConfiguredChannel = Boolean(opts.isConfiguredChannel);

  const raw = typeof message.content === 'string' ? message.content.trim() : '';
  if (!raw) return null;

  const isDM = !message.guildId;
  const mentionRe = botUserId
    ? new RegExp(`^<@!?${botUserId}>\\s*`, 'i')
    : null;
  const inlineMentionRe = botUserId
    ? new RegExp(`<@!?${botUserId}>`, 'g')
    : null;

  if (isDM || isConfiguredChannel) {
    const withoutPrefix = raw.toLowerCase().startsWith(`${prefix.toLowerCase()} `)
      ? raw.slice(prefix.length).trim()
      : raw;
    const cleaned = inlineMentionRe ? withoutPrefix.replace(inlineMentionRe, '').trim() : withoutPrefix;
    const sanitized = sanitizeDiscordPrompt(cleaned);
    return sanitized || null;
  }

  // Other server channels: require @mention or !jarvis prefix
  if (mentionRe && mentionRe.test(raw)) {
    const stripped = raw.replace(inlineMentionRe, '').trim();
    const sanitized = sanitizeDiscordPrompt(stripped);
    return sanitized || null;
  }

  const lower = raw.toLowerCase();
  const lowerPrefix = prefix.toLowerCase();
  if (lower === lowerPrefix || lower.startsWith(`${lowerPrefix} `)) {
    const stripped = raw.slice(prefix.length).trim();
    const sanitized = sanitizeDiscordPrompt(stripped);
    return sanitized || null;
  }

  return null;
}

/**
 * Split a long reply into chunks that fit comfortably under Discord's 2000-char limit.
 *
 * @param {string} text
 * @param {number} [maxLength]
 * @returns {string[]}
 */
export function splitDiscordMessage(text, maxLength = DISCORD_MAX_REPLY_CHARS) {
  const clean = typeof text === 'string' ? text.trim() : '';
  if (!clean) return ['(No response generated.)'];
  if (clean.length <= maxLength) return [clean];

  const chunks = [];
  let remaining = clean;

  while (remaining.length > maxLength) {
    let splitIdx = remaining.lastIndexOf('\n\n', maxLength);
    if (splitIdx < Math.floor(maxLength * 0.4)) {
      splitIdx = remaining.lastIndexOf('\n', maxLength);
    }
    if (splitIdx < Math.floor(maxLength * 0.4)) {
      splitIdx = remaining.lastIndexOf(' ', maxLength);
    }
    if (splitIdx <= 0) {
      splitIdx = maxLength;
    }

    chunks.push(remaining.slice(0, splitIdx).trim());
    remaining = remaining.slice(splitIdx).trim();
  }

  if (remaining.length > 0) {
    chunks.push(remaining);
  }

  return chunks;
}

/**
 * Create a bounded TTL deduplication tracker for Discord event IDs.
 */
export function createEventDeduplicator({ ttlMs = EVENT_DEDUP_TTL_MS, maxSize = EVENT_DEDUP_MAX_SIZE } = {}) {
  const seen = new Map();

  return {
    isDuplicate(id) {
      if (!id) return false;
      const now = Date.now();
      for (const [key, expiresAt] of seen.entries()) {
        if (expiresAt <= now) {
          seen.delete(key);
        } else {
          break;
        }
      }
      if (seen.has(id)) return true;
      if (seen.size >= maxSize) {
        const oldestKey = seen.keys().next().value;
        if (oldestKey !== undefined) seen.delete(oldestKey);
      }
      seen.set(id, now + ttlMs);
      return false;
    },
  };
}

/**
 * Create a lightweight per-user sliding-window rate limiter for Discord.
 */
export function createDiscordUserRateLimiter({
  windowMs = USER_RATE_WINDOW_MS,
  maxRequests = USER_RATE_MAX_REQUESTS,
} = {}) {
  const buckets = new Map();

  return {
    allow(userId) {
      if (!userId) return false;
      const now = Date.now();
      const cutoff = now - windowMs;
      const timestamps = (buckets.get(userId) || []).filter((ts) => ts > cutoff);
      if (timestamps.length >= maxRequests) {
        buckets.set(userId, timestamps);
        return false;
      }
      timestamps.push(now);
      buckets.set(userId, timestamps);
      return true;
    },
  };
}

/**
 * Optionally register the `/jarvis` slash command when DISCORD_CLIENT_ID is set.
 * Never throws so bot startup remains resilient.
 */
async function registerSlashCommand({ token, clientId, guildId, logger }) {
  if (!clientId) return;

  const command = new SlashCommandBuilder()
    .setName('jarvis')
    .setDescription('Ask JARVIS a question')
    .addStringOption((opt) =>
      opt
        .setName('prompt')
        .setDescription('Your message for JARVIS.')
        .setRequired(true)
        .setMaxLength(MAX_PROMPT_CHARS)
    );

  const rest = new REST({ version: '10' }).setToken(token);
  const route = guildId
    ? Routes.applicationGuildCommands(clientId, guildId)
    : Routes.applicationCommands(clientId);

  try {
    await rest.put(route, { body: [command.toJSON()] });
    logger.log(
      `[JARVIS Discord] Slash command /jarvis registered (${guildId ? 'guild' : 'global'}).`
    );
  } catch (err) {
    logger.warn(`[JARVIS Discord] Slash command registration skipped: ${err?.message || err}`);
  }
}

/**
 * Create testable handlers for Discord MessageCreate and InteractionCreate events.
 */
export function createDiscordHandlers({
  handleChat,
  authConfig,
  getBotUserId,
  voiceManager = null,
  deduplicator = createEventDeduplicator(),
  rateLimiter = createDiscordUserRateLimiter(),
  logger = console,
}) {
  const onMessageCreate = async (message) => {
    try {
      if (!message || message.author?.bot) return;
      if (deduplicator.isDuplicate(`msg:${message.id}`)) return;

      const botId = typeof getBotUserId === 'function' ? getBotUserId() : '';
      const channelInfo = message.channel || { id: message.channelId };
      const configuredChannel = isConfiguredTextChannel(channelInfo, authConfig);
      if (configuredChannel && !message.content) {
        logger.warn(
          '[JARVIS Discord] Received empty message.content in configured channel. ' +
          'Enable "Message Content Intent" in Discord Developer Portal -> Bot -> Privileged Gateway Intents.'
        );
      }
      const prompt = extractDiscordPrompt(message, botId, {
        isConfiguredChannel: configuredChannel,
      });
      if (!prompt) {
        logger.log(
          `[JARVIS Discord] Ignored message in channel=${message.channelId || channelInfo?.id} (configured=${configuredChannel}, hasContent=${Boolean(message.content)})`
        );
        return;
      }

      const access = resolveDiscordUserAccess(message.author?.id, authConfig);
      if (!access.authorized) {
        logger.warn(
          `[JARVIS Discord] Denied unauthorized user ${message.author?.id || 'unknown'} (${access.reason})`
        );
        await message.reply(UNAUTHORIZED_REPLY).catch(() => {});
        return;
      }

      if (!rateLimiter.allow(message.author.id)) {
        await message
          .reply('Rate limit reached. Please wait a moment before sending another message.')
          .catch(() => {});
        return;
      }

      const lowerPrompt = prompt.toLowerCase();
      if (voiceManager && (lowerPrompt === 'join' || lowerPrompt === 'join voice')) {
        const targetChannel = message.member?.voice?.channel;
        if (targetChannel) {
          await voiceManager.joinChannel(targetChannel);
          await message.reply(`Joined voice channel **${targetChannel.name}**.`).catch(() => {});
        } else {
          const conn = await voiceManager.joinConfiguredChannel();
          await message
            .reply(conn ? 'Joined configured voice channel.' : 'Please join a voice channel first or set DISCORD_VOICE_CHANNEL_ID.')
            .catch(() => {});
        }
        return;
      }
      if (voiceManager && (lowerPrompt === 'leave' || lowerPrompt === 'leave voice')) {
        voiceManager.leave();
        await message.reply('Left the voice channel.').catch(() => {});
        return;
      }

      const e2eStartMs = Date.now();
      const sendTyping = () => {
        message.channel?.sendTyping?.().catch(() => {});
      };
      sendTyping();
      const typingInterval = setInterval(sendTyping, 8000);
      if (typeof typingInterval.unref === 'function') {
        typingInterval.unref();
      }

      let replyDispatched = false;
      const dispatchReply = async (replyText) => {
        if (replyDispatched) return;
        replyDispatched = true;
        clearInterval(typingInterval);
        const sendStartMs = Date.now();
        const chunks = splitDiscordMessage(replyText);
        await message.reply(chunks[0]);
        for (const extra of chunks.slice(1)) {
          await message.channel.send(extra);
        }
        logger.log(`[JARVIS TEXT] Discord Send: ${Date.now() - sendStartMs}ms`);
        logger.log(`[JARVIS TEXT] End-to-End: ${Date.now() - e2eStartMs}ms`);
      };

      try {
        const result = await handleChat({
          message: prompt,
          conversationId: access.conversationId,
          origin: 'discord',
          userScope: access.userScope,
          discordUserId: message.author.id,
          onReplyReady: ({ reply }) => dispatchReply(reply),
        });

        if (!replyDispatched) {
          await dispatchReply(result.reply);
        }
      } finally {
        clearInterval(typingInterval);
      }
    } catch (err) {
      logger.error(`[JARVIS Discord] Message handler error: ${err?.message || err}`);
      await message
        .reply('I encountered an error processing that request. Please try again shortly.')
        .catch(() => {});
    }
  };

  const onInteractionCreate = async (interaction) => {
    if (!interaction || !interaction.isChatInputCommand?.() || interaction.commandName !== 'jarvis') {
      return;
    }
    if (deduplicator.isDuplicate(`int:${interaction.id}`)) return;

    try {
      const userId = interaction.user?.id;
      const access = resolveDiscordUserAccess(userId, authConfig);
      if (!access.authorized) {
        logger.warn(
          `[JARVIS Discord] Denied unauthorized slash user ${userId || 'unknown'} (${access.reason})`
        );
        await interaction
          .reply({ content: UNAUTHORIZED_REPLY, ephemeral: true })
          .catch(() => {});
        return;
      }

      if (!rateLimiter.allow(userId)) {
        await interaction
          .reply({
            content: 'Rate limit reached. Please wait a moment before sending another message.',
            ephemeral: true,
          })
          .catch(() => {});
        return;
      }

      const rawPrompt = interaction.options.getString('prompt', true);
      const prompt = sanitizeDiscordPrompt(rawPrompt);
      if (!prompt) {
        await interaction.reply({ content: 'Please provide a prompt.', ephemeral: true });
        return;
      }

      const e2eStartMs = Date.now();
      await interaction.deferReply();

      let replyDispatched = false;
      const dispatchSlashReply = async (replyText) => {
        if (replyDispatched) return;
        replyDispatched = true;
        const sendStartMs = Date.now();
        const chunks = splitDiscordMessage(replyText);
        await interaction.editReply(chunks[0]);
        for (const extra of chunks.slice(1)) {
          await interaction.followUp(extra);
        }
        logger.log(`[JARVIS TEXT] Discord Send: ${Date.now() - sendStartMs}ms`);
        logger.log(`[JARVIS TEXT] End-to-End: ${Date.now() - e2eStartMs}ms`);
      };

      const result = await handleChat({
        message: prompt,
        conversationId: access.conversationId,
        origin: 'discord',
        userScope: access.userScope,
        discordUserId: userId,
        onReplyReady: ({ reply }) => dispatchSlashReply(reply),
      });

      if (!replyDispatched) {
        await dispatchSlashReply(result.reply);
      }
    } catch (err) {
      logger.error(`[JARVIS Discord] Slash command error: ${err?.message || err}`);
      const errorMsg = 'I encountered an error processing that request. Please try again shortly.';
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply(errorMsg).catch(() => {});
      } else {
        await interaction.reply({ content: errorMsg, ephemeral: true }).catch(() => {});
      }
    }
  };

  return { onMessageCreate, onInteractionCreate };
}

/**
 * Start the Discord bot in isolation.
 *
 * @param {{
 *   handleChat: (params: {
 *     message: string,
 *     conversationId: string,
 *     origin?: string,
 *     userScope?: string,
 *     discordUserId?: string
 *   }) => Promise<{ reply: string }>,
 *   onReady?: (context: { client: Client, authConfig: ReturnType<typeof createDiscordAuthConfig> }) => Promise<void> | void,
 *   env?: Record<string, string | undefined>,
 *   logger?: Console
 * }} options
 * @returns {Promise<{ started: boolean, reason?: string, client?: Client, stop?: () => Promise<void> }>}
 */
export async function startDiscordBot({
  handleChat,
  createVoiceManager,
  onReady,
  env = process.env,
  logger = console,
}) {
  if (typeof handleChat !== 'function') {
    throw new Error('startDiscordBot requires a handleChat function.');
  }

  if (String(env.DISCORD_ENABLED || '').toLowerCase() === 'false') {
    logger.log('[JARVIS Discord] Disabled via DISCORD_ENABLED=false.');
    return { started: false, reason: 'disabled' };
  }

  const token = typeof env.DISCORD_TOKEN === 'string' ? env.DISCORD_TOKEN.trim() : '';
  if (!token) {
    logger.log('[JARVIS Discord] Skipped (DISCORD_TOKEN not set).');
    return { started: false, reason: 'missing_token' };
  }

  const authConfig = createDiscordAuthConfig(env);
  if (authConfig.allowedUserIds.length === 0) {
    logger.warn(
      '[JARVIS Discord] DISCORD_ALLOWED_USER_IDS is not set. All Discord users will be denied until configured.'
    );
  } else {
    logger.log(
      `[JARVIS Discord] Authorized users: ${authConfig.allowedUserIds.length} (owner: ${authConfig.ownerUserId})`
    );
  }
  logger.log(
    `[JARVIS Discord] Configured text channels: ids=[${[...authConfig.allowedTextChannelIds].join(',')}] names=[${[...authConfig.allowedTextChannelNames].join(',')}]`
  );

  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.DirectMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.GuildVoiceStates,
    ],
    partials: [Partials.Channel],
  });

  client.on(Events.Error, (err) => {
    logger.warn(`[JARVIS Discord] Client error: ${err?.message || err}`);
  });
  client.on(Events.Warn, (warning) => {
    logger.warn(`[JARVIS Discord] Client warning: ${warning}`);
  });
  client.on(Events.ShardDisconnect, (event, shardId) => {
    logger.warn(`[JARVIS Discord] Shard ${shardId} disconnected (code ${event?.code ?? 'unknown'}).`);
  });
  client.on(Events.ShardReconnecting, (shardId) => {
    logger.log(`[JARVIS Discord] Shard ${shardId} reconnecting...`);
  });
  client.on(Events.ShardResume, (shardId) => {
    logger.log(`[JARVIS Discord] Shard ${shardId} resumed.`);
  });

  const voiceManager = typeof createVoiceManager === 'function'
    ? createVoiceManager({ client, authConfig, handleChat, logger })
    : null;

  const { onMessageCreate, onInteractionCreate } = createDiscordHandlers({
    handleChat,
    authConfig,
    getBotUserId: () => client.user?.id || '',
    voiceManager,
    logger,
  });

  client.once(Events.ClientReady, async (readyClient) => {
    logger.log(`[JARVIS Discord] Connected as ${readyClient.user.tag}`);
    registerSlashCommand({
      token,
      clientId: env.DISCORD_CLIENT_ID?.trim(),
      guildId: env.DISCORD_GUILD_ID?.trim(),
      logger,
    });
    if (voiceManager && authConfig.voiceChannelId) {
      voiceManager.joinConfiguredChannel().catch((err) => {
        logger.warn(`[JARVIS Voice] Auto-join skipped: ${err?.message || err}`);
      });
    }
    if (typeof onReady === 'function') {
      try {
        await onReady({ client: readyClient, authConfig, voiceManager });
      } catch (err) {
        logger.warn(`[JARVIS Discord] onReady hook error: ${err?.message || err}`);
      }
    }
  });

  client.on(Events.MessageCreate, onMessageCreate);
  client.on(Events.InteractionCreate, onInteractionCreate);

  try {
    await client.login(token);
    return {
      started: true,
      client,
      voiceManager,
      stop: async () => {
        try {
          voiceManager?.leave?.();
        } catch {
          // Ignore voice cleanup errors
        }
        try {
          client.destroy();
        } catch {
          // Ignore destroy errors during shutdown
        }
      },
    };
  } catch (err) {
    logger.warn(`[JARVIS Discord] Login failed (main backend unaffected): ${err?.message || err}`);
    return { started: false, reason: 'login_failed' };
  }
}
