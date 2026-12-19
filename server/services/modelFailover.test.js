/**
 * J.A.R.V.I.S. – Model Failover Tests  (server/services/modelFailover.test.js)
 *
 * Run with:  node server/services/modelFailover.test.js
 *
 * Uses mocked model execution (no real Gemini API quota consumed).
 */

import assert from 'node:assert/strict';
import { ModelFailover, classifyModelError } from './modelFailover.js';
import { ModelManager } from './modelManager.js';
import { ModelRegistry } from '../config/modelRegistry.js';

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓  ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗  ${name}`);
    console.error(`     ${err.message}`);
    failed++;
  }
}

const silentLogger = { warn: () => {}, error: () => {}, log: () => {} };
const noSleep = async () => {};

function createTestManager(definitions) {
  const registry = definitions ? new ModelRegistry(definitions) : new ModelRegistry();
  return new ModelManager(registry);
}

console.log('\n── Model Failover Tests ─────────────────────────────\n');

// 1. Primary model succeeds without calling backup
await test('Primary model succeeds without calling backup', async () => {
  const calledModels = [];
  const failover = new ModelFailover({
    modelManager: createTestManager(),
    logger: silentLogger,
    sleep: noSleep,
    executeModel: async (model) => {
      calledModels.push(model.modelId);
      return 'Hello from primary';
    },
  });

  const result = await failover.execute({ message: 'Hi', history: [] });
  assert.equal(result.reply, 'Hello from primary');
  assert.equal(result.model.modelId, 'gemini-3.5-flash-lite');
  assert.equal(result.failoverOccurred, false);
  assert.equal(result.notification, null);
  assert.deepEqual(calledModels, ['gemini-3.5-flash-lite']);
});

// 2. Primary returns 429 -> attempts backup sequentially
await test('Primary returns 429: switches sequentially to backup and returns notification', async () => {
  const calledModels = [];
  const failover = new ModelFailover({
    modelManager: createTestManager(),
    logger: silentLogger,
    sleep: noSleep,
    executeModel: async (model) => {
      calledModels.push(model.modelId);
      if (model.modelId === 'gemini-3.5-flash-lite') {
        const err = new Error('Quota exceeded');
        err.status = 429;
        throw err;
      }
      return 'Hello from backup';
    },
  });

  const result = await failover.execute({ message: 'Hi', history: [] });
  assert.equal(result.reply, 'Hello from backup');
  assert.equal(result.model.modelId, 'gemini-3.1-flash-lite');
  assert.equal(result.failoverOccurred, true);
  assert.equal(
    result.notification,
    'P1 quota exceeded. Switching to Gemini 3.1 Flash Lite.'
  );
  assert.deepEqual(calledModels, ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite']);
  assert.equal(failover.getActiveModel().modelId, 'gemini-3.1-flash-lite');

  // Subsequent request goes directly to P2 without retrying exhausted P1
  const result2 = await failover.execute({ message: 'Next', history: [] });
  assert.equal(result2.model.modelId, 'gemini-3.1-flash-lite');
  assert.equal(result2.failoverOccurred, false);
  assert.deepEqual(calledModels, [
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-3.1-flash-lite',
  ]);
});

// 3. Three-model sequential failover: P1 -> P2 -> P3 -> all exhausted
await test('P2 returns 429 -> P3 becomes active; P3 returns 429 -> all models become INACTIVE', async () => {
  const threeModels = [
    {
      name: 'Gemini 3.5 Flash Lite',
      provider: 'Google',
      modelId: 'gemini-3.5-flash-lite',
      priority: 1,
      enabled: true,
      capabilities: ['text-generation'],
    },
    {
      name: 'Gemini 3.1 Flash Lite',
      provider: 'Google',
      modelId: 'gemini-3.1-flash-lite',
      priority: 2,
      enabled: true,
      capabilities: ['text-generation'],
    },
    {
      name: 'Gemini 2.5 Flash',
      provider: 'Google',
      modelId: 'gemini-2.5-flash',
      priority: 3,
      enabled: true,
      capabilities: ['text-generation'],
    },
  ];

  let p2ShouldFail = false;
  let p3ShouldFail = false;
  const called = [];

  const failover = new ModelFailover({
    modelManager: createTestManager(threeModels),
    logger: silentLogger,
    sleep: noSleep,
    executeModel: async (model) => {
      called.push(model.modelId);
      if (model.modelId === 'gemini-3.5-flash-lite') {
        const err = new Error('Quota exceeded');
        err.status = 429;
        throw err;
      }
      if (model.modelId === 'gemini-3.1-flash-lite' && p2ShouldFail) {
        const err = new Error('Quota exceeded');
        err.status = 429;
        throw err;
      }
      if (model.modelId === 'gemini-2.5-flash' && p3ShouldFail) {
        const err = new Error('Quota exceeded');
        err.status = 429;
        throw err;
      }
      return `Reply from ${model.name}`;
    },
  });

  // Initial active model is P1
  assert.equal(failover.getActiveModel().modelId, 'gemini-3.5-flash-lite');

  // P1 hits 429 -> switches to P2
  const res1 = await failover.execute({ message: 'Req 1', history: [] });
  assert.equal(res1.model.modelId, 'gemini-3.1-flash-lite');
  assert.equal(res1.notification, 'P1 quota exceeded. Switching to Gemini 3.1 Flash Lite.');

  // P2 hits 429 -> switches to P3
  p2ShouldFail = true;
  const res2 = await failover.execute({ message: 'Req 2', history: [] });
  assert.equal(res2.model.modelId, 'gemini-2.5-flash');
  assert.equal(res2.notification, 'P2 quota exceeded. Switching to Gemini 2.5 Flash.');

  // P3 hits 429 -> all models become INACTIVE
  p3ShouldFail = true;
  await assert.rejects(
    () => failover.execute({ message: 'Req 3', history: [] }),
    (err) => {
      assert.equal(err.status, 429);
      assert.equal(err.allExhausted, true);
      assert.equal(err.message, 'All configured Gemini models have reached their limits.');
      return true;
    }
  );
  assert.equal(failover.getActiveModel(), null);
  assert.ok(failover.getModelStates().every((s) => s.state === 'INACTIVE'));
});

// 4. Primary returns 401 -> stops without switching
await test('Primary returns 401: stops immediately without calling backup', async () => {
  const calledModels = [];
  const failover = new ModelFailover({
    modelManager: createTestManager(),
    logger: silentLogger,
    sleep: noSleep,
    executeModel: async (model) => {
      calledModels.push(model.modelId);
      const err = new Error('Invalid API key');
      err.status = 401;
      throw err;
    },
  });

  await assert.rejects(
    () => failover.execute({ message: 'Hi', history: [] }),
    (err) => err.status === 401
  );
  assert.deepEqual(calledModels, ['gemini-3.5-flash-lite']);
});

// 5. Primary returns 403 -> stops without switching
await test('Primary returns 403: stops immediately without calling backup', async () => {
  const calledModels = [];
  const failover = new ModelFailover({
    modelManager: createTestManager(),
    logger: silentLogger,
    sleep: noSleep,
    executeModel: async (model) => {
      calledModels.push(model.modelId);
      const err = new Error('Permission denied');
      err.status = 403;
      throw err;
    },
  });

  await assert.rejects(
    () => failover.execute({ message: 'Hi', history: [] }),
    (err) => err.status === 403
  );
  assert.deepEqual(calledModels, ['gemini-3.5-flash-lite']);
});

// 6. Both models hit 429 -> returns clear final error preserving original error
await test('Both models hit 429: returns clear final error with original cause and attempts', async () => {
  const failover = new ModelFailover({
    modelManager: createTestManager(),
    logger: silentLogger,
    sleep: noSleep,
    executeModel: async (model) => {
      const err = new Error(`Quota exhausted on ${model.modelId}`);
      err.status = 429;
      throw err;
    },
  });

  await assert.rejects(
    () => failover.execute({ message: 'Hi', history: [] }),
    (err) => {
      assert.equal(err.message, 'All configured Gemini models have reached their limits.');
      assert.equal(err.status, 429);
      assert.ok(err.originalError instanceof Error);
      assert.equal(err.attempts.length, 2);
      return true;
    }
  );
});

// 7. All models disabled -> returns clear error
await test('All models disabled: returns clear error without calling executeModel', async () => {
  let executed = false;
  const manager = createTestManager([
    {
      name: 'Gemini 3.5 Flash Lite',
      provider: 'Google',
      modelId: 'gemini-3.5-flash-lite',
      priority: 1,
      enabled: false,
      capabilities: ['text-generation'],
    },
    {
      name: 'Gemini 3.1 Flash Lite',
      provider: 'Google',
      modelId: 'gemini-3.1-flash-lite',
      priority: 2,
      enabled: false,
      capabilities: ['text-generation'],
    },
  ]);

  const failover = new ModelFailover({
    modelManager: manager,
    logger: silentLogger,
    sleep: noSleep,
    executeModel: async () => {
      executed = true;
      return 'Should not run';
    },
  });

  await assert.rejects(
    () => failover.execute({ message: 'Hi', history: [] }),
    /No enabled models are available/
  );
  assert.equal(executed, false);
});

// 8. No model attempted more than once per request (on 429/503)
await test('Each model is attempted at most once per request on 429/503', async () => {
  const counts = new Map();
  const failover = new ModelFailover({
    modelManager: createTestManager(),
    logger: silentLogger,
    sleep: noSleep,
    executeModel: async (model) => {
      counts.set(model.modelId, (counts.get(model.modelId) || 0) + 1);
      const err = new Error('Quota exhausted');
      err.status = 429;
      throw err;
    },
  });

  await assert.rejects(() => failover.execute({ message: 'Hi', history: [] }));
  assert.equal(counts.get('gemini-3.5-flash-lite'), 1);
  assert.equal(counts.get('gemini-3.1-flash-lite'), 1);
});

// 9. Only one model request is in flight at a time
await test('Sequential execution: only one model request in flight at a time', async () => {
  let inFlight = 0;
  let maxInFlight = 0;

  const failover = new ModelFailover({
    modelManager: createTestManager(),
    logger: silentLogger,
    sleep: noSleep,
    executeModel: async (model) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise(resolve => setTimeout(resolve, 15));
      inFlight -= 1;

      if (model.modelId === 'gemini-3.5-flash-lite') {
        const err = new Error('Quota exceeded');
        err.status = 429;
        throw err;
      }
      return 'Sequential ok';
    },
  });

  const result = await failover.execute({ message: 'Hi', history: [] });
  assert.equal(result.reply, 'Sequential ok');
  assert.equal(maxInFlight, 1);
});

// 10. Same conversation context supplied to each attempt
await test('Same message and conversation history supplied to every attempt', async () => {
  const seenContexts = [];
  const history = [
    { role: 'user', parts: [{ text: 'First question' }] },
    { role: 'model', parts: [{ text: 'First answer' }] },
  ];

  const failover = new ModelFailover({
    modelManager: createTestManager(),
    logger: silentLogger,
    sleep: noSleep,
    executeModel: async (model, ctx) => {
      seenContexts.push({ modelId: model.modelId, message: ctx.message, history: ctx.history });
      if (model.modelId === 'gemini-3.5-flash-lite') {
        const err = new Error('Resource exhausted');
        err.status = 429;
        throw err;
      }
      return 'Context preserved';
    },
  });

  const result = await failover.execute({ message: 'Follow-up', history });
  assert.equal(result.reply, 'Context preserved');
  assert.equal(seenContexts.length, 2);
  assert.equal(seenContexts[0].message, 'Follow-up');
  assert.equal(seenContexts[1].message, 'Follow-up');
  assert.deepEqual(seenContexts[0].history, history);
  assert.deepEqual(seenContexts[1].history, history);
});

// 11. HTTP 500 and HTTP 404 stop immediately without switching models
await test('HTTP 500 and HTTP 404 stop immediately without automatic model switching', async () => {
  const calls500 = [];
  const failover500 = new ModelFailover({
    modelManager: createTestManager(),
    logger: silentLogger,
    sleep: noSleep,
    executeModel: async (model) => {
      calls500.push(model.modelId);
      const err = new Error('Internal server error');
      err.status = 500;
      throw err;
    },
  });

  await assert.rejects(
    () => failover500.execute({ message: 'Test 500', history: [] }),
    (err) => err.status === 500
  );
  assert.deepEqual(calls500, ['gemini-3.5-flash-lite']);
  assert.equal(failover500.getActiveModel().modelId, 'gemini-3.5-flash-lite');

  const calls404 = [];
  const failover404 = new ModelFailover({
    modelManager: createTestManager(),
    logger: silentLogger,
    sleep: noSleep,
    executeModel: async (model) => {
      calls404.push(model.modelId);
      const err = new Error('Model not found');
      err.status = 404;
      throw err;
    },
  });

  await assert.rejects(
    () => failover404.execute({ message: 'Test 404', history: [] }),
    (err) => err.status === 404
  );
  assert.deepEqual(calls404, ['gemini-3.5-flash-lite']);
});

// 12. Error classifier unit check (network + retry-after)
await test('classifyModelError classifies non-quota errors as non-failover and 429 as quota failover', async () => {
  const netErr = new Error('fetch failed');
  netErr.code = 'ETIMEDOUT';
  const netClass = classifyModelError(netErr);
  assert.equal(netClass.category, 'network');
  assert.equal(netClass.failoverEligible, false);

  const quotaErr = new Error('Quota exceeded');
  quotaErr.status = 429;
  quotaErr.headers = { 'retry-after': '12' };
  const quotaClass = classifyModelError(quotaErr);
  assert.equal(quotaClass.category, 'quota');
  assert.equal(quotaClass.failoverEligible, true);
  assert.equal(quotaClass.retrySameModel, false);
  assert.equal(quotaClass.retryAfterMs, 12000);
});

// 13. executeStructured() accepts function-call-only responses without 502
await test('executeStructured accepts function-call-only response and preserves candidateContent', async () => {
  const call = { name: 'list_memories', args: { limit: 10 } };
  const candidateContent = { role: 'model', parts: [{ functionCall: call }] };
  const failover = new ModelFailover({
    modelManager: createTestManager(),
    logger: silentLogger,
    sleep: noSleep,
    executeModel: async () => ({
      text: '',
      functionCalls: [call],
      candidateContent,
      finishReason: 'STOP',
    }),
  });

  const result = await failover.executeStructured({ message: 'List memories', history: [] });
  assert.equal(result.text, '');
  assert.deepEqual(result.functionCalls, [call]);
  assert.deepEqual(result.candidateContent, candidateContent);
  assert.equal(result.finishReason, 'STOP');
  assert.equal(result.model.modelId, 'gemini-3.5-flash-lite');
});

// 14. executeStructured() rejects completely empty structured response with 502
await test('executeStructured rejects empty text + empty functionCalls with 502', async () => {
  const failover = new ModelFailover({
    modelManager: createTestManager(),
    logger: silentLogger,
    sleep: noSleep,
    executeModel: async () => ({
      text: '',
      functionCalls: [],
      candidateContent: null,
      finishReason: 'STOP',
    }),
  });

  await assert.rejects(
    () => failover.executeStructured({ message: 'Empty', history: [] }),
    (err) => err.status === 502
  );
});

// 15. executeStructured() fails over to P2 on 429 quota error
await test('executeStructured fails over sequentially on 429 quota error', async () => {
  const call = { name: 'get_time', args: {} };
  const failover = new ModelFailover({
    modelManager: createTestManager(),
    logger: silentLogger,
    sleep: noSleep,
    executeModel: async (model) => {
      if (model.modelId === 'gemini-3.5-flash-lite') {
        const err = new Error('Quota exceeded');
        err.status = 429;
        throw err;
      }
      return {
        text: 'Checking time...',
        functionCalls: [call],
        candidateContent: { role: 'model', parts: [{ text: 'Checking time...' }, { functionCall: call }] },
        finishReason: 'STOP',
      };
    },
  });

  const result = await failover.executeStructured({ message: 'Time?', history: [] });
  assert.equal(result.model.modelId, 'gemini-3.1-flash-lite');
  assert.equal(result.failoverOccurred, true);
  assert.equal(result.text, 'Checking time...');
  assert.deepEqual(result.functionCalls, [call]);
});

console.log(`\n── Results: ${passed} passed, ${failed} failed ──────────────\n`);
process.exit(failed > 0 ? 1 : 0);
