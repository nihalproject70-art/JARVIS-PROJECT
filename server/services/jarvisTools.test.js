/**
 * J.A.R.V.I.S. – Agentic Tools Tests  (server/services/jarvisTools.test.js)
 *
 * Run with:  node server/services/jarvisTools.test.js
 */

import assert from 'node:assert/strict';
import { ModelRegistry } from '../config/modelRegistry.js';
import { ModelManager } from './modelManager.js';
import { ModelFailover } from './modelFailover.js';
import { ToolRegistry } from './toolRegistry.js';
import { createJarvisTools, registerJarvisTools } from './jarvisTools.js';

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

function createTestFailover({ executeModel } = {}) {
  const registry = new ModelRegistry([
    {
      name: 'Primary Test Model',
      provider: 'Google',
      modelId: 'gemini-test-p1',
      priority: 1,
      enabled: true,
      capabilities: ['text-generation'],
    },
    {
      name: 'Backup Test Model',
      provider: 'Google',
      modelId: 'gemini-test-p2',
      priority: 2,
      enabled: true,
      capabilities: ['text-generation'],
    },
  ]);

  const manager = new ModelManager(registry);
  return new ModelFailover({
    modelManager: manager,
    executeModel: executeModel || (async () => 'ok'),
    logger: { warn: () => {} },
    retryDelayMs: 0,
  });
}

console.log('\n[JARVIS Tools Tests]');

await test('1. Successful model status retrieval and 2. Correct active model reporting', async () => {
  const failover = createTestFailover();
  const [tool] = createJarvisTools({ modelFailover: failover });

  const result = await tool.handler();

  assert.equal(result.available, true);
  assert.deepEqual(result.activeModel, {
    name: 'Primary Test Model',
    modelId: 'gemini-test-p1',
    priority: 1,
  });
  assert.equal(result.exhaustedCount, 0);
  assert.deepEqual(result.models, [
    {
      priority: 1,
      name: 'Primary Test Model',
      modelId: 'gemini-test-p1',
      state: 'ACTIVE',
      exhausted: false,
    },
    {
      priority: 2,
      name: 'Backup Test Model',
      modelId: 'gemini-test-p2',
      state: 'INACTIVE',
      exhausted: false,
    },
  ]);
});

await test('3. Correct exhausted-model reporting after failover', async () => {
  const failover = createTestFailover({
    executeModel: async (modelConfig) => {
      if (modelConfig.modelId === 'gemini-test-p1') {
        const err = new Error('Quota exceeded');
        err.status = 429;
        throw err;
      }
      return 'fallback reply';
    },
  });

  await failover.execute({ message: 'hello' });

  const [tool] = createJarvisTools({ modelFailover: failover });
  const result = await tool.handler();

  assert.equal(result.available, true);
  assert.deepEqual(result.activeModel, {
    name: 'Backup Test Model',
    modelId: 'gemini-test-p2',
    priority: 2,
  });
  assert.equal(result.exhaustedCount, 1);
  assert.deepEqual(result.models, [
    {
      priority: 1,
      name: 'Primary Test Model',
      modelId: 'gemini-test-p1',
      state: 'INACTIVE',
      exhausted: true,
    },
    {
      priority: 2,
      name: 'Backup Test Model',
      modelId: 'gemini-test-p2',
      state: 'ACTIVE',
      exhausted: false,
    },
  ]);
});

await test('4. No available model when all models are exhausted', async () => {
  const failover = createTestFailover({
    executeModel: async () => {
      const err = new Error('Quota exceeded');
      err.status = 429;
      throw err;
    },
  });

  await assert.rejects(() => failover.execute({ message: 'hello' }));

  const [tool] = createJarvisTools({ modelFailover: failover });
  const result = await tool.handler();

  assert.equal(result.available, false);
  assert.equal(result.activeModel, null);
  assert.equal(result.exhaustedCount, 2);
  assert.equal(result.models.length, 2);
  assert.ok(result.models.every((m) => m.state === 'INACTIVE' && m.exhausted === true));
});

await test('5. Missing or invalid ModelFailover dependency throws clear error', () => {
  assert.throws(() => createJarvisTools(), /modelFailover/i);
  assert.throws(() => createJarvisTools({}), /modelFailover/i);
  assert.throws(() => createJarvisTools({ modelFailover: null }), /modelFailover/i);
  assert.throws(
    () => createJarvisTools({ modelFailover: { getActiveModel: () => null } }),
    /getModelStates/i
  );
  assert.throws(
    () => createJarvisTools({ modelFailover: { getModelStates: () => [] } }),
    /getActiveModel/i
  );
});

await test('6. Safe handling when getModelStates() throws', async () => {
  const brokenFailover = {
    getActiveModel: () => null,
    getModelStates: () => {
      throw new Error('SECRET_ENV_OR_INTERNAL_FAILURE');
    },
  };

  const [tool] = createJarvisTools({ modelFailover: brokenFailover });
  const result = await tool.handler();

  assert.deepEqual(result, {
    available: false,
    activeModel: null,
    models: [],
    exhaustedCount: 0,
  });
});

await test('7. No modification of ModelFailover state', async () => {
  let executeCalled = false;
  let resetCalled = false;

  const failover = createTestFailover({
    executeModel: async () => {
      executeCalled = true;
      return 'ok';
    },
  });
  const originalReset = failover.resetModels.bind(failover);
  failover.resetModels = () => {
    resetCalled = true;
    return originalReset();
  };

  const beforeActive = failover.getActiveModel();
  const beforeStates = failover.getModelStates();

  const [tool] = createJarvisTools({ modelFailover: failover });
  await tool.handler();
  await tool.handler();

  assert.equal(executeCalled, false);
  assert.equal(resetCalled, false);
  assert.deepEqual(failover.getActiveModel(), beforeActive);
  assert.deepEqual(failover.getModelStates(), beforeStates);
});

await test('8. No sensitive information in returned result', async () => {
  const leakyMockFailover = {
    getActiveModel: () => ({
      name: 'Primary Model',
      modelId: 'gemini-test-p1',
      priority: 1,
      provider: 'Google',
      capabilities: ['text-generation'],
      apiKey: 'AIzaSySECRET_DO_NOT_LEAK',
      env: { GEMINI_API_KEY: 'SECRET' },
    }),
    getModelStates: () => [
      {
        priority: 1,
        name: 'Primary Model',
        modelId: 'gemini-test-p1',
        state: 'ACTIVE',
        exhausted: false,
        apiKey: 'AIzaSySECRET_DO_NOT_LEAK',
        internalSecret: 'hidden',
      },
    ],
  };

  const [tool] = createJarvisTools({ modelFailover: leakyMockFailover });
  const result = await tool.handler();
  const serialized = JSON.stringify(result);

  assert.deepEqual(Object.keys(result).sort(), [
    'activeModel',
    'available',
    'exhaustedCount',
    'models',
  ]);
  assert.deepEqual(Object.keys(result.activeModel).sort(), ['modelId', 'name', 'priority']);
  assert.deepEqual(Object.keys(result.models[0]).sort(), [
    'exhausted',
    'modelId',
    'name',
    'priority',
    'state',
  ]);
  assert.equal(serialized.includes('AIzaSy'), false);
  assert.equal(serialized.includes('internalSecret'), false);
  assert.equal(serialized.includes('GEMINI_API_KEY'), false);
});

await test('9. Successful registration with ToolRegistry and 10. Correct read-only metadata', () => {
  const failover = createTestFailover();
  const registry = new ToolRegistry();

  registerJarvisTools(registry, { modelFailover: failover });

  assert.equal(registry.hasTool('get_model_status'), true);
  const stored = registry.getTool('get_model_status');
  assert.equal(stored.name, 'get_model_status');
  assert.equal(stored.enabled, true);
  assert.equal(stored.mutatesState, false);
  assert.equal(stored.permissionLevel, 'read');
  assert.deepEqual(stored.parameters, {
    type: 'object',
    properties: {},
  });

  const geminiTools = registry.getGeminiTools();
  assert.equal(geminiTools.length, 1);
  assert.equal(geminiTools[0].functionDeclarations.length, 1);
  assert.equal(geminiTools[0].functionDeclarations[0].name, 'get_model_status');
  assert.equal('handler' in geminiTools[0].functionDeclarations[0], false);
  assert.equal('permissionLevel' in geminiTools[0].functionDeclarations[0], false);
});

console.log(`\nResult: ${passed} passed, ${failed} failed\n`);
if (failed > 0) {
  process.exitCode = 1;
}
