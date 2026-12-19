/**
 * J.A.R.V.I.S. – Model Manager Tests  (server/services/modelManager.test.js)
 *
 * Run with:  node server/services/modelManager.test.js
 *
 * Uses Node.js built-in assert (no extra dependencies).
 */

import assert from 'node:assert/strict';
import modelManager, { ModelManager } from './modelManager.js';
import { ModelRegistry } from '../config/modelRegistry.js';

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

console.log('\n── Model Manager Tests ──────────────────────────────\n');

// ── 1. Primary enabled model is selected ────────────────────────────────────
test('Default ModelManager selects primary enabled model (gemini-3.5-flash-lite)', () => {
  const selected = modelManager.selectModel();
  assert.ok(selected, 'Should return a model object');
  assert.equal(selected.modelId, 'gemini-3.5-flash-lite');
  assert.equal(selected.name, 'Gemini 3.5 Flash Lite');
  assert.equal(selected.provider, 'Google');
  assert.equal(selected.priority, 1);
  assert.equal(selected.enabled, true);
});

test('selectModel() returns a single model object, not an array', () => {
  const selected = modelManager.selectModel();
  assert.equal(Array.isArray(selected), false);
  assert.equal(typeof selected, 'object');
});

// ── 2. Disabled models are skipped ──────────────────────────────────────────
test('Disabled primary model is skipped in favor of next enabled model', () => {
  const registry = new ModelRegistry([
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
      enabled: true,
      capabilities: ['text-generation'],
    },
  ]);

  const manager = new ModelManager(registry);
  const selected = manager.selectModel();
  assert.equal(selected.modelId, 'gemini-3.1-flash-lite');
  assert.equal(selected.priority, 2);
});

// ── 3. Priority ordering works correctly ────────────────────────────────────
test('Priority ordering selects lowest priority number first regardless of input order', () => {
  const registry = new ModelRegistry([
    {
      name: 'Low Priority',
      provider: 'Google',
      modelId: 'model-p3',
      priority: 3,
      enabled: true,
      capabilities: ['text-generation'],
    },
    {
      name: 'High Priority',
      provider: 'Google',
      modelId: 'model-p1',
      priority: 1,
      enabled: true,
      capabilities: ['text-generation'],
    },
    {
      name: 'Mid Priority',
      provider: 'Google',
      modelId: 'model-p2',
      priority: 2,
      enabled: true,
      capabilities: ['text-generation'],
    },
  ]);

  const manager = new ModelManager(registry);
  assert.equal(manager.selectModel().modelId, 'model-p1');
  assert.deepEqual(
    manager.getEligibleModels().map(m => m.modelId),
    ['model-p1', 'model-p2', 'model-p3']
  );
});

// ── 4. Excluding primary model selects next eligible model ──────────────────
test('Excluding primary model selects backup model (gemini-3.1-flash-lite)', () => {
  const selected = modelManager.selectModel({
    excludeModelIds: ['gemini-3.5-flash-lite'],
  });
  assert.equal(selected.modelId, 'gemini-3.1-flash-lite');
  assert.equal(selected.priority, 2);
});

test('Excluding model via single string or Set works', () => {
  const viaString = modelManager.selectModel({
    excludeModelIds: 'gemini-3.5-flash-lite',
  });
  const viaSet = modelManager.selectModel({
    excludeModelIds: new Set(['gemini-3.5-flash-lite']),
  });
  assert.equal(viaString.modelId, 'gemini-3.1-flash-lite');
  assert.equal(viaSet.modelId, 'gemini-3.1-flash-lite');
});

test('Excluding all enabled models throws a clear error', () => {
  assert.throws(
    () =>
      modelManager.selectModel({
        excludeModelIds: ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'],
      }),
    /No eligible enabled models remain after applying exclusions/
  );
});

// ── 5. Empty or fully disabled registry returns a clear error ───────────────
test('Empty registry produces a clear error', () => {
  const emptyRegistry = {
    getAllModels: () => [],
    getEnabledModels: () => [],
  };
  const manager = new ModelManager(emptyRegistry);

  assert.throws(
    () => manager.selectModel(),
    /Model registry is empty/
  );
});

test('Fully disabled registry produces a clear error', () => {
  const disabledRegistry = new ModelRegistry([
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
  const manager = new ModelManager(disabledRegistry);

  assert.throws(
    () => manager.selectModel(),
    /No enabled models are available in the model registry/
  );
});

test('Invalid registry passed to ModelManager throws a clear error', () => {
  assert.throws(
    () => new ModelManager(null),
    /requires a valid ModelRegistry/
  );
});

// ── Results ──────────────────────────────────────────────────────────────────
console.log(`\n── Results: ${passed} passed, ${failed} failed ──────────────\n`);
process.exit(failed > 0 ? 1 : 0);
