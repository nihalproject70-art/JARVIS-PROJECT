/**
 * J.A.R.V.I.S. – Tool Executor Tests  (server/services/toolExecutor.test.js)
 *
 * Run with:  node server/services/toolExecutor.test.js
 */

import assert from 'node:assert/strict';
import { ToolRegistry } from './toolRegistry.js';
import { createToolExecutor } from './toolExecutor.js';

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

function makeTool(overrides = {}) {
  return {
    name: 'sample_tool',
    description: 'Sample tool for executor tests.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
      },
    },
    enabled: true,
    mutatesState: false,
    permissionLevel: 'read',
    handler: async (args) => ({ echoed: args }),
    ...overrides,
  };
}

console.log('\n── Tool Executor Tests ─────────────────────────────\n');

await test('0. Validates toolRegistry dependency on creation', () => {
  assert.throws(() => createToolExecutor(), /toolRegistry/i);
  assert.throws(() => createToolExecutor({}), /toolRegistry/i);
  assert.throws(() => createToolExecutor({ toolRegistry: null }), /toolRegistry/i);
  assert.throws(() => createToolExecutor({ toolRegistry: {} }), /getTool/i);
});

await test('1. Successful execution of get_model_status using a mocked handler', async () => {
  const mockedStatus = {
    available: true,
    activeModel: { name: 'Gemini 2.5 Flash', modelId: 'gemini-2.5-flash', priority: 1 },
    models: [],
    exhaustedCount: 0,
  };

  let receivedArgs = null;
  const registry = new ToolRegistry([
    makeTool({
      name: 'get_model_status',
      description: 'Get current model status.',
      parameters: { type: 'object', properties: {} },
      handler: async (args) => {
        receivedArgs = args;
        return mockedStatus;
      },
    }),
  ]);

  const executor = createToolExecutor({ toolRegistry: registry });
  const outcome = await executor.execute({ id: 'call_1', name: 'get_model_status', args: {} });

  assert.deepEqual(receivedArgs, {});
  assert.deepEqual(outcome, {
    ok: true,
    id: 'call_1',
    toolName: 'get_model_status',
    result: mockedStatus,
    error: null,
  });
});

await test('2. Successful execution of another registered tool', async () => {
  const registry = new ToolRegistry([
    makeTool({
      name: 'lookup_weather',
      parameters: {
        type: 'object',
        properties: { city: { type: 'string' } },
      },
      handler: (args) => ({ city: args.city, tempC: 24 }),
    }),
  ]);

  const executor = createToolExecutor({ toolRegistry: registry });
  const outcome = await executor.execute({
    name: 'lookup_weather',
    args: { city: 'Chennai' },
  });

  assert.deepEqual(outcome, {
    ok: true,
    toolName: 'lookup_weather',
    result: { city: 'Chennai', tempC: 24 },
    error: null,
  });
});

await test('3. Unknown tool rejection', async () => {
  const registry = new ToolRegistry();
  const executor = createToolExecutor({ toolRegistry: registry });

  const outcome = await executor.execute({ name: 'nonexistent_tool', args: {} });

  assert.equal(outcome.ok, false);
  assert.equal(outcome.toolName, 'nonexistent_tool');
  assert.equal(outcome.result, null);
  assert.equal(outcome.error.code, 'TOOL_NOT_FOUND');
});

await test('4. Disabled tool rejection', async () => {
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

  const executor = createToolExecutor({ toolRegistry: registry });
  const outcome = await executor.execute({ name: 'disabled_tool', args: {} });

  assert.equal(handlerCalled, false);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.toolName, 'disabled_tool');
  assert.equal(outcome.result, null);
  assert.equal(outcome.error.code, 'TOOL_DISABLED');
});

await test('5. Missing tool name', async () => {
  const registry = new ToolRegistry([makeTool()]);
  const executor = createToolExecutor({ toolRegistry: registry });

  for (const badCall of [null, undefined, 'sample_tool', {}, { name: '' }, { name: '   ' }, { name: 123 }]) {
    const outcome = await executor.execute(badCall);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.result, null);
    assert.ok(
      outcome.error.code === 'INVALID_TOOL_CALL' || outcome.error.code === 'INVALID_TOOL_NAME'
    );
  }
});

await test('6. Invalid arguments', async () => {
  let handlerCalled = false;
  const registry = new ToolRegistry([
    makeTool({
      name: 'arg_check_tool',
      handler: () => {
        handlerCalled = true;
        return { ok: true };
      },
    }),
  ]);

  const executor = createToolExecutor({ toolRegistry: registry });

  for (const badArgs of [null, 'string-args', 42, true, ['array-arg']]) {
    const outcome = await executor.execute({ name: 'arg_check_tool', args: badArgs });
    assert.equal(handlerCalled, false);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.toolName, 'arg_check_tool');
    assert.equal(outcome.result, null);
    assert.equal(outcome.error.code, 'INVALID_ARGUMENTS');
  }
});

await test('7. Handler throwing an error', async () => {
  const registry = new ToolRegistry([
    makeTool({
      name: 'throwing_tool',
      handler: () => {
        throw new Error('Unexpected failure');
      },
    }),
  ]);

  const executor = createToolExecutor({ toolRegistry: registry });
  const outcome = await executor.execute({ name: 'throwing_tool', args: {} });

  assert.equal(outcome.ok, false);
  assert.equal(outcome.toolName, 'throwing_tool');
  assert.equal(outcome.result, null);
  assert.equal(outcome.error.code, 'EXECUTION_FAILED');
  assert.equal(outcome.error.message, 'Tool execution failed.');
});

await test('8. Asynchronous handler execution', async () => {
  const registry = new ToolRegistry([
    makeTool({
      name: 'async_tool',
      handler: async (args) => {
        await new Promise((resolve) => setTimeout(resolve, 15));
        return { delayed: true, input: args.query };
      },
    }),
  ]);

  const executor = createToolExecutor({ toolRegistry: registry });
  const outcome = await executor.execute({ name: 'async_tool', args: { query: 'ping' } });

  assert.deepEqual(outcome, {
    ok: true,
    toolName: 'async_tool',
    result: { delayed: true, input: 'ping' },
    error: null,
  });
});

await test('9. Tool Executor does not modify or register tools in the registry', async () => {
  const registry = new ToolRegistry([makeTool({ name: 'existing_tool' })]);
  let registerCalled = false;
  const originalRegister = registry.register.bind(registry);
  registry.register = (...args) => {
    registerCalled = true;
    return originalRegister(...args);
  };

  const beforeTools = registry.getEnabledTools().map((t) => t.name);
  const executor = createToolExecutor({ toolRegistry: registry });

  await executor.execute({ name: 'existing_tool', args: {} });
  await executor.execute({ name: 'unknown_tool', args: {} });

  const afterTools = registry.getEnabledTools().map((t) => t.name);
  assert.equal(registerCalled, false);
  assert.deepEqual(afterTools, beforeTools);
  assert.equal(registry.hasTool('unknown_tool'), false);
});

await test('10. Sensitive internal error information is not exposed', async () => {
  const registry = new ToolRegistry([
    makeTool({
      name: 'leaky_tool',
      handler: async () => {
        const err = new Error(
          'Failure at C:\\Users\\ELCOT\\secret\\firebase-adminsdk.json key=AIzaSySECRET_KEY_12345 client_email=jarvis@secret.iam.gserviceaccount.com'
        );
        err.stack = 'Error: secret\n    at C:\\Users\\ELCOT\\Desktop\\JARVIS PROJECT\\server\\index.js:99:1';
        throw err;
      },
    }),
  ]);

  const executor = createToolExecutor({ toolRegistry: registry });
  const outcome = await executor.execute({ name: 'leaky_tool', args: {} });
  const serialized = JSON.stringify(outcome);

  assert.equal(outcome.ok, false);
  assert.equal(outcome.error.code, 'EXECUTION_FAILED');
  assert.equal(serialized.includes('AIzaSy'), false);
  assert.equal(serialized.includes('firebase-adminsdk'), false);
  assert.equal(serialized.includes('gserviceaccount.com'), false);
  assert.equal(serialized.includes('C:\\Users\\'), false);
  assert.equal(serialized.includes('stack'), false);
  assert.equal(serialized.includes('index.js:99'), false);
});

console.log(`\n── Results: ${passed} passed, ${failed} failed ──────────────\n`);
if (failed > 0) {
  process.exitCode = 1;
}
