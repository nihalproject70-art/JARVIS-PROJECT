import test from 'node:test';
import assert from 'node:assert/strict';
import { db } from './config/firebase.js';
import { ModelRegistry } from './config/modelRegistry.js';
import { ModelManager } from './services/modelManager.js';
import { ModelFailover } from './services/modelFailover.js';
import {
  createConversation,
  saveConversationTurn,
  getConversationMessages,
} from './services/conversationService.js';
import { buildHybridContext, orchestrateContext } from './services/contextManager.js';
import {
  MEMORY_COLLECTION,
  listMemories,
  deleteMemory,
} from './services/longTermMemoryService.js';
import { extractAndStoreMemories } from './services/memoryExtractor.js';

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

test('End-to-End Integration: Conversation -> Context Manager (Recent + RAG + LTM) -> Failover -> Firestore', async () => {
  const runTag = `int_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const createdConvIds = [];
  const createdMemoryIds = [];

  try {
    // 1. Create an older conversation and save a fact via RAG-searchable messages
    const oldConv = await createConversation();
    createdConvIds.push(oldConv.conversationId);
    await saveConversationTurn({
      conversationId: oldConv.conversationId,
      userMessage: `Our telemetry${runTag} microservice uses Kafka and ClickHouse.`,
      assistantReply: `Noted. Kafka and ClickHouse are configured for telemetry${runTag}.`,
      modelId: 'gemini-3.5-flash-lite',
    });

    // 2. Store a durable Long-Term Memory fact
    const ltm = await extractAndStoreMemories({
      message: `My preferred backend${runTag} language is Rust.`,
      conversationId: oldConv.conversationId,
      extractJson: async () =>
        JSON.stringify({
          facts: [
            {
              category: 'preference',
              content: `User prefers Rust as their primary backend${runTag} language.`,
              importance: 'high',
              confidence: 0.95,
              isUpdate: false,
            },
          ],
        }),
      logger: silentLogger,
    });
    assert.equal(ltm.extractedCount, 1);
    createdMemoryIds.push(ltm.results[0].id);

    // 3. Start a new fresh session conversation
    const activeConv = await createConversation();
    createdConvIds.push(activeConv.conversationId);

    // Turn 1: Ambiguous/general follow-up setup
    await saveConversationTurn({
      conversationId: activeConv.conversationId,
      userMessage: 'Explain Docker containers briefly.',
      assistantReply: 'Docker containers package an app and its dependencies.',
      modelId: 'gemini-3.5-flash-lite',
    });

    // Test ambiguous reference ("it") -> Recent Context handles it without RAG/LTM
    const followUp = await orchestrateContext({
      conversationId: activeConv.conversationId,
      currentMessage: 'How does it isolate processes?',
      logger: silentLogger,
    });
    assert.deepEqual(followUp.metadata.stepsExecuted, ['recent_context']);
    assert.equal(followUp.history.length, 2);

    // Test multi-source (LTM + RAG + Recent) + mocked P1 429 -> P2 failover
    const query = `Remember my preferred backend${runTag} language and what we used for telemetry${runTag} earlier.`;
    const hybridHistory = await buildHybridContext({
      conversationId: activeConv.conversationId,
      currentMessage: query,
      logger: silentLogger,
    });

    assert.ok(hybridHistory.some((t) => /Long-Term User Memory/.test(t.parts[0].text)));
    assert.ok(hybridHistory.some((t) => new RegExp(`Kafka and ClickHouse.*${runTag}`).test(t.parts[0].text)));

    const failover = new ModelFailover({
      modelManager: new ModelManager(new ModelRegistry()),
      logger: silentLogger,
      executeModel: async (model, ctx) => {
        assert.ok(ctx.history.length >= 4);
        if (model.modelId === 'gemini-3.5-flash-lite') {
          const err = new Error('Quota exceeded');
          err.status = 429;
          throw err;
        }
        return 'You prefer Rust, and telemetry uses Kafka and ClickHouse.';
      },
    });

    const aiResult = await failover.execute({
      message: query,
      history: hybridHistory,
    });

    assert.equal(aiResult.model.modelId, 'gemini-3.1-flash-lite');
    assert.equal(aiResult.notification, 'P1 quota exceeded. Switching to Gemini 3.1 Flash Lite.');

    // Save turn with actual responding modelId (only 1 user + 1 assistant message, no duplicate)
    await saveConversationTurn({
      conversationId: activeConv.conversationId,
      userMessage: query,
      assistantReply: aiResult.reply,
      modelId: aiResult.model.modelId,
    });

    const restored = await getConversationMessages(activeConv.conversationId, { limit: 50 });
    assert.equal(restored.length, 4);
    assert.equal(restored[3].modelId, 'gemini-3.1-flash-lite');

    // Verify LTM CRUD cleanup
    for (const memId of createdMemoryIds) {
      await deleteMemory(memId);
    }
    const remainingMems = await listMemories({ limit: 50 });
    for (const memId of createdMemoryIds) {
      assert.equal(remainingMems.some((m) => m.id === memId), false);
    }
    createdMemoryIds.length = 0;
  } finally {
    for (const id of createdConvIds) {
      await deleteTestConversation(id);
    }
    for (const memId of createdMemoryIds) {
      await db.collection(MEMORY_COLLECTION).doc(memId).delete().catch(() => {});
    }
  }
});
