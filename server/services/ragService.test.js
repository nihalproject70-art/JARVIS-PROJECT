import test from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../config/firebase.js';
import { saveConversationTurn, getConversationMessages } from './conversationService.js';
import {
  extractKeywords,
  scoreMessageRelevance,
  retrieveRelevantHistory,
} from './ragService.js';
import { buildHybridContext } from './contextManager.js';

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

test('extractKeywords handles English, Tamil, and stopword filtering', () => {
  assert.deepEqual(extractKeywords('What is my favorite programming language?'), [
    'favorite',
    'programming',
    'language',
  ]);
  assert.deepEqual(extractKeywords('தமிழ் இலக்கியம் பற்றி'), [
    'தமிழ்',
    'இலக்கியம்',
    'பற்றி',
  ]);
  assert.deepEqual(extractKeywords('hi'), []);
});

test('scoreMessageRelevance scores relevant messages higher and excludes irrelevant ones', () => {
  const keywords = extractKeywords('deployed docker kubernetes cluster');
  const high = scoreMessageRelevance('We deployed the Docker Kubernetes cluster yesterday.', keywords, 'deployed docker kubernetes cluster');
  const low = scoreMessageRelevance('We talked about Docker earlier.', keywords, 'deployed docker kubernetes cluster');
  const none = scoreMessageRelevance('The weather is sunny today.', keywords, 'deployed docker kubernetes cluster');

  assert.ok(high > low);
  assert.ok(low > 0);
  assert.equal(none, 0);
});

test('retrieveRelevantHistory ranks, deduplicates, limits, excludes active conversation, and handles errors', async () => {
  const mockCandidates = [
    { conversationId: 'conv-active', messageId: 'm0', role: 'user', content: 'Kubernetes deployment checklist', timestampMs: 5000 },
    { conversationId: 'conv-old-1', messageId: 'm1', role: 'user', content: 'How do we configure Kubernetes ingress?', timestampMs: 1000 },
    { conversationId: 'conv-old-1', messageId: 'm2', role: 'assistant', content: 'Kubernetes ingress uses NGINX with TLS certificates.', timestampMs: 2000 },
    { conversationId: 'conv-old-2', messageId: 'm3', role: 'assistant', content: 'Kubernetes ingress uses NGINX with TLS certificates.', timestampMs: 3000 }, // duplicate content
    { conversationId: 'conv-old-2', messageId: 'm4', role: 'user', content: 'I bought groceries today.', timestampMs: 4000 }, // irrelevant
  ];

  const results = await retrieveRelevantHistory('Kubernetes ingress TLS', {
    excludeConversationId: 'conv-active',
    limit: 2,
    fetchCandidateMessages: async () => mockCandidates,
    logger: silentLogger,
  });

  assert.equal(results.length, 2);
  // Higher keyword coverage (m2/m3 matches kubernetes, ingress, tls) ranks above m1
  assert.equal(results[0].role, 'assistant');
  assert.equal(results[0].conversationId, 'conv-old-2');
  assert.equal(results[1].conversationId, 'conv-old-1');
  assert.equal(results[1].messageId, 'm1');
  // Active conversation and irrelevant messages excluded
  assert.ok(results.every((r) => r.conversationId !== 'conv-active'));
  assert.ok(results.every((r) => !r.content.includes('groceries')));

  // Empty & error handling
  const empty = await retrieveRelevantHistory('obscuretopicxyz', {
    fetchCandidateMessages: async () => mockCandidates,
    logger: silentLogger,
  });
  assert.deepEqual(empty, []);

  const errored = await retrieveRelevantHistory('Kubernetes ingress', {
    fetchCandidateMessages: async () => {
      throw new Error('Simulated Firestore error');
    },
    logger: silentLogger,
  });
  assert.deepEqual(errored, []);
});

test('Live Firestore RAG retrieval + Hybrid Context integration', async () => {
  const runTag = `rag_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  let oldConvId = null;
  let activeConvId = null;

  try {
    const oldTurn = await saveConversationTurn({
      userMessage: `My secret project codename is Aurora${runTag}.`,
      assistantReply: `Noted, sir. Aurora${runTag} is stored in our records.`,
      modelId: 'gemini-3.5-flash-lite',
    });
    oldConvId = oldTurn.conversationId;

    const activeTurn = await saveConversationTurn({
      userMessage: 'Good evening JARVIS.',
      assistantReply: 'Good evening, sir.',
      modelId: 'gemini-3.5-flash-lite',
    });
    activeConvId = activeTurn.conversationId;

    const ragResults = await retrieveRelevantHistory(`What is my Aurora${runTag} codename?`, {
      excludeConversationId: activeConvId,
      limit: 3,
      maxConversations: 10,
    });

    assert.ok(ragResults.length >= 1);
    assert.ok(ragResults.some((r) => r.conversationId === oldConvId && r.content.includes(`Aurora${runTag}`)));
    assert.ok(ragResults.every((r) => r.conversationId !== activeConvId));

    const hybrid = await buildHybridContext({
      conversationId: activeConvId,
      currentMessage: `What is my Aurora${runTag} codename?`,
      recentLimit: 10,
      ragLimit: 3,
    });

    // RAG turns come first and are clearly labeled, followed by Recent Context
    assert.match(hybrid[0].parts[0].text, /Retrieved Historical Context from Past Conversations/);
    assert.match(hybrid[0].parts[0].text, new RegExp(oldConvId));
    assert.equal(hybrid[1].role, 'model');
    assert.equal(hybrid[2].parts[0].text, 'Good evening JARVIS.');
    assert.equal(hybrid[3].parts[0].text, 'Good evening, sir.');

    // Current user message is NOT duplicated inside hybrid history
    assert.ok(hybrid.every((t) => t.parts[0].text !== `What is my Aurora${runTag} codename?`));

    // Original Firestore conversation remains intact
    const oldMsgs = await getConversationMessages(oldConvId, { limit: 10 });
    assert.equal(oldMsgs.length, 2);
  } finally {
    await deleteTestConversation(oldConvId);
    await deleteTestConversation(activeConvId);
  }
});
