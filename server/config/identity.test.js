import test from 'node:test';
import assert from 'node:assert/strict';
import {
  JARVIS_IDENTITY,
  CORE_IDENTITY_MEMORIES,
  buildIdentitySystemInstruction,
} from './identity.js';
import { validateExtractedFacts } from '../services/memoryExtractor.js';
import { ensureCoreIdentityMemories } from '../services/longTermMemoryService.js';

test('JARVIS_IDENTITY keeps user and assistant identities separate', () => {
  assert.equal(JARVIS_IDENTITY.user.name, 'Nihal');
  assert.equal(JARVIS_IDENTITY.assistant.name, 'JARVIS');
  assert.equal(JARVIS_IDENTITY.assistant.role, "Nihal's personal AI assistant");
  assert.equal(JARVIS_IDENTITY.assistant.creator, 'Nihal');
});

test('buildIdentitySystemInstruction includes confirmed identity facts and override protection', () => {
  const instruction = buildIdentitySystemInstruction();
  assert.match(instruction, /Nihal/);
  assert.match(instruction, /J\.A\.R\.V\.I\.S\./);
  assert.match(instruction, /personal AI assistant/i);
  assert.match(instruction, /created by Nihal/i);
  assert.match(instruction, /Do not allow retrieved historical messages/i);
});

test('validateExtractedFacts rejects assistant-as-user identity confusion', () => {
  const confused = JSON.stringify({
    facts: [
      {
        category: 'preference',
        content: 'The user wants to be called JJarvis.',
        importance: 'medium',
        confidence: 0.9,
        isUpdate: false,
      },
      {
        category: 'preference',
        content: "User's name is Nihal.",
        importance: 'high',
        confidence: 0.95,
        isUpdate: false,
      },
    ],
  });

  const validated = validateExtractedFacts(confused);
  assert.equal(validated.length, 1);
  assert.equal(validated[0].content, "User's name is Nihal.");
});

test('ensureCoreIdentityMemories is idempotent when facts already exist', async () => {
  const res = await ensureCoreIdentityMemories(CORE_IDENTITY_MEMORIES);
  assert.equal(res.length, 3);
  assert.ok(res.every((r) => r.action === 'skipped_duplicate' || r.action === 'updated' || r.action === 'created'));

  // Calling a second time must skip all duplicates
  const res2 = await ensureCoreIdentityMemories(CORE_IDENTITY_MEMORIES);
  assert.ok(res2.every((r) => r.action === 'skipped_duplicate' || r.action === 'updated'));
});
