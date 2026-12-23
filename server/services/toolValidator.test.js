/**
 * J.A.R.V.I.S. – Tool Validator Tests  (server/services/toolValidator.test.js)
 *
 * Run with:  node server/services/toolValidator.test.js
 */

import assert from 'node:assert/strict';
import Ajv from 'ajv';
import { ToolRegistry } from './toolRegistry.js';
import { createToolValidator } from './toolValidator.js';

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

function makeTool(overrides = {}) {
  return {
    name: 'sample_tool',
    description: 'Sample tool for validator tests.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
        includeArchived: { type: 'boolean' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    enabled: true,
    mutatesState: false,
    permissionLevel: 'read',
    handler: () => ({ ok: true }),
    ...overrides,
  };
}

console.log('\n── Tool Validator Tests ────────────────────────────\n');

test('0. Validates toolRegistry dependency on creation', () => {
  assert.throws(() => createToolValidator(), /toolRegistry/i);
  assert.throws(() => createToolValidator({}), /toolRegistry/i);
  assert.throws(() => createToolValidator({ toolRegistry: null }), /toolRegistry/i);
  assert.throws(() => createToolValidator({ toolRegistry: {} }), /getTool/i);
});

test('1. Valid arguments pass validation', () => {
  const registry = new ToolRegistry([makeTool()]);
  const validator = createToolValidator({ toolRegistry: registry });

  const res1 = validator.validate({
    name: 'sample_tool',
    args: { query: 'status', limit: 10, includeArchived: false },
  });
  assert.deepEqual(res1, {
    valid: true,
    toolName: 'sample_tool',
    errors: [],
  });

  // Also accepts `arguments` fallback key
  const res2 = validator.validate({
    name: 'sample_tool',
    arguments: { query: 'report' },
  });
  assert.deepEqual(res2, {
    valid: true,
    toolName: 'sample_tool',
    errors: [],
  });

  // Works for zero-arg tool with omitted args
  const emptyArgRegistry = new ToolRegistry([
    makeTool({
      name: 'get_model_status',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    }),
  ]);
  const emptyArgValidator = createToolValidator({ toolRegistry: emptyArgRegistry });
  assert.deepEqual(emptyArgValidator.validate({ name: 'get_model_status' }), {
    valid: true,
    toolName: 'get_model_status',
    errors: [],
  });
});

test('2. Wrong data types fail validation', () => {
  const registry = new ToolRegistry([makeTool()]);
  const validator = createToolValidator({ toolRegistry: registry });

  const result = validator.validate({
    name: 'sample_tool',
    args: { query: 123, limit: '10', includeArchived: 'yes' },
  });

  assert.equal(result.valid, false);
  assert.equal(result.toolName, 'sample_tool');
  assert.equal(result.errors.length, 3);
  assert.ok(result.errors.some((e) => e.includes('query') && e.includes('string')));
  assert.ok(result.errors.some((e) => e.includes('limit') && e.includes('integer')));
  assert.ok(result.errors.some((e) => e.includes('includeArchived') && e.includes('boolean')));
});

test('3. Missing required properties fail validation', () => {
  const registry = new ToolRegistry([makeTool()]);
  const validator = createToolValidator({ toolRegistry: registry });

  const result = validator.validate({
    name: 'sample_tool',
    args: { limit: 5 },
  });

  assert.equal(result.valid, false);
  assert.equal(result.toolName, 'sample_tool');
  assert.equal(result.errors.length, 1);
  assert.ok(result.errors[0].includes('Missing required property "query"'));
});

test('4. Values exceeding maximum fail validation', () => {
  const registry = new ToolRegistry([makeTool()]);
  const validator = createToolValidator({ toolRegistry: registry });

  const result = validator.validate({
    name: 'sample_tool',
    args: { query: 'hello', limit: 51 },
  });

  assert.equal(result.valid, false);
  assert.equal(result.toolName, 'sample_tool');
  assert.equal(result.errors.length, 1);
  assert.ok(result.errors[0].includes('limit'));
  assert.ok(result.errors[0].includes('50'));
});

test('5. Values below minimum fail validation', () => {
  const registry = new ToolRegistry([makeTool()]);
  const validator = createToolValidator({ toolRegistry: registry });

  const result = validator.validate({
    name: 'sample_tool',
    args: { query: 'hello', limit: 0 },
  });

  assert.equal(result.valid, false);
  assert.equal(result.toolName, 'sample_tool');
  assert.equal(result.errors.length, 1);
  assert.ok(result.errors[0].includes('limit'));
  assert.ok(result.errors[0].includes('1'));
});

test('6. Unexpected properties fail when additionalProperties is false', () => {
  const registry = new ToolRegistry([makeTool()]);
  const validator = createToolValidator({ toolRegistry: registry });

  const result = validator.validate({
    name: 'sample_tool',
    args: { query: 'hello', extraField: 'not-allowed' },
  });

  assert.equal(result.valid, false);
  assert.equal(result.toolName, 'sample_tool');
  assert.equal(result.errors.length, 1);
  assert.ok(result.errors[0].includes('Unexpected property "extraField"'));
});

test('7. Unknown tool is rejected', () => {
  const registry = new ToolRegistry([makeTool()]);
  const validator = createToolValidator({ toolRegistry: registry });

  const result = validator.validate({
    name: 'nonexistent_tool',
    args: {},
  });

  assert.deepEqual(result, {
    valid: false,
    toolName: 'nonexistent_tool',
    errors: ['Tool "nonexistent_tool" is not registered.'],
  });
});

test('8. Disabled tool is rejected', () => {
  let handlerCalled = false;
  const registry = new ToolRegistry([
    makeTool({
      name: 'disabled_tool',
      enabled: false,
      handler: () => {
        handlerCalled = true;
        return { ok: true };
      },
    }),
  ]);
  const validator = createToolValidator({ toolRegistry: registry });

  const result = validator.validate({
    name: 'disabled_tool',
    args: { query: 'hello' },
  });

  assert.equal(handlerCalled, false);
  assert.deepEqual(result, {
    valid: false,
    toolName: 'disabled_tool',
    errors: ['Tool "disabled_tool" is currently disabled.'],
  });
});

test('9. Multiple simultaneous validation errors are all returned', () => {
  const registry = new ToolRegistry([makeTool()]);
  const validator = createToolValidator({ toolRegistry: registry });

  const result = validator.validate({
    name: 'sample_tool',
    args: {
      // missing required `query`
      limit: 999,
      includeArchived: 'nope',
      surprise: true,
    },
  });

  assert.equal(result.valid, false);
  assert.equal(result.toolName, 'sample_tool');
  assert.ok(result.errors.length >= 4, `Expected >= 4 errors, got ${result.errors.length}`);
  assert.ok(result.errors.some((e) => e.includes('query')));
  assert.ok(result.errors.some((e) => e.includes('limit')));
  assert.ok(result.errors.some((e) => e.includes('includeArchived')));
  assert.ok(result.errors.some((e) => e.includes('surprise')));
});

test('10. Malformed tool-call inputs fail cleanly without leaking internals', () => {
  const registry = new ToolRegistry([makeTool()]);
  const validator = createToolValidator({ toolRegistry: registry });

  const badCalls = [null, undefined, 'sample_tool', 42, ['sample_tool'], {}, { name: '' }, { name: '   ' }, { name: 123 }];
  for (const badCall of badCalls) {
    const result = validator.validate(badCall);
    assert.equal(result.valid, false);
    assert.equal(result.toolName, null);
    assert.ok(Array.isArray(result.errors) && result.errors.length > 0);
  }

  for (const badArgs of [null, 'string', 42, true, ['array']]) {
    const result = validator.validate({ name: 'sample_tool', args: badArgs });
    assert.equal(result.valid, false);
    assert.equal(result.toolName, 'sample_tool');
    assert.deepEqual(result.errors, ['Tool call arguments must be a plain object.']);
  }
});

test('11. Invalid schema and lookup errors are handled safely', () => {
  const badSchemaRegistry = {
    getTool(name) {
      if (name === 'strict_fail') {
        return {
          name: 'strict_fail',
          enabled: true,
          parameters: {
            type: 'object',
            unknownStrictKeyword: true,
            properties: {},
          },
          handler: () => {},
        };
      }
      if (name === 'missing_schema') {
        return {
          name: 'missing_schema',
          enabled: true,
          parameters: 'not-an-object',
          handler: () => {},
        };
      }
      if (name === 'throwing_lookup') {
        throw new Error('SECRET_DB_PASSWORD=super_secret at C:\\private\\key.json');
      }
      return null;
    },
  };

  const validator = createToolValidator({ toolRegistry: badSchemaRegistry });

  const r1 = validator.validate({ name: 'strict_fail', args: {} });
  assert.equal(r1.valid, false);
  assert.equal(r1.toolName, 'strict_fail');
  assert.deepEqual(r1.errors, ['Tool parameter schema is invalid and could not be compiled.']);

  const r2 = validator.validate({ name: 'missing_schema', args: {} });
  assert.equal(r2.valid, false);
  assert.equal(r2.toolName, 'missing_schema');
  assert.deepEqual(r2.errors, ['Tool parameter schema is invalid.']);

  const r3 = validator.validate({ name: 'throwing_lookup', args: {} });
  assert.equal(r3.valid, false);
  assert.equal(r3.toolName, 'throwing_lookup');
  assert.deepEqual(r3.errors, ['Tool lookup failed.']);
  assert.equal(JSON.stringify(r3).includes('SECRET_DB_PASSWORD'), false);
  assert.equal(JSON.stringify(r3).includes('C:\\private'), false);
});

test('12. Original tool-call arguments remain unchanged', () => {
  const registry = new ToolRegistry([
    makeTool({
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          limit: { type: 'integer', minimum: 1, maximum: 50, default: 10 },
        },
        required: ['query'],
        additionalProperties: false,
      },
    }),
  ]);
  const validator = createToolValidator({ toolRegistry: registry });

  const argsWithDefault = { query: 'test' };
  const validResult = validator.validate({ name: 'sample_tool', args: argsWithDefault });
  assert.equal(validResult.valid, true);
  assert.deepEqual(argsWithDefault, { query: 'test' });
  assert.equal('limit' in argsWithDefault, false, 'Defaults must not be injected');

  const argsWithExtra = { query: 'test', limit: '5', extra: 'keep-me' };
  const snapshot = { ...argsWithExtra };
  const invalidResult = validator.validate({ name: 'sample_tool', args: argsWithExtra });
  assert.equal(invalidResult.valid, false);
  assert.deepEqual(argsWithExtra, snapshot, 'Original arguments must not be coerced or stripped');
});

test('13. Tool handlers are never executed by the validator', () => {
  let callCount = 0;
  const registry = new ToolRegistry([
    makeTool({
      handler: () => {
        callCount++;
        return { executed: true };
      },
    }),
  ]);
  const validator = createToolValidator({ toolRegistry: registry });

  const r1 = validator.validate({ name: 'sample_tool', args: { query: 'ok' } });
  const r2 = validator.validate({ name: 'sample_tool', args: { query: 123 } });
  const r3 = validator.validate({ name: 'sample_tool', args: {} });

  assert.equal(r1.valid, true);
  assert.equal(r2.valid, false);
  assert.equal(r3.valid, false);
  assert.equal(callCount, 0);
});

test('14. Compiled schemas are cached and reused across validations', () => {
  const originalCompile = Ajv.prototype.compile;
  let compileCount = 0;

  Ajv.prototype.compile = function patchedCompile(...args) {
    compileCount++;
    return originalCompile.apply(this, args);
  };

  try {
    const registry = new ToolRegistry([
      makeTool({ name: 'tool_a' }),
      makeTool({ name: 'tool_b' }),
    ]);
    const validator = createToolValidator({ toolRegistry: registry });

    validator.validate({ name: 'tool_a', args: { query: 'first' } });
    validator.validate({ name: 'tool_a', args: { query: 'second' } });
    validator.validate({ name: 'tool_a', args: { limit: 999 } });
    assert.equal(compileCount, 1, 'tool_a schema should be compiled only once');

    validator.validate({ name: 'tool_b', args: { query: 'first' } });
    validator.validate({ name: 'tool_b', args: { query: 'second' } });
    assert.equal(compileCount, 2, 'tool_b schema should be compiled only once');
  } finally {
    Ajv.prototype.compile = originalCompile;
  }
});

console.log(`\n── Results: ${passed} passed, ${failed} failed ──────────────\n`);
if (failed > 0) {
  process.exitCode = 1;
}
