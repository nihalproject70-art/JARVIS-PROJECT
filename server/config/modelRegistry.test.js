/**
 * J.A.R.V.I.S. – Model Registry Tests  (server/config/modelRegistry.test.js)
 *
 * Run with:  node server/config/modelRegistry.test.js
 *
 * Uses Node.js built-in assert (no extra dependencies).
 */

import assert from 'node:assert/strict';
import registry, { ModelRegistry } from './modelRegistry.js';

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

console.log('\n── Model Registry Tests ─────────────────────────────\n');

// ── 1. Registry loads successfully ──────────────────────────────────────────
test('Default registry loads without error', () => {
  assert.ok(registry, 'Registry singleton should exist');
});

test('Registry has getAllModels()', () => {
  const all = registry.getAllModels();
  assert.ok(Array.isArray(all), 'getAllModels() should return an array');
  assert.equal(all.length, 2, 'Default registry should have 2 models');
});

// ── 2. Both models in correct priority order ────────────────────────────────
test('Models are sorted by priority (ascending)', () => {
  const models = registry.getAllModels();
  assert.equal(models[0].priority, 1, 'First model should be priority 1');
  assert.equal(models[1].priority, 2, 'Second model should be priority 2');
});

test('Primary model is gemini-3.5-flash-lite (P1)', () => {
  const primary = registry.getPrimaryModel();
  assert.ok(primary, 'getPrimaryModel() should return a model');
  assert.equal(primary.modelId, 'gemini-3.5-flash-lite');
  assert.equal(primary.name, 'Gemini 3.5 Flash Lite');
  assert.equal(primary.provider, 'Google');
  assert.equal(primary.priority, 1);
});

test('Backup model is gemini-3.1-flash-lite (P2)', () => {
  const models = registry.getEnabledModels();
  assert.equal(models[1].modelId, 'gemini-3.1-flash-lite');
  assert.equal(models[1].name, 'Gemini 3.1 Flash Lite');
  assert.equal(models[1].priority, 2);
});

test('getEnabledModelIds() returns IDs in priority order', () => {
  const ids = registry.getEnabledModelIds();
  assert.deepEqual(ids, ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite']);
});

// ── 3. Disabled models are excluded ─────────────────────────────────────────
test('Disabled models are excluded from getEnabledModels()', () => {
  const reg = new ModelRegistry([
    { name: 'A', provider: 'P', modelId: 'a', priority: 1, enabled: true,  capabilities: ['text-generation'] },
    { name: 'B', provider: 'P', modelId: 'b', priority: 2, enabled: false, capabilities: ['text-generation'] },
    { name: 'C', provider: 'P', modelId: 'c', priority: 3, enabled: true,  capabilities: ['text-generation'] },
  ]);
  const enabled = reg.getEnabledModels();
  assert.equal(enabled.length, 2, 'Only 2 enabled models');
  assert.equal(enabled[0].modelId, 'a');
  assert.equal(enabled[1].modelId, 'c');
});

test('Disabled models still appear in getAllModels()', () => {
  const reg = new ModelRegistry([
    { name: 'A', provider: 'P', modelId: 'a', priority: 1, enabled: true,  capabilities: ['text-generation'] },
    { name: 'B', provider: 'P', modelId: 'b', priority: 2, enabled: false, capabilities: ['text-generation'] },
  ]);
  assert.equal(reg.getAllModels().length, 2);
  assert.equal(reg.getEnabledModels().length, 1);
});

// ── 4. Duplicate model IDs are rejected ─────────────────────────────────────
test('Duplicate modelId for same provider throws error', () => {
  assert.throws(
    () => new ModelRegistry([
      { name: 'A', provider: 'Google', modelId: 'dup-id', priority: 1, enabled: true, capabilities: ['text-generation'] },
      { name: 'B', provider: 'Google', modelId: 'dup-id', priority: 2, enabled: true, capabilities: ['text-generation'] },
    ]),
    /Duplicate model ID "dup-id" for provider "Google"/
  );
});

test('Same modelId for different providers is allowed', () => {
  assert.doesNotThrow(() => new ModelRegistry([
    { name: 'A', provider: 'Google',  modelId: 'same-id', priority: 1, enabled: true, capabilities: ['text-generation'] },
    { name: 'B', provider: 'OpenAI', modelId: 'same-id', priority: 2, enabled: true, capabilities: ['text-generation'] },
  ]));
});

// ── 5. Missing configuration produces clear error ───────────────────────────
test('Missing "name" field throws descriptive error', () => {
  assert.throws(
    () => new ModelRegistry([
      { provider: 'P', modelId: 'x', priority: 1, enabled: true, capabilities: ['text-generation'] },
    ]),
    /missing required field: "name"/
  );
});

test('Missing "modelId" field throws descriptive error', () => {
  assert.throws(
    () => new ModelRegistry([
      { name: 'A', provider: 'P', priority: 1, enabled: true, capabilities: ['text-generation'] },
    ]),
    /missing required field: "modelId"/
  );
});

test('Missing "priority" field throws descriptive error', () => {
  assert.throws(
    () => new ModelRegistry([
      { name: 'A', provider: 'P', modelId: 'x', enabled: true, capabilities: ['text-generation'] },
    ]),
    /missing required field: "priority"/
  );
});

test('Empty model definitions array throws error', () => {
  assert.throws(
    () => new ModelRegistry([]),
    /at least one model definition/
  );
});

test('Invalid priority (0) throws error', () => {
  assert.throws(
    () => new ModelRegistry([
      { name: 'A', provider: 'P', modelId: 'x', priority: 0, enabled: true, capabilities: ['text-generation'] },
    ]),
    /priority.*must be a positive integer/
  );
});

test('Empty capabilities array throws error', () => {
  assert.throws(
    () => new ModelRegistry([
      { name: 'A', provider: 'P', modelId: 'x', priority: 1, enabled: true, capabilities: [] },
    ]),
    /capabilities.*must be a non-empty array/
  );
});

// ── 6. Lookup and summary ───────────────────────────────────────────────────
test('getModelById() returns correct model', () => {
  const m = registry.getModelById('gemini-3.1-flash-lite');
  assert.ok(m);
  assert.equal(m.name, 'Gemini 3.1 Flash Lite');
});

test('getModelById() returns null for unknown ID', () => {
  assert.equal(registry.getModelById('nonexistent'), null);
});

test('toSummary() returns a readable string', () => {
  const summary = registry.toSummary();
  assert.ok(summary.includes('Model Registry'));
  assert.ok(summary.includes('gemini-3.5-flash-lite'));
  assert.ok(summary.includes('gemini-3.1-flash-lite'));
});

// ── 7. Models are frozen (immutable) ────────────────────────────────────────
test('Returned models are frozen / immutable', () => {
  const m = registry.getPrimaryModel();
  assert.throws(() => { m.priority = 999; }, /Cannot assign to read only property/);
});

// ── Results ──────────────────────────────────────────────────────────────────
console.log(`\n── Results: ${passed} passed, ${failed} failed ──────────────\n`);
process.exit(failed > 0 ? 1 : 0);
