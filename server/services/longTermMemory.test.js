import test from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../config/firebase.js';
import {
  MEMORY_COLLECTION,
  listMemories,
  updateMemory,
  deleteMemory,
  upsertExtractedMemory,
} from './longTermMemoryService.js';
import {
  isCandidateForExtraction,
  validateExtractedFacts,
  extractAndStoreMemories,
} from './memoryExtractor.js';
import { retrieveRelevantMemories } from './memoryRetrievalService.js';
import { buildHybridContext } from './contextManager.js';

const silentLogger = { warn: () => {}, error: () => {}, log: () => {} };

test('1. Stable fact extraction validation & temporary/sensitive info rejection', async () => {
  // Greetings & short messages skipped before calling Gemini
  assert.equal(isCandidateForExtraction('Hi'), false);
  assert.equal(isCandidateForExtraction('Good morning!'), false);
  assert.equal(isCandidateForExtraction('I am learning Rust and building an AI assistant.'), true);

  // Valid structured JSON extraction
  const validJson = JSON.stringify({
    facts: [
      {
        category: 'learning_interest',
        content: 'User is learning Rust and WebAssembly.',
        importance: 'high',
        confidence: 0.92,
        isUpdate: false,
      },
      {
        // Uncertain confidence (< 0.7) should be rejected
        category: 'preference',
        content: 'User might like dark mode.',
        importance: 'low',
        confidence: 0.45,
        isUpdate: false,
      },
      {
        // Sensitive credential should be rejected
        category: 'other',
        content: 'User password is password12345.',
        importance: 'high',
        confidence: 0.99,
        isUpdate: false,
      },
    ],
  });

  const validated = validateExtractedFacts(validJson);
  assert.equal(validated.length, 1);
  assert.equal(validated[0].category, 'learning_interest');
  assert.equal(validated[0].content, 'User is learning Rust and WebAssembly.');

  // Malformed raw output rejected safely
  assert.deepEqual(validateExtractedFacts('not json at all'), []);
});

test('2. Duplicate detection, safe updates, and uncertain conflict protection', async () => {
  const store = [
    {
      id: 'mem-1',
      category: 'career_goal',
      content: 'User wants to become a backend systems engineer.',
      importance: 'high',
      sourceConversationId: 'conv-orig',
    },
  ];

  let createdCount = 0;
  let updatedPatch = null;

  const mockDeps = {
    existingMemories: store,
    createFn: async (input) => {
      createdCount += 1;
      return { id: `mem-${createdCount + 1}`, ...input };
    },
    updateFn: async (id, patch) => {
      updatedPatch = { id, patch };
      return { id, ...patch };
    },
  };

  // Exact duplicate -> skipped
  const dupRes = await upsertExtractedMemory(
    {
      category: 'career_goal',
      content: 'User wants to become a backend systems engineer.',
      importance: 'high',
      confidence: 0.95,
    },
    { sourceConversationId: 'conv-new', ...mockDeps }
  );
  assert.equal(dupRes.action, 'skipped_duplicate');
  assert.equal(createdCount, 0);

  // Uncertain conflict (confidence 0.72, isUpdate false) -> does NOT overwrite
  const uncertainRes = await upsertExtractedMemory(
    {
      category: 'career_goal',
      content: 'User wants to become a backend cloud engineer.',
      importance: 'high',
      confidence: 0.72,
      isUpdate: false,
    },
    { sourceConversationId: 'conv-new', ...mockDeps }
  );
  assert.equal(uncertainRes.action, 'skipped_uncertain_conflict');
  assert.equal(updatedPatch, null);

  // Clear update -> updates existing memory while preserving original sourceConversationId
  const updateRes = await upsertExtractedMemory(
    {
      category: 'career_goal',
      content: 'User wants to become a backend distributed systems engineer.',
      importance: 'high',
      confidence: 0.9,
      isUpdate: true,
    },
    { sourceConversationId: 'conv-new', ...mockDeps }
  );
  assert.equal(updateRes.action, 'updated');
  assert.equal(updatedPatch.id, 'mem-1');
  assert.equal(updatedPatch.patch.sourceConversationId, undefined);
});

test('3. Memory retrieval selects only relevant facts and handles errors safely', async () => {
  const mockMemories = [
    { id: 'm1', category: 'learning_interest', content: 'User is learning Rust.', importance: 'high' },
    { id: 'm2', category: 'preference', content: 'User prefers concise TypeScript examples.', importance: 'medium' },
  ];

  const relevant = await retrieveRelevantMemories('Can you give me a Rust tutorial?', {
    limit: 5,
    fetchMemories: async () => mockMemories,
    logger: silentLogger,
  });
  assert.equal(relevant.length, 1);
  assert.equal(relevant[0].id, 'm1');

  const irrelevant = await retrieveRelevantMemories('What is the weather in Tokyo?', {
    limit: 5,
    fetchMemories: async () => mockMemories,
    logger: silentLogger,
  });
  assert.deepEqual(irrelevant, []);

  const errored = await retrieveRelevantMemories('Rust tutorial', {
    fetchMemories: async () => {
      throw new Error('Firestore error');
    },
    logger: silentLogger,
  });
  assert.deepEqual(errored, []);
});

test('4. Live Firestore Long-Term Memory CRUD, extraction pipeline, and Hybrid Context integration', async () => {
  const createdIds = [];
  try {
    // Extract & store via mocked Gemini JSON response into live Firestore
    const extraction = await extractAndStoreMemories({
      message: 'I am building a distributed telemetry platform in Go.',
      conversationId: 'conv-test-ltm',
      extractJson: async () =>
        JSON.stringify({
          facts: [
            {
              category: 'project',
              content: 'User is building a distributed telemetry platform in Go.',
              importance: 'high',
              confidence: 0.94,
              isUpdate: false,
            },
          ],
        }),
      logger: silentLogger,
    });

    assert.equal(extraction.extractedCount, 1);
    assert.equal(extraction.results[0].action, 'created');
    const memId = extraction.results[0].id;
    createdIds.push(memId);

    // Read from Firestore
    const listed = await listMemories({ limit: 50 });
    const found = listed.find((m) => m.id === memId);
    assert.ok(found);
    assert.equal(found.category, 'project');
    assert.equal(found.sourceConversationId, 'conv-test-ltm');
    assert.ok(found.createdAt);
    assert.ok(found.updatedAt);

    // Update in Firestore
    const updated = await updateMemory(memId, {
      content: 'User is building a distributed telemetry platform in Go and Rust.',
    });
    assert.equal(updated.content, 'User is building a distributed telemetry platform in Go and Rust.');

    // Retrieve relevant memory from live Firestore
    const retrieved = await retrieveRelevantMemories('How should I structure my telemetry platform in Go?', {
      limit: 5,
    });
    assert.ok(retrieved.some((m) => m.id === memId));

    // Verify Hybrid Context includes Long-Term Memory without breaking Recent Context / RAG
    const hybrid = await buildHybridContext({
      conversationId: null,
      currentMessage: 'How should I structure my telemetry platform in Go?',
      fetchMessages: async () => [],
      retrieveRag: async () => [],
      logger: silentLogger,
    });
    assert.ok(hybrid.length >= 2);
    assert.match(hybrid[0].parts[0].text, /Long-Term User Memory/);
    assert.match(hybrid[0].parts[0].text, /telemetry platform in Go and Rust/);

    // Delete in Firestore
    const del = await deleteMemory(memId);
    assert.equal(del.deleted, true);
    createdIds.length = 0;

    const afterDelete = await listMemories({ limit: 50 });
    assert.equal(afterDelete.some((m) => m.id === memId), false);
  } finally {
    for (const id of createdIds) {
      await db.collection(MEMORY_COLLECTION).doc(id).delete().catch(() => {});
    }
  }
});
