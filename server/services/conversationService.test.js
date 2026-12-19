import test from 'node:test';
import assert from 'node:assert/strict';
import { Timestamp } from 'firebase-admin/firestore';
import { db } from '../config/firebase.js';
import {
  createConversation,
  saveConversationTurn,
  getConversationMessages,
  getLatestConversationMessages,
  buildConversationTitle,
  isValidConversationId,
} from './conversationService.js';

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

test('buildConversationTitle & isValidConversationId helpers', () => {
  assert.equal(buildConversationTitle('  Hello   JARVIS  '), 'Hello JARVIS');
  assert.equal(buildConversationTitle(''), 'New Conversation');
  assert.ok(buildConversationTitle('a'.repeat(100)).length <= 60);

  assert.equal(isValidConversationId('abc-123'), true);
  assert.equal(isValidConversationId(''), false);
  assert.equal(isValidConversationId('bad/id'), false);
  assert.equal(isValidConversationId(null), false);
});

test('Firestore conversation lifecycle: save, reuse ID, modelId, bounded load, no duplicates', async () => {
  let createdConvId = null;

  try {
    // 1. First turn without conversationId -> generates ID and creates conversation + 2 messages
    const turn1 = await saveConversationTurn({
      userMessage: 'Hello JARVIS, what is the status?',
      assistantReply: 'All systems are operational.',
      modelId: 'gemini-3.5-flash-lite',
    });

    createdConvId = turn1.conversationId;
    assert.ok(createdConvId && typeof createdConvId === 'string');
    assert.ok(turn1.userMessageId);
    assert.ok(turn1.assistantMessageId);
    assert.notEqual(turn1.userMessageId, turn1.assistantMessageId);

    // Verify conversation document fields
    const convSnap1 = await db.collection('conversations').doc(createdConvId).get();
    assert.equal(convSnap1.exists, true);
    const convData1 = convSnap1.data();
    assert.equal(convData1.title, 'Hello JARVIS, what is the status?');
    assert.ok(convData1.createdAt instanceof Timestamp);
    assert.ok(convData1.updatedAt instanceof Timestamp);

    // 2. Second turn reusing the same conversationId -> updates updatedAt, preserves createdAt
    const turn2 = await saveConversationTurn({
      conversationId: createdConvId,
      userMessage: 'Run diagnostics.',
      assistantReply: 'Diagnostics complete.',
      modelId: 'gemini-3.1-flash-lite',
    });

    assert.equal(turn2.conversationId, createdConvId);

    const convSnap2 = await db.collection('conversations').doc(createdConvId).get();
    const convData2 = convSnap2.data();
    assert.equal(convData2.createdAt.toMillis(), convData1.createdAt.toMillis());
    assert.ok(convData2.updatedAt.toMillis() >= convData1.updatedAt.toMillis());
    assert.equal(convData2.title, convData1.title);

    // 3. Verify all 4 messages stored under conversations/{conversationId}/messages/{messageId}
    const allMessages = await getConversationMessages(createdConvId, { limit: 50 });
    assert.equal(allMessages.length, 4);

    // Check roles, contents, timestamps, and modelId
    assert.equal(allMessages[0].role, 'user');
    assert.equal(allMessages[0].content, 'Hello JARVIS, what is the status?');
    assert.ok(allMessages[0].timestamp);
    assert.equal(allMessages[0].modelId, undefined);

    assert.equal(allMessages[1].role, 'assistant');
    assert.equal(allMessages[1].content, 'All systems are operational.');
    assert.equal(allMessages[1].modelId, 'gemini-3.5-flash-lite');

    assert.equal(allMessages[2].role, 'user');
    assert.equal(allMessages[2].content, 'Run diagnostics.');

    assert.equal(allMessages[3].role, 'assistant');
    assert.equal(allMessages[3].content, 'Diagnostics complete.');
    assert.equal(allMessages[3].modelId, 'gemini-3.1-flash-lite');

    // 4. Verify bounded query limit returns only the N most recent messages in chronological order
    const recentTwo = await getConversationMessages(createdConvId, { limit: 2 });
    assert.equal(recentTwo.length, 2);
    assert.equal(recentTwo[0].content, 'Run diagnostics.');
    assert.equal(recentTwo[1].content, 'Diagnostics complete.');

    // 5. Verify no duplicate message IDs
    const uniqueIds = new Set(allMessages.map((m) => m.id));
    assert.equal(uniqueIds.size, 4);

    // 6. Verify getLatestConversationMessages returns a valid latest conversation & chronological messages
    const latest = await getLatestConversationMessages({ limit: 50 });
    assert.ok(isValidConversationId(latest.conversationId));
    assert.ok(Array.isArray(latest.messages));
    if (latest.conversationId === createdConvId) {
      assert.equal(latest.messages.length, 4);
      assert.equal(latest.messages[0].content, 'Hello JARVIS, what is the status?');
      assert.equal(latest.messages[3].content, 'Diagnostics complete.');
    }
  } finally {
    await deleteTestConversation(createdConvId);
  }
});

test('createConversation creates distinct conversation IDs for fresh sessions and preserves existing conversations', async () => {
  let session1Id = null;
  let session2Id = null;
  try {
    const s1 = await createConversation();
    session1Id = s1.conversationId;
    assert.ok(isValidConversationId(session1Id));

    await saveConversationTurn({
      conversationId: session1Id,
      userMessage: 'Session 1 msg 1',
      assistantReply: 'Session 1 reply 1',
      modelId: 'gemini-3.5-flash-lite',
    });
    await saveConversationTurn({
      conversationId: session1Id,
      userMessage: 'Session 1 msg 2',
      assistantReply: 'Session 1 reply 2',
      modelId: 'gemini-3.5-flash-lite',
    });

    // Simulate closing and reopening in a fresh session
    const s2 = await createConversation();
    session2Id = s2.conversationId;
    assert.ok(isValidConversationId(session2Id));
    assert.notEqual(session2Id, session1Id);

    // Session 1 messages remain intact in Firestore
    const s1Messages = await getConversationMessages(session1Id, { limit: 50 });
    assert.equal(s1Messages.length, 4);
  } finally {
    await deleteTestConversation(session1Id);
    await deleteTestConversation(session2Id);
  }
});
