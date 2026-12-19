/**
 * J.A.R.V.I.S. – Isolated Discord Bot Service  (server/services/discordBot.js)
 *
 * Integrates Discord with the J.A.R.V.I.S. backend chat pipeline without
 * affecting the existing Express HTTP API, React frontend, or Firestore rules.
 *
 * Fault-isolation guarantees:
 *   - If DISCORD_ENABLED=false or DISCORD_TOKEN is missing, startup is skipped.
 *   - Discord login/network/gateway errors are caught and logged; they never
 *     crash or block the main Express server.
 *   - Each Discord channel/DM uses an isolated `discord-<channelId>`
 *     conversationId in Firestore.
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

const DEFAULT_PREFIX = '!jarvis';
const DISCORD_MAX_REPLY_CHARS = 1900;
const MAX_PROMPT_CHARS = 2000;

/**
 * Build an isolated Firestore conversationId for a Discord channel or DM.
 * @param {string} channelId
 * @returns {string}
 */
export function buildDiscordConversationId(channelId) {
  const clean = typeof channelId === 'string' ? channelId.replace(/\//g, '').trim() : '';
  return clean ? `discord-${clean}` : 'discord-default';
}

/**
 * Extract a clean user prompt from a Discord message.
 * - Ignores bots.
 * - In DMs (`!guildId`), accepts any non-empty message.
 * - In servers (`guildId`), accepts `@bot` mentions or `!jarvis <prompt>`.
 * Returns `null` if the message is not directed at J.A.R.V.I.S.
 *
 * @param {{ author?: { bot?: boolean }, guildId?: string | null, content?: string }} message
 * @param {string} botUserId
 * @param {string} [prefix]
 * @returns {string | null}
 */
export function extractDiscordPrompt(message, botUserId, prefix = DEFAULT_PREFIX) {
  if (!message || message.author?.bot) return null;

  const raw = typeof message.content === 'string' ? message.content.trim() : '';
  if (!raw) return null;

  const isDM = !message.guildId;
  const mentionRe = botUserId
    ? new RegExp(`^<@!?${botUserId}>\\s*`, 'i')
    : null;
  const inlineMentionRe = botUserId
    ? new RegExp(`<@!?${botUserId}>`, 'g')
    : null;

  if (isDM) {
    const cleaned = inlineMentionRe ? raw.replace(inlineMentionRe, '').trim() : raw;
    return cleaned ? cleaned.slice(0, MAX_PROMPT_CHARS) : null;
  }

  // Server channel: require @mention or !jarvis prefix
  if (mentionRe && mentionRe.test(raw)) {
    const stripped = raw.replace(inlineMentionRe, '').trim();
    return stripped ? stripped.slice(0, MAX_PROMPT_CHARS) : null;
  }

  const lower = raw.toLowerCase();
  const lowerPrefix = prefix.toLowerCase();
  if (lower === lowerPrefix || lower.startsWith(`${lowerPrefix} `)) {
    const stripped = raw.slice(prefix.length).trim();
    return stripped ? stripped.slice(0, MAX_PROMPT_CHARS) : null;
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
 * Optionally register the `/jarvis` slash command when DISCORD_CLIENT_ID is set.
 * Never throws so bot startup remains resilient.
 */
async function registerSlashCommand({ token, clientId, guildId, logger }) {
  if (!clientId) return;

  const command = new SlashCommandBuilder()
    .setName('jarvis')
    .setDescription('Ask J.A.R.V.I.S. a question')
    .addStringOption((opt) =>
      opt
        .setName('prompt')
        .setDescription('Your message for J.A.R.V.I.S.')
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
 * Start the Discord bot in isolation.
 *
 * @param {{
 *   handleChat: (params: { message: string, conversationId: string }) => Promise<{ reply: string }>,
 *   env?: Record<string, string | undefined>,
 *   logger?: Console
 * }} options
 * @returns {Promise<{ started: boolean, reason?: string, client?: Client }>}
 */
export async function startDiscordBot({ handleChat, env = process.env, logger = console }) {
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

  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.DirectMessages,
      GatewayIntentBits.MessageContent,
    ],
    partials: [Partials.Channel],
  });

  client.on(Events.Error, (err) => {
    logger.warn(`[JARVIS Discord] Client error: ${err?.message || err}`);
  });

  client.once(Events.ClientReady, (readyClient) => {
    logger.log(`[JARVIS Discord] Connected as ${readyClient.user.tag}`);
    registerSlashCommand({
      token,
      clientId: env.DISCORD_CLIENT_ID?.trim(),
      guildId: env.DISCORD_GUILD_ID?.trim(),
      logger,
    });
  });

  client.on(Events.MessageCreate, async (message) => {
    try {
      const botId = client.user?.id || '';
      const prompt = extractDiscordPrompt(message, botId);
      if (!prompt) return;

      await message.channel?.sendTyping?.().catch(() => {});

      const result = await handleChat({
        message: prompt,
        conversationId: buildDiscordConversationId(message.channelId),
      });

      const chunks = splitDiscordMessage(result.reply);
      await message.reply(chunks[0]);
      for (const extra of chunks.slice(1)) {
        await message.channel.send(extra);
      }
    } catch (err) {
      logger.error(`[JARVIS Discord] Message handler error: ${err?.message || err}`);
      await message
        .reply('I encountered an error processing that request. Please try again shortly.')
        .catch(() => {});
    }
  });

  client.on(Events.InteractionCreate, async (interaction) => {
    if (!interaction.isChatInputCommand() || interaction.commandName !== 'jarvis') return;

    try {
      const prompt = interaction.options.getString('prompt', true).trim();
      if (!prompt) {
        await interaction.reply({ content: 'Please provide a prompt.', ephemeral: true });
        return;
      }

      await interaction.deferReply();

      const result = await handleChat({
        message: prompt.slice(0, MAX_PROMPT_CHARS),
        conversationId: buildDiscordConversationId(interaction.channelId),
      });

      const chunks = splitDiscordMessage(result.reply);
      await interaction.editReply(chunks[0]);
      for (const extra of chunks.slice(1)) {
        await interaction.followUp(extra);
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
  });

  try {
    await client.login(token);
    return { started: true, client };
  } catch (err) {
    logger.warn(`[JARVIS Discord] Login failed (main backend unaffected): ${err?.message || err}`);
    return { started: false, reason: 'login_failed' };
  }
}
