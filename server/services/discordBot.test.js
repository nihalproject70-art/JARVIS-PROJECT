import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDiscordConversationId,
  createDiscordHandlers,
  createDiscordUserRateLimiter,
  createEventDeduplicator,
  extractDiscordPrompt,
  splitDiscordMessage,
  startDiscordBot,
} from './discordBot.js';
import {
  createDiscordAuthConfig,
  isConfiguredTextChannel,
  resolveDiscordUserAccess,
} from './discordAuth.js';

const silentLogger = { log: () => {}, warn: () => {}, error: () => {} };

test('buildDiscordConversationId prefixes channelId and strips slashes', () => {
  assert.equal(buildDiscordConversationId('1234567890'), 'discord-1234567890');
  assert.equal(buildDiscordConversationId('123/456'), 'discord-123456');
  assert.equal(buildDiscordConversationId(''), 'discord-default');
});

test('extractDiscordPrompt ignores bots and unrelated guild messages', () => {
  assert.equal(
    extractDiscordPrompt({ author: { bot: true }, content: 'hello' }, '999'),
    null
  );
  assert.equal(
    extractDiscordPrompt({ author: { bot: false }, guildId: 'g1', content: 'just chatting' }, '999'),
    null
  );
});

test('extractDiscordPrompt extracts DMs, @mentions, !jarvis, and configured #jarvis-chat channels', () => {
  assert.equal(
    extractDiscordPrompt({ author: { bot: false }, guildId: null, content: 'Hello Jarvis' }, '999'),
    'Hello Jarvis'
  );
  assert.equal(
    extractDiscordPrompt({ author: { bot: false }, guildId: 'g1', content: '<@999> what is the status?' }, '999'),
    'what is the status?'
  );
  assert.equal(
    extractDiscordPrompt({ author: { bot: false }, guildId: 'g1', content: '<@!999>' }, '999'),
    null
  );
  assert.equal(
    extractDiscordPrompt({ author: { bot: false }, guildId: 'g1', content: '!jarvis summarize this' }, '999'),
    'summarize this'
  );
  assert.equal(
    extractDiscordPrompt(
      { author: { bot: false }, guildId: 'g1', content: 'plain message in jarvis-chat' },
      '999',
      { isConfiguredChannel: true }
    ),
    'plain message in jarvis-chat'
  );
});

test('splitDiscordMessage chunks long replies under maxLength', () => {
  assert.deepEqual(splitDiscordMessage(''), ['(No response generated.)']);
  assert.deepEqual(splitDiscordMessage('Short reply'), ['Short reply']);

  const longText = `${'word '.repeat(500)}\n\n${'more '.repeat(500)}`.trim();
  const chunks = splitDiscordMessage(longText, 1900);
  assert.ok(chunks.length >= 2);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 1900);
  }
});

test('startDiscordBot skips cleanly when disabled or missing token', async () => {
  const noopChat = async () => ({ reply: 'ok' });

  const disabledRes = await startDiscordBot({
    handleChat: noopChat,
    env: { DISCORD_ENABLED: 'false', DISCORD_TOKEN: 'dummy' },
    logger: silentLogger,
  });
  assert.deepEqual(disabledRes, { started: false, reason: 'disabled' });

  const missingRes = await startDiscordBot({
    handleChat: noopChat,
    env: { DISCORD_TOKEN: '' },
    logger: silentLogger,
  });
  assert.deepEqual(missingRes, { started: false, reason: 'missing_token' });
});

test('resolveDiscordUserAccess enforces fail-closed allowlist and isolates friends from owner', () => {
  const emptyConfig = createDiscordAuthConfig({});
  assert.deepEqual(resolveDiscordUserAccess('111', emptyConfig), {
    authorized: false,
    isOwner: false,
    conversationId: null,
    userScope: null,
    reason: 'allowlist_empty',
  });

  const config = createDiscordAuthConfig({
    DISCORD_ALLOWED_USER_IDS: '111, 222',
    DISCORD_OWNER_USER_ID: '111',
  });

  assert.deepEqual(resolveDiscordUserAccess('111', config), {
    authorized: true,
    isOwner: true,
    conversationId: 'personal-jarvis',
    userScope: 'owner',
  });

  assert.deepEqual(resolveDiscordUserAccess('222', config), {
    authorized: true,
    isOwner: false,
    conversationId: 'discord-user-222',
    userScope: 'discord:222',
  });

  assert.deepEqual(resolveDiscordUserAccess('999', config), {
    authorized: false,
    isOwner: false,
    conversationId: null,
    userScope: null,
    reason: 'user_not_allowed',
  });
});

test('isConfiguredTextChannel matches #jarvis-chat by default, DISCORD_TEXT_CHANNEL_IDS by id, and DISCORD_TEXT_CHANNEL alias', () => {
  const defaultConfig = createDiscordAuthConfig({});
  assert.equal(isConfiguredTextChannel({ id: 'chan-1', name: 'jarvis-chat' }, defaultConfig), true);
  assert.equal(isConfiguredTextChannel({ id: 'chan-2', name: 'random' }, defaultConfig), false);

  const idOnlyConfig = createDiscordAuthConfig({
    DISCORD_TEXT_CHANNEL_IDS: 'chan-99',
  });
  assert.equal(isConfiguredTextChannel({ id: 'chan-99', name: 'general' }, idOnlyConfig), true);
  assert.equal(isConfiguredTextChannel({ id: 'chan-1', name: 'jarvis-chat' }, idOnlyConfig), false);

  const aliasIdConfig = createDiscordAuthConfig({
    DISCORD_TEXT_CHANNEL: '123456789012345678',
  });
  assert.equal(isConfiguredTextChannel({ id: '123456789012345678', name: 'general' }, aliasIdConfig), true);

  const aliasNameConfig = createDiscordAuthConfig({
    DISCORD_TEXT_CHANNEL: '#my-jarvis',
  });
  assert.equal(isConfiguredTextChannel({ id: 'chan-3', name: 'my-jarvis' }, aliasNameConfig), true);
});

test('createDiscordHandlers denies unauthorized users before calling handleChat and routes authorized users', async () => {
  const calls = [];
  const authConfig = createDiscordAuthConfig({
    DISCORD_ALLOWED_USER_IDS: 'owner-1,friend-2',
    DISCORD_OWNER_USER_ID: 'owner-1',
  });

  const { onMessageCreate, onInteractionCreate } = createDiscordHandlers({
    handleChat: async (payload) => {
      calls.push(payload);
      return { reply: `Reply for ${payload.conversationId}` };
    },
    authConfig,
    getBotUserId: () => 'bot-999',
    deduplicator: createEventDeduplicator(),
    rateLimiter: createDiscordUserRateLimiter({ maxRequests: 5 }),
    logger: silentLogger,
  });

  // 1. Unauthorized DM -> denied, handleChat NOT called
  const unauthReplies = [];
  await onMessageCreate({
    id: 'm1',
    author: { id: 'stranger-3', bot: false },
    guildId: null,
    content: 'Tell me Nihal secrets',
    channel: { sendTyping: async () => {} },
    reply: async (text) => unauthReplies.push(text),
  });
  assert.equal(calls.length, 0);
  assert.match(unauthReplies[0], /Access denied/i);

  // 2. Unauthorized slash command -> denied ephemerally, handleChat NOT called
  const unauthIntReplies = [];
  await onInteractionCreate({
    id: 'i1',
    isChatInputCommand: () => true,
    commandName: 'jarvis',
    user: { id: 'stranger-3' },
    options: { getString: () => 'hi' },
    reply: async (payload) => unauthIntReplies.push(payload),
  });
  assert.equal(calls.length, 0);
  assert.equal(unauthIntReplies[0].ephemeral, true);

  // 3. Owner in #jarvis-chat -> routed to personal-jarvis with userScope 'owner'
  const ownerReplies = [];
  await onMessageCreate({
    id: 'm2',
    author: { id: 'owner-1', bot: false },
    guildId: 'g1',
    channel: { id: 'c1', name: 'jarvis-chat', sendTyping: async () => {} },
    content: 'Check my schedule',
    reply: async (text) => ownerReplies.push(text),
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].conversationId, 'personal-jarvis');
  assert.equal(calls[0].userScope, 'owner');
  assert.equal(calls[0].origin, 'discord');
  assert.equal(ownerReplies[0], 'Reply for personal-jarvis');

  // 4. Duplicate message ID -> ignored
  await onMessageCreate({
    id: 'm2',
    author: { id: 'owner-1', bot: false },
    guildId: 'g1',
    channel: { id: 'c1', name: 'jarvis-chat', sendTyping: async () => {} },
    content: 'Check my schedule',
    reply: async () => {},
  });
  assert.equal(calls.length, 1);

  // 5. Authorized friend -> routed to isolated discord-user-friend-2
  const friendEdits = [];
  await onInteractionCreate({
    id: 'i2',
    isChatInputCommand: () => true,
    commandName: 'jarvis',
    user: { id: 'friend-2' },
    options: { getString: () => 'Hello JARVIS' },
    deferReply: async () => {},
    editReply: async (text) => friendEdits.push(text),
    followUp: async () => {},
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].conversationId, 'discord-user-friend-2');
  assert.equal(calls[1].userScope, 'discord:friend-2');
  assert.equal(friendEdits[0], 'Reply for discord-user-friend-2');
});
