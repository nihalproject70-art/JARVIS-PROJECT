import test from 'node:test';
import assert from 'node:assert/strict';
import { retrieveRelevantHistory } from './ragService.js';
import { retrieveRelevantMemories } from './memoryRetrievalService.js';
import { orchestrateContext } from './contextManager.js';
import { withConversationLock } from './chatPipeline.js';

const silentLogger = { log: () => {}, warn: () => {}, error: () => {} };

test('RAG isolates friend userScope from owner personal-jarvis and legacy conversations', async () => {
  const mixedCandidates = [
    {
      conversationId: 'personal-jarvis',
      userScope: 'owner',
      messageId: 'm-owner-1',
      role: 'user',
      content: 'My secret project codename is Phoenix',
      timestampMs: 1000,
    },
    {
      conversationId: 'legacy-conv-1',
      messageId: 'm-legacy-1',
      role: 'user',
      content: 'Phoenix deployment checklist for Nihal',
      timestampMs: 2000,
    },
    {
      conversationId: 'discord-user-friend2',
      userScope: 'discord:friend2',
      messageId: 'm-friend-1',
      role: 'user',
      content: 'Friend Phoenix gaming server setup',
      timestampMs: 3000,
    },
  ];

  // Friend queries "Phoenix" -> MUST only see discord:friend2, NEVER owner/legacy
  const friendResults = await retrieveRelevantHistory('Tell me about Phoenix', {
    excludeConversationId: 'discord-user-friend2',
    excludeMessageIds: ['m-recent-friend'],
    userScope: 'discord:friend2',
    fetchCandidateMessages: async () => mixedCandidates,
    logger: silentLogger,
  });

  assert.equal(friendResults.length, 1);
  assert.equal(friendResults[0].conversationId, 'discord-user-friend2');
  assert.equal(friendResults[0].messageId, 'm-friend-1');

  // Owner queries "Phoenix" with excludeMessageIds -> sees older owner messages, NEVER friend's
  const ownerResults = await retrieveRelevantHistory('Tell me about Phoenix', {
    excludeConversationId: 'personal-jarvis',
    excludeMessageIds: ['m-recent-1'],
    userScope: 'owner',
    fetchCandidateMessages: async () => mixedCandidates,
    logger: silentLogger,
  });

  assert.equal(ownerResults.length, 2);
  assert.ok(ownerResults.every((r) => r.conversationId !== 'discord-user-friend2'));
});

test('Long-Term Memory retrieval passes userScope and isolates friend memories', async () => {
  const seenScopes = [];
  const results = await retrieveRelevantMemories('What is my favorite project?', {
    userScope: 'discord:friend2',
    fetchMemories: async ({ userScope }) => {
      seenScopes.push(userScope);
      return userScope === 'discord:friend2'
        ? [{ id: 'f1', category: 'project', content: 'Friend favorite project is ChessBot', importance: 'high' }]
        : [{ id: 'o1', category: 'project', content: 'Nihal favorite project is JARVIS', importance: 'high' }];
    },
    logger: silentLogger,
  });

  assert.deepEqual(seenScopes, ['discord:friend2']);
  assert.equal(results.length, 1);
  assert.equal(results[0].id, 'f1');
});

test('orchestrateContext passes excludeMessageIds and userScope to RAG and LTM', async () => {
  let capturedRagOpts = null;
  let capturedMemOpts = null;

  await orchestrateContext({
    conversationId: 'personal-jarvis',
    currentMessage: 'What did we discuss earlier about my Phoenix project?',
    userScope: 'owner',
    fetchMessages: async () => [
      { id: 'recent-1', role: 'user', content: 'Hello JARVIS' },
      { id: 'recent-2', role: 'assistant', content: 'Hello Nihal' },
    ],
    retrieveRag: async (_q, opts) => {
      capturedRagOpts = opts;
      return [];
    },
    retrieveMemories: async (_q, opts) => {
      capturedMemOpts = opts;
      return [];
    },
    logger: silentLogger,
  });

  assert.deepEqual(capturedRagOpts.excludeMessageIds, ['recent-1', 'recent-2']);
  assert.equal(capturedRagOpts.userScope, 'owner');
  assert.equal(capturedMemOpts.userScope, 'owner');
});

test('orchestrateContext runs RAG and Long-Term Memory in parallel for personal/complex queries and records timings', async () => {
  const events = [];
  const res = await orchestrateContext({
    conversationId: 'personal-jarvis',
    currentMessage: 'What is my favorite project we discussed earlier?',
    userScope: 'owner',
    fetchMessages: async () => [],
    retrieveRag: async () => {
      events.push('rag-start');
      await new Promise((r) => setTimeout(r, 20));
      events.push('rag-end');
      return [];
    },
    retrieveMemories: async () => {
      events.push('mem-start');
      await new Promise((r) => setTimeout(r, 20));
      events.push('mem-end');
      return [];
    },
    logger: silentLogger,
  });

  // Both started before either finished (parallel execution)
  assert.deepEqual(events.slice(0, 2), ['rag-start', 'mem-start']);
  assert.equal(typeof res.metadata.timings.recentMs, 'number');
  assert.equal(typeof res.metadata.timings.ragMs, 'number');
  assert.equal(typeof res.metadata.timings.memoryMs, 'number');
  assert.equal(typeof res.metadata.timings.totalMs, 'number');
});

test('withConversationLock serializes concurrent turns for the same conversationId', async () => {
  const order = [];
  const p1 = withConversationLock('personal-jarvis', async () => {
    order.push('start-1');
    await new Promise((r) => setTimeout(r, 25));
    order.push('end-1');
    return 1;
  });
  const p2 = withConversationLock('personal-jarvis', async () => {
    order.push('start-2');
    order.push('end-2');
    return 2;
  });

  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1, 1);
  assert.equal(r2, 2);
  assert.deepEqual(order, ['start-1', 'end-1', 'start-2', 'end-2']);
});
