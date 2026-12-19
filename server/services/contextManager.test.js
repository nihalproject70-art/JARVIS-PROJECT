import test from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../config/firebase.js';
import { saveConversationTurn, getConversationMessages } from './conversationService.js';
import {
  getRecentContext,
  buildHybridContext,
  orchestrateContext,
  resolveRecentLimit,
} from './contextManager.js';

const silentLogger = { warn: () => {}, error: () => {}, log: () => {} };

async function deleteTestConversation(conversationId) {
  if (!conversationId) return;
  const convRef = db.collection('conversations').doc(conversationId);
  const messagesSnap = await convRef.collection('messages').get();
  if (!messagesSnap.empty) {
    const batch = db.batch();
    for (const doc of messagesSnap.docs) {
      batch.delete(doc.ref);
    }
    await batch.commit();
  }
  await convRef.delete();
}

test('resolveRecentLimit clamps values safely', () => {
  assert.equal(resolveRecentLimit(undefined), 12);
  assert.equal(resolveRecentLimit(5), 5);
  assert.equal(resolveRecentLimit(0), 1);
  assert.equal(resolveRecentLimit(500), 50);
});

test('getRecentContext formats user & assistant messages chronologically and respects limit', async () => {
  let capturedArgs = null;
  const mockFetch = async (convId, opts) => {
    capturedArgs = { convId, opts };
    return [
      { id: 'm1', role: 'user', content: 'Hello' },
      { id: 'm2', role: 'assistant', content: 'Hi there!' },
      { id: 'm3', role: 'user', content: 'What is my name?' },
    ];
  };

  const context = await getRecentContext('conv-123', {
    limit: 3,
    currentUserMessage: 'What is my name?',
    fetchMessages: mockFetch,
    logger: silentLogger,
  });

  assert.deepEqual(capturedArgs, { convId: 'conv-123', opts: { limit: 3 } });
  // Trailing duplicate user message matching currentUserMessage is excluded
  assert.deepEqual(context, [
    { role: 'user', parts: [{ text: 'Hello' }] },
    { role: 'model', parts: [{ text: 'Hi there!' }] },
  ]);
});

test('getRecentContext handles empty conversations and Firestore errors safely', async () => {
  const emptyCtx = await getRecentContext('conv-empty', {
    fetchMessages: async () => [],
    logger: silentLogger,
  });
  assert.deepEqual(emptyCtx, []);

  const invalidCtx = await getRecentContext(null, { logger: silentLogger });
  assert.deepEqual(invalidCtx, []);

  const errorCtx = await getRecentContext('conv-err', {
    fetchMessages: async () => {
      throw new Error('Simulated Firestore read failure');
    },
    logger: silentLogger,
  });
  assert.deepEqual(errorCtx, []);
});

test('buildHybridContext uses Firestore Recent Context and falls back to clientHistory safely', async () => {
  const fallback = await buildHybridContext({
    conversationId: 'conv-err',
    currentMessage: 'Follow up',
    clientHistory: [
      { role: 'user', text: 'First' },
      { role: 'jarvis', text: 'Reply' },
      { role: 'user', text: 'Follow up' },
    ],
    recentLimit: 10,
    fetchMessages: async () => {
      throw new Error('Firestore down');
    },
    retrieveRag: async () => [],
    logger: silentLogger,
  });

  assert.deepEqual(fallback, [
    { role: 'user', parts: [{ text: 'First' }] },
    { role: 'model', parts: [{ text: 'Reply' }] },
  ]);
});

test('Live Firestore Recent Context retrieves ordered messages, honors limit, and leaves history intact', async () => {
  let convId = null;
  try {
    const t1 = await saveConversationTurn({
      userMessage: 'My name is Nihal.',
      assistantReply: 'Nice to meet you, Nihal.',
      modelId: 'gemini-3.5-flash-lite',
    });
    convId = t1.conversationId;

    await saveConversationTurn({
      conversationId: convId,
      userMessage: 'What is 2 + 2?',
      assistantReply: '4.',
      modelId: 'gemini-3.5-flash-lite',
    });

    // Full 4 messages in chronological order
    const ctx4 = await buildHybridContext({
      conversationId: convId,
      currentMessage: 'What is my name?',
      recentLimit: 10,
      retrieveRag: async () => [],
      retrieveMemories: async () => [],
    });
    assert.deepEqual(ctx4, [
      { role: 'user', parts: [{ text: 'My name is Nihal.' }] },
      { role: 'model', parts: [{ text: 'Nice to meet you, Nihal.' }] },
      { role: 'user', parts: [{ text: 'What is 2 + 2?' }] },
      { role: 'model', parts: [{ text: '4.' }] },
    ]);

    // Limit = 2 returns only the 2 most recent messages in chronological order
    const ctx2 = await buildHybridContext({
      conversationId: convId,
      currentMessage: 'What is my name?',
      recentLimit: 2,
      retrieveRag: async () => [],
      retrieveMemories: async () => [],
    });
    assert.deepEqual(ctx2, [
      { role: 'user', parts: [{ text: 'What is 2 + 2?' }] },
      { role: 'model', parts: [{ text: '4.' }] },
    ]);

    // Existing Firestore history remains intact
    const stored = await getConversationMessages(convId, { limit: 10 });
    assert.equal(stored.length, 4);
  } finally {
    await deleteTestConversation(convId);
  }
});

test('Sequential Context Manager: general, follow-up, RAG, Long-Term Memory, multi-source, conflict & budget', async () => {
  let recentCalls = 0;
  let ragCalls = 0;
  let memoryCalls = 0;

  const resetCounters = () => {
    recentCalls = 0;
    ragCalls = 0;
    memoryCalls = 0;
  };

  // 1. General question -> skips unnecessary RAG & Long-Term Memory reads
  resetCounters();
  const general = await orchestrateContext({
    conversationId: 'conv-1',
    currentMessage: 'What is the capital of France?',
    fetchMessages: async () => { recentCalls += 1; return []; },
    retrieveRag: async () => { ragCalls += 1; return []; },
    retrieveMemories: async () => { memoryCalls += 1; return []; },
    logger: silentLogger,
  });
  assert.deepEqual(general.metadata.stepsExecuted, []);
  assert.equal(recentCalls, 0);
  assert.equal(ragCalls, 0);
  assert.equal(memoryCalls, 0);
  assert.deepEqual(general.history, []);

  // 2. Follow-up question answered by Recent Context -> stops after Step 1 (no RAG/Memory reads)
  resetCounters();
  const followUp = await orchestrateContext({
    conversationId: 'conv-1',
    currentMessage: 'Tell me more about it.',
    fetchMessages: async () => {
      recentCalls += 1;
      return [
        { id: '1', role: 'user', content: 'Explain Docker containers.' },
        { id: '2', role: 'assistant', content: 'Docker containers package apps with dependencies.' },
      ];
    },
    retrieveRag: async () => { ragCalls += 1; return []; },
    retrieveMemories: async () => { memoryCalls += 1; return []; },
    logger: silentLogger,
  });
  assert.deepEqual(followUp.metadata.stepsExecuted, ['recent_context']);
  assert.equal(recentCalls, 1);
  assert.equal(ragCalls, 0);
  assert.equal(memoryCalls, 0);
  assert.equal(followUp.history.length, 2);

  // 3. Question about older discussion -> Step 1 insufficient -> Step 2 RAG answers with high score -> skips Step 3
  resetCounters();
  const ragOnly = await orchestrateContext({
    conversationId: 'conv-1',
    currentMessage: 'What did we discuss earlier about Kubernetes ingress?',
    fetchMessages: async () => {
      recentCalls += 1;
      return [{ id: '1', role: 'user', content: 'Hello' }];
    },
    retrieveRag: async () => {
      ragCalls += 1;
      return [
        { conversationId: 'conv-old', messageId: 'm9', role: 'assistant', content: 'Kubernetes ingress uses NGINX.', score: 4.5 },
      ];
    },
    retrieveMemories: async () => { memoryCalls += 1; return []; },
    logger: silentLogger,
  });
  assert.deepEqual(ragOnly.metadata.stepsExecuted, ['recent_context', 'rag']);
  assert.equal(ragCalls, 1);
  assert.equal(memoryCalls, 0);
  assert.match(ragOnly.history[0].parts[0].text, /Past Conversation conv-old/);

  // 4. Personal preference/fact question -> executes Step 1 -> Step 2 -> Step 3 Long-Term Memory
  resetCounters();
  const memoryRes = await orchestrateContext({
    conversationId: 'conv-1',
    currentMessage: 'What is my favorite programming language?',
    fetchMessages: async () => { recentCalls += 1; return []; },
    retrieveRag: async () => { ragCalls += 1; return []; },
    retrieveMemories: async () => {
      memoryCalls += 1;
      return [{ id: 'mem-1', category: 'preference', importance: 'high', content: 'User prefers TypeScript.' }];
    },
    logger: silentLogger,
  });
  assert.deepEqual(memoryRes.metadata.stepsExecuted, ['recent_context', 'rag', 'long_term_memory']);
  assert.match(memoryRes.history[0].parts[0].text, /Long-Term User Memory/);
  assert.match(memoryRes.history[0].parts[0].text, /User prefers TypeScript/);

  // 5. Multi-source complex question + deduplication + conflict-handling instruction + token budget
  resetCounters();
  const complex = await orchestrateContext({
    conversationId: 'conv-1',
    currentMessage: 'Remember my earlier project goal and tell me what we decided.',
    maxContextChars: 600,
    fetchMessages: async () => {
      recentCalls += 1;
      return [
        { id: 'r1', role: 'user', content: 'Let us review the deployment plan.' },
        { id: 'r2', role: 'assistant', content: 'Sure, we are targeting AWS.' },
      ];
    },
    retrieveRag: async () => {
      ragCalls += 1;
      return [
        { conversationId: 'conv-old', messageId: 'm1', role: 'assistant', content: 'Sure, we are targeting AWS.', score: 2.0 }, // duplicate of recent
        { conversationId: 'conv-old', messageId: 'm2', role: 'user', content: 'Project Aurora uses Go.', score: 3.5 },
      ];
    },
    retrieveMemories: async () => {
      memoryCalls += 1;
      return [
        { id: 'mem-2', category: 'project', importance: 'high', content: 'User is building Project Aurora in Rust.' },
      ];
    },
    logger: silentLogger,
  });
  assert.equal(complex.metadata.memoryCount, 1);
  assert.equal(complex.metadata.ragCount, 1); // duplicate 'Sure, we are targeting AWS.' removed
  assert.match(complex.history[0].parts[0].text, /if conflicting or ambiguous, state uncertainty/);
  assert.ok(complex.metadata.estimatedChars <= 900);

  // 6. No relevant information exists anywhere -> returns empty history safely
  resetCounters();
  const noneFound = await orchestrateContext({
    conversationId: 'conv-1',
    currentMessage: 'Remember my underwater basket weaving certificate?',
    fetchMessages: async () => [],
    retrieveRag: async () => [],
    retrieveMemories: async () => [],
    logger: silentLogger,
  });
  assert.deepEqual(noneFound.history, []);
});
