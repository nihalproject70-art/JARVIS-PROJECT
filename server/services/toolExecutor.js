/**
 * J.A.R.V.I.S. – Tool Executor  (server/services/toolExecutor.js)
 *
 * Reusable execution layer that looks up registered tools in an existing
 * `ToolRegistry`, validates the incoming tool call envelope, checks tool
 * availability, and executes the tool handler safely.
 *
 * Responsibilities:
 *   - Validate incoming tool call structure (`name` and arguments object).
 *   - Retrieve tools from the provided `ToolRegistry` without storing tools.
 *   - Reject unknown or disabled tools.
 *   - Execute handlers asynchronously and return a consistent result envelope.
 *   - Catch all handler errors without leaking sensitive backend details.
 */

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function buildErrorResult(toolName, code, message, id) {
  const response = {
    ok: false,
    toolName: typeof toolName === 'string' && toolName.trim() !== '' ? toolName.trim() : null,
    result: null,
    error: {
      code,
      message,
    },
  };

  if (typeof id === 'string' && id.trim() !== '') {
    response.id = id;
  }

  return response;
}

function buildSuccessResult(toolName, result, id) {
  const response = {
    ok: true,
    toolName,
    result,
    error: null,
  };

  if (typeof id === 'string' && id.trim() !== '') {
    response.id = id;
  }

  return response;
}

/**
 * Create a reusable Tool Executor bound to an existing `ToolRegistry`.
 *
 * @param {{ toolRegistry: { getTool: Function } }} dependencies
 * @returns {{ execute: (toolCall: object) => Promise<object> }}
 */
export function createToolExecutor({ toolRegistry } = {}) {
  if (!toolRegistry || typeof toolRegistry.getTool !== 'function') {
    throw new Error('createToolExecutor requires a valid toolRegistry with getTool().');
  }

  /**
   * Validate and execute a single tool call against the Tool Registry.
   *
   * @param {{ id?: string, name: string, args?: object, arguments?: object }} toolCall
   * @returns {Promise<{ ok: boolean, toolName: string|null, id?: string, result: unknown, error: { code: string, message: string }|null }>}
   */
  async function execute(toolCall) {
    if (!isPlainObject(toolCall)) {
      return buildErrorResult(null, 'INVALID_TOOL_CALL', 'Tool call must be a plain object.');
    }

    const callId = typeof toolCall.id === 'string' ? toolCall.id : undefined;

    if (typeof toolCall.name !== 'string' || toolCall.name.trim() === '') {
      return buildErrorResult(null, 'INVALID_TOOL_NAME', 'Tool call must include a non-empty tool name.', callId);
    }

    const toolName = toolCall.name.trim();

    // Accept `args` (Gemini SDK standard) or `arguments` fallback; default omitted args to `{}`.
    let rawArgs;
    if (toolCall.args !== undefined) {
      rawArgs = toolCall.args;
    } else if (toolCall.arguments !== undefined) {
      rawArgs = toolCall.arguments;
    } else {
      rawArgs = {};
    }

    if (!isPlainObject(rawArgs)) {
      return buildErrorResult(toolName, 'INVALID_ARGUMENTS', 'Tool call arguments must be a plain object.', callId);
    }

    const tool = toolRegistry.getTool(toolName);
    if (!tool) {
      return buildErrorResult(toolName, 'TOOL_NOT_FOUND', `Tool "${toolName}" is not registered.`, callId);
    }

    if (tool.enabled !== true) {
      return buildErrorResult(toolName, 'TOOL_DISABLED', `Tool "${toolName}" is currently disabled.`, callId);
    }

    if (typeof tool.handler !== 'function') {
      return buildErrorResult(toolName, 'EXECUTION_FAILED', 'Tool execution failed.', callId);
    }

    try {
      const result = await tool.handler(rawArgs);
      return buildSuccessResult(toolName, result, callId);
    } catch {
      // Never expose raw error messages, stack traces, paths, or credentials.
      return buildErrorResult(toolName, 'EXECUTION_FAILED', 'Tool execution failed.', callId);
    }
  }

  return { execute };
}

export default createToolExecutor;
