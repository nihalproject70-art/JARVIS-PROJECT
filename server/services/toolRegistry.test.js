/**
 * J.A.R.V.I.S. – Tool Registry Tests  (server/services/toolRegistry.test.js)
 *
 * Run with:  node server/services/toolRegistry.test.js
 */

import assert from 'node:assert/strict';
import { ToolRegistry } from './toolRegistry.js';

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

function makeSampleTool(overrides = {}) {
  return {
    name: 'sample_lookup',
    description: 'Look up sample information by query.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query' },
        options: {
          type: 'object',
          properties: {
            limit: { type: 'integer', description: 'Max results' },
          },
        },
      },
      required: ['query'],
    },
    handler: () => ({ ok: true }),
    enabled: true,
    mutatesState: false,
    permissionLevel: 'read',
    ...overrides,
  };
}

console.log('\n── Tool Registry Tests ─────────────────────────────\n');

// 1. Valid registration and lookup
test('Registers valid tool and supports lookup by name', () => {
  const registry = new ToolRegistry();
  let handlerCalled = false;
  const tool = makeSampleTool({
    handler: () => {
      handlerCalled = true;
      return { ok: true };
    },
  });

  const stored = registry.register(tool);
  assert.equal(registry.hasTool('sample_lookup'), true);
  assert.equal(registry.hasTool('missing_tool'), false);
  assert.equal(registry.getTool('sample_lookup'), stored);
  assert.equal(registry.getTool('missing_tool'), null);
  assert.equal(stored.name, 'sample_lookup');
  assert.equal(stored.mutatesState, false);
  assert.equal(stored.permissionLevel, 'read');
  assert.equal(handlerCalled, false, 'Registry must never execute handler');
});

// 2. Duplicate prevention
test('Prevents duplicate tool registration', () => {
  const registry = new ToolRegistry([makeSampleTool()]);
  assert.throws(
    () => registry.register(makeSampleTool()),
    /Duplicate tool registration: "sample_lookup"/
  );
});

// 3. Invalid names and definitions
test('Rejects invalid tool names and malformed definitions', () => {
  const registry = new ToolRegistry();

  assert.throws(
    () => registry.register(makeSampleTool({ name: '123_invalid' })),
    /Tool "name"/
  );
  assert.throws(
    () => registry.register(makeSampleTool({ name: 'invalid name with spaces' })),
    /Tool "name"/
  );
  assert.throws(
    () => registry.register(makeSampleTool({ name: 'a'.repeat(65) })),
    /Tool "name"/
  );
  assert.throws(
    () => registry.register(makeSampleTool({ description: '   ' })),
    /"description" must be a non-empty string/
  );
  assert.throws(
    () => registry.register(makeSampleTool({ parameters: { type: 'OBJECT', properties: {} } })),
    /"parameters" must be an object schema with type "object"/
  );
  assert.throws(
    () =>
      registry.register(
        makeSampleTool({
          parameters: {
            type: 'object',
            properties: { count: { type: 'STRING' } },
          },
        })
      ),
    /lowercase JSON Schema type/
  );
  assert.throws(
    () => registry.register(makeSampleTool({ handler: 'not-a-function' })),
    /"handler" must be a function/
  );
  assert.throws(
    () => registry.register(makeSampleTool({ permissionLevel: 'admin' })),
    /"permissionLevel" must be one of/
  );
});

// 4. Disabled tool filtering
test('Filters out disabled tools from getEnabledTools() and Gemini declarations', () => {
  const registry = new ToolRegistry([
    makeSampleTool({ name: 'enabled_tool', enabled: true }),
    makeSampleTool({ name: 'disabled_tool', enabled: false }),
  ]);

  assert.equal(registry.hasTool('disabled_tool'), true);
  assert.deepEqual(
    registry.getEnabledTools().map((t) => t.name),
    ['enabled_tool']
  );
  assert.deepEqual(
    registry.getGeminiFunctionDeclarations().map((d) => d.name),
    ['enabled_tool']
  );
});

// 5. Gemini declaration generation & no internal metadata leakage
test('Generates Gemini tools payload without exposing handler or permission metadata', () => {
  const registry = new ToolRegistry([
    makeSampleTool({
      name: 'write_note',
      mutatesState: true,
      permissionLevel: 'write',
    }),
  ]);

  const declarations = registry.getGeminiFunctionDeclarations();
  assert.equal(declarations.length, 1);
  assert.deepEqual(Object.keys(declarations[0]).sort(), ['description', 'name', 'parameters']);
  assert.equal('handler' in declarations[0], false);
  assert.equal('enabled' in declarations[0], false);
  assert.equal('mutatesState' in declarations[0], false);
  assert.equal('permissionLevel' in declarations[0], false);

  const geminiTools = registry.getGeminiTools();
  assert.equal(geminiTools.length, 1);
  assert.deepEqual(geminiTools[0].functionDeclarations, declarations);

  const emptyRegistry = new ToolRegistry([makeSampleTool({ enabled: false })]);
  assert.deepEqual(emptyRegistry.getGeminiTools(), []);
});

// 6. Deep immutability of nested parameters
test('Enforces deep immutability of nested parameter schemas', () => {
  const inputTool = makeSampleTool();
  const registry = new ToolRegistry([inputTool]);

  // Mutating original input object after registration must not affect stored tool
  inputTool.parameters.properties.query.type = 'integer';
  inputTool.parameters.required.push('injected');

  const stored = registry.getTool('sample_lookup');
  assert.equal(stored.parameters.properties.query.type, 'string');
  assert.deepEqual(stored.parameters.required, ['query']);

  // Mutating returned tool or nested schema must throw in strict mode
  assert.throws(() => {
    stored.description = 'tampered';
  }, TypeError);
  assert.throws(() => {
    stored.parameters.properties.options.properties.limit.type = 'string';
  }, TypeError);
  assert.throws(() => {
    stored.parameters.required.push('tampered');
  }, TypeError);
});

console.log(`\n── Results: ${passed} passed, ${failed} failed ──────────────\n`);
process.exit(failed > 0 ? 1 : 0);
