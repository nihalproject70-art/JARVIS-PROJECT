/**
 * J.A.R.V.I.S. – Structured Gemini Response Tests  (server/services/geminiResponse.test.js)
 *
 * Run with:  node server/services/geminiResponse.test.js
 */

import assert from 'node:assert/strict';
import { normalizeGeminiResponse } from './geminiResponse.js';

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓  ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗  ${name}`);
    console.error(`     ${err.message}`);
    failed++;
  }
}

console.log('\n── Structured Gemini Response Tests ─────────────────────────────\n');

// 1. Text-only response (@google/genai & @google/generative-ai)
test('Text-only response normalizes cleanly for @google/genai', () => {
  const raw = {
    candidates: [
      {
        content: { role: 'model', parts: [{ text: 'Hello, Nihal.' }] },
        finishReason: 'STOP',
      },
    ],
    get text() { return 'Hello, Nihal.'; },
    get functionCalls() { return undefined; },
  };

  const res = normalizeGeminiResponse(raw, 'genai');
  assert.equal(res.text, 'Hello, Nihal.');
  assert.deepEqual(res.functionCalls, []);
  assert.deepEqual(res.candidateContent, {
    role: 'model',
    parts: [{ text: 'Hello, Nihal.' }],
  });
  assert.equal(res.finishReason, 'STOP');
});

test('Text-only response normalizes cleanly for @google/generative-ai', () => {
  const raw = {
    response: {
      candidates: [
        {
          content: { parts: [{ text: 'Fallback hello.' }] }, // omits role as in SDK
          finishReason: 'STOP',
        },
      ],
      text: () => 'Fallback hello.',
      functionCalls: () => undefined,
    },
  };

  const res = normalizeGeminiResponse(raw, 'generative-ai');
  assert.equal(res.text, 'Fallback hello.');
  assert.deepEqual(res.functionCalls, []);
  assert.deepEqual(res.candidateContent, {
    role: 'model',
    parts: [{ text: 'Fallback hello.' }],
  });
  assert.equal(res.finishReason, 'STOP');
});

// 2. Function-call-only response
test('Function-call-only response is preserved without empty error (@google/genai)', () => {
  const call = { id: 'call_1', name: 'get_memories', args: { limit: 5 } };
  const raw = {
    candidates: [
      {
        content: { role: 'model', parts: [{ functionCall: call }] },
        finishReason: 'STOP',
      },
    ],
    get text() { return undefined; },
    get functionCalls() { return [call]; },
  };

  const res = normalizeGeminiResponse(raw, 'genai');
  assert.equal(res.text, '');
  assert.deepEqual(res.functionCalls, [call]);
  assert.deepEqual(res.candidateContent, {
    role: 'model',
    parts: [{ functionCall: call }],
  });
  assert.equal(res.finishReason, 'STOP');
});

test('Function-call-only response normalizes cleanly for @google/generative-ai', () => {
  const call = { name: 'get_memories', args: { limit: 5 } };
  const raw = {
    response: {
      candidates: [
        {
          content: { parts: [{ functionCall: call }] },
          finishReason: 'STOP',
        },
      ],
      text: () => '',
      functionCalls: () => [call],
    },
  };

  const res = normalizeGeminiResponse(raw, 'generative-ai');
  assert.equal(res.text, '');
  assert.deepEqual(res.functionCalls, [call]);
  assert.deepEqual(res.candidateContent, {
    role: 'model',
    parts: [{ functionCall: call }],
  });
  assert.equal(res.finishReason, 'STOP');
});

// 3. Mixed text and function-call response
test('Mixed text and function-call response preserves both and full parts', () => {
  const call = { name: 'search_history', args: { query: 'docker' } };
  const parts = [
    { text: 'Let me check your past conversations.' },
    { functionCall: call },
  ];
  const raw = {
    candidates: [
      {
        content: { role: 'model', parts },
        finishReason: 'STOP',
      },
    ],
    get text() { return 'Let me check your past conversations.'; },
    get functionCalls() { return [call]; },
  };

  const res = normalizeGeminiResponse(raw, 'genai');
  assert.equal(res.text, 'Let me check your past conversations.');
  assert.deepEqual(res.functionCalls, [call]);
  assert.deepEqual(res.candidateContent, { role: 'model', parts });
  assert.equal(res.finishReason, 'STOP');
});

// 4. Missing candidate content
test('Missing candidate content returns safe empty structure with finishReason if present', () => {
  const resEmpty = normalizeGeminiResponse(null, 'genai');
  assert.deepEqual(resEmpty, {
    text: '',
    functionCalls: [],
    candidateContent: null,
    finishReason: null,
  });

  const resSafety = normalizeGeminiResponse({
    candidates: [{ finishReason: 'SAFETY' }],
    get text() { return undefined; },
    get functionCalls() { return undefined; },
  }, 'genai');

  assert.deepEqual(resSafety, {
    text: '',
    functionCalls: [],
    candidateContent: null,
    finishReason: 'SAFETY',
  });
});

// 5. Blocked or failed model response
test('Blocked @google/generative-ai response propagates SDK block error', () => {
  const blockedRaw = {
    response: {
      candidates: [{ finishReason: 'SAFETY' }],
      functionCalls: () => {
        throw new Error('Candidate was blocked due to SAFETY');
      },
      text: () => {
        throw new Error('Text not available. Candidate was blocked due to SAFETY');
      },
    },
  };

  assert.throws(
    () => normalizeGeminiResponse(blockedRaw, 'generative-ai'),
    /Candidate was blocked due to SAFETY/
  );
});

console.log(`\n── Results: ${passed} passed, ${failed} failed ──────────────\n`);
process.exit(failed > 0 ? 1 : 0);
