/**
 * J.A.R.V.I.S. – Discord Authorization & Conversation Routing (server/services/discordAuth.js)
 *
 * Enforces DISCORD_ALLOWED_USER_IDS allowlist and maps:
 *   - Owner Discord user -> SHARED_CONVERSATION_ID ('personal-jarvis') with userScope 'owner'
 *   - Authorized friends -> 'discord-user-<discordUserId>' with userScope 'discord:<discordUserId>'
 *   - Unauthorized users -> denied before any AI or Firestore call
 */

export const DEFAULT_SHARED_CONVERSATION_ID = 'personal-jarvis';
export const OWNER_USER_SCOPE = 'owner';

/**
 * Parse comma-separated Discord IDs or names from an env string.
 * @param {string | undefined} raw
 * @returns {string[]}
 */
export function parseCsvList(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  return [...new Set(
    raw
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean)
  )];
}

/**
 * Build a Discord authorization & routing configuration from environment variables.
 * Fail-closed: if DISCORD_ALLOWED_USER_IDS is empty, no Discord user is authorized.
 *
 * @param {Record<string, string | undefined>} [env]
 */
export function createDiscordAuthConfig(env = process.env) {
  const allowedUserIds = parseCsvList(env.DISCORD_ALLOWED_USER_IDS);
  const allowedSet = new Set(allowedUserIds);

  const configuredOwner = typeof env.DISCORD_OWNER_USER_ID === 'string'
    ? env.DISCORD_OWNER_USER_ID.trim()
    : '';
  const ownerUserId = configuredOwner || allowedUserIds[0] || '';

  const sharedConversationId =
    (typeof env.SHARED_CONVERSATION_ID === 'string' && env.SHARED_CONVERSATION_ID.trim()) ||
    DEFAULT_SHARED_CONVERSATION_ID;

  const singularTextChannel = parseCsvList(env.DISCORD_TEXT_CHANNEL);
  const singularChannelIds = singularTextChannel.filter((v) => /^\d+$/.test(v));
  const singularChannelNames = singularTextChannel.filter((v) => !/^\d+$/.test(v));

  const allowedTextChannelIds = new Set([
    ...parseCsvList(env.DISCORD_TEXT_CHANNEL_IDS),
    ...parseCsvList(env.DISCORD_TEXT_CHANNEL_ID),
    ...singularChannelIds,
  ]);
  const configuredChannelNames = [
    ...parseCsvList(env.DISCORD_TEXT_CHANNEL_NAMES),
    ...singularChannelNames,
  ];
  const defaultNames = allowedTextChannelIds.size === 0 ? ['jarvis-chat'] : [];
  const allowedTextChannelNames = new Set(
    (configuredChannelNames.length > 0 ? configuredChannelNames : defaultNames)
      .map((name) => name.replace(/^#/, '').toLowerCase())
  );

  const voiceChannelId = typeof env.DISCORD_VOICE_CHANNEL_ID === 'string'
    ? env.DISCORD_VOICE_CHANNEL_ID.trim()
    : '';

  return {
    allowedUserIds,
    allowedSet,
    ownerUserId,
    sharedConversationId,
    allowedTextChannelIds,
    allowedTextChannelNames,
    voiceChannelId,
  };
}

/**
 * Resolve authorization and isolated conversation/memory scope for a Discord user.
 *
 * @param {string | undefined | null} discordUserId
 * @param {ReturnType<typeof createDiscordAuthConfig>} authConfig
 * @returns {{
 *   authorized: boolean,
 *   isOwner: boolean,
 *   conversationId: string | null,
 *   userScope: string | null,
 *   reason?: string
 * }}
 */
export function resolveDiscordUserAccess(discordUserId, authConfig) {
  const cleanId = typeof discordUserId === 'string' ? discordUserId.trim() : '';
  if (!cleanId) {
    return {
      authorized: false,
      isOwner: false,
      conversationId: null,
      userScope: null,
      reason: 'missing_user_id',
    };
  }

  if (!authConfig || !authConfig.allowedSet || authConfig.allowedSet.size === 0) {
    return {
      authorized: false,
      isOwner: false,
      conversationId: null,
      userScope: null,
      reason: 'allowlist_empty',
    };
  }

  if (!authConfig.allowedSet.has(cleanId)) {
    return {
      authorized: false,
      isOwner: false,
      conversationId: null,
      userScope: null,
      reason: 'user_not_allowed',
    };
  }

  const isOwner = Boolean(authConfig.ownerUserId) && cleanId === authConfig.ownerUserId;
  if (isOwner) {
    return {
      authorized: true,
      isOwner: true,
      conversationId: authConfig.sharedConversationId,
      userScope: OWNER_USER_SCOPE,
    };
  }

  return {
    authorized: true,
    isOwner: false,
    conversationId: `discord-user-${cleanId}`,
    userScope: `discord:${cleanId}`,
  };
}

/**
 * Determine whether a Discord text channel is a configured JARVIS chat channel
 * (e.g., #jarvis-chat or listed in DISCORD_TEXT_CHANNEL_IDS).
 *
 * @param {{ id?: string, name?: string } | null | undefined} channel
 * @param {ReturnType<typeof createDiscordAuthConfig>} authConfig
 * @returns {boolean}
 */
export function isConfiguredTextChannel(channel, authConfig) {
  if (!channel || !authConfig) return false;
  if (channel.id && authConfig.allowedTextChannelIds.has(String(channel.id))) {
    return true;
  }
  const cleanName = typeof channel.name === 'string'
    ? channel.name.replace(/^#/, '').trim().toLowerCase()
    : '';
  return Boolean(cleanName) && authConfig.allowedTextChannelNames.has(cleanName);
}
