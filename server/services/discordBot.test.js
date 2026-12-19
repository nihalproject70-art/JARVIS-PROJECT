import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDiscordConversationId,
  extractDiscordPrompt,
  splitDiscordMessage,
  startDiscordBot,
} from './discordBot.js';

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

test('extractDiscordPrompt extracts DMs, @mentions, and !jarvis prefix', () => {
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
