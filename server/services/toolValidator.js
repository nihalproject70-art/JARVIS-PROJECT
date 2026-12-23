/**
 * J.A.R.V.I.S. – Tool Validator  (server/services/toolValidator.js)
 *
 * Reusable JSON Schema validation layer powered by Ajv that validates incoming
 * tool calls against registered tool definitions in an existing `ToolRegistry`.
 *
 * Responsibilities:
 *   - Validate incoming tool call structure (`name` and arguments object).
 *   - Look up tools from the injected `ToolRegistry` without storing tools.
 *   - Reject unknown and disabled tools.
 *   - Compile each tool's `parameters` JSON Schema once and cache the validator.
 *   - Validate arguments strictly with `allErrors: true` without mutating inputs.
 *   - Return sanitized, structured validation results.
 *   - Never execute tool handlers.
 */

import Ajv from 'ajv';

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function buildResult(valid, toolName, errors = []) {
  const normalizedName =
    typeof toolName === 'string' && toolName.trim() !== '' ? toolName.trim() : null;

  return {
    valid: Boolean(valid),
    toolName: normalizedName,
    errors: Array.isArray(errors) ? errors : [],
  };
}

/**
 * Convert an Ajv instancePath (JSON Pointer, e.g. "/options/limit") into a
 * readable dotted field path (e.g. "options.limit").
 *
 * @param {string} instancePath
 * @returns {string}
 */
function formatInstancePath(instancePath) {
  if (typeof instancePath !== 'string' || instancePath === '') {
    return '';
  }

  return instancePath
    .split('/')
    .slice(1)
    .map((segment) => segment.replace(/~1/g, '/').replace(/~0/g, '~'))
    .join('.');
}

/**
 * Sanitize an Ajv validation error object into a concise, safe message string
 * without exposing stack traces, schemas, or internal runtime details.
 *
 * @param {object} err
 * @returns {string}
 */
function formatAjvError(err) {
  if (!err || typeof err !== 'object') {
    return 'Invalid argument value.';
  }

  const path = formatInstancePath(err.instancePath);
  const keyword = typeof err.keyword === 'string' ? err.keyword : '';
  const params = err.params && typeof err.params === 'object' ? err.params : {};
  const rawMessage = typeof err.message === 'string' ? err.message.trim() : '';

  if (keyword === 'required' && typeof params.missingProperty === 'string') {
    const location = path ? ` at "${path}"` : '';
    return `Missing required property "${params.missingProperty}"${location}.`;
  }

  if (keyword === 'additionalProperties' && typeof params.additionalProperty === 'string') {
    const location = path ? ` at "${path}"` : '';
    return `Unexpected property "${params.additionalProperty}"${location}.`;
  }

  if (path) {
    return `Property "${path}" ${rawMessage || 'is invalid'}.`;
  }

  if (rawMessage) {
    return `${rawMessage.charAt(0).toUpperCase()}${rawMessage.slice(1)}.`;
  }

  return 'Arguments failed schema validation.';
}

/**
 * Create a reusable Tool Validator bound to an existing `ToolRegistry`.
 *
 * @param {{ toolRegistry: { getTool: Function } }} dependencies
 * @returns {{ validate: (toolCall: object) => { valid: boolean, toolName: string|null, errors: string[] } }}
 */
export function createToolValidator({ toolRegistry } = {}) {
  if (!toolRegistry || typeof toolRegistry.getTool !== 'function') {
    throw new Error('createToolValidator requires a valid toolRegistry with getTool().');
  }

  // Single shared Ajv instance with strict schema checking and full error reporting.
  // Mutation features (defaults, type coercion, additional property removal) are disabled.
  const ajv = new Ajv({
    allErrors: true,
    strict: true,
    useDefaults: false,
    removeAdditional: false,
    coerceTypes: false,
  });

  /** @type {Map<string, { schema: object, validateFn: import('ajv').ValidateFunction }>} */
  const compiledCache = new Map();

  /**
   * Retrieve or compile-and-cache an Ajv validator for a tool's schema.
   *
   * @param {string} toolName
   * @param {object} schema
   * @returns {{ ok: true, validateFn: import('ajv').ValidateFunction } | { ok: false, error: string }}
   */
  function getCompiledValidator(toolName, schema) {
    if (!isPlainObject(schema)) {
      return { ok: false, error: 'Tool parameter schema is invalid.' };
    }

    const cached = compiledCache.get(toolName);
    if (cached && cached.schema === schema) {
      return { ok: true, validateFn: cached.validateFn };
    }

    try {
      const validateFn = ajv.compile(schema);
      compiledCache.set(toolName, { schema, validateFn });
      return { ok: true, validateFn };
    } catch {
      return { ok: false, error: 'Tool parameter schema is invalid and could not be compiled.' };
    }
  }

  /**
   * Validate a single tool call against its registered JSON Schema.
   *
   * @param {{ id?: string, name: string, args?: object, arguments?: object }} toolCall
   * @returns {{ valid: boolean, toolName: string|null, errors: string[] }}
   */
  function validate(toolCall) {
    if (!isPlainObject(toolCall)) {
      return buildResult(false, null, ['Tool call must be a plain object.']);
    }

    if (typeof toolCall.name !== 'string' || toolCall.name.trim() === '') {
      return buildResult(false, null, ['Tool call must include a non-empty tool name.']);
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
      return buildResult(false, toolName, ['Tool call arguments must be a plain object.']);
    }

    let tool;
    try {
      tool = toolRegistry.getTool(toolName);
    } catch {
      return buildResult(false, toolName, ['Tool lookup failed.']);
    }

    if (!tool || typeof tool !== 'object') {
      return buildResult(false, toolName, [`Tool "${toolName}" is not registered.`]);
    }

    if (tool.enabled !== true) {
      return buildResult(false, toolName, [`Tool "${toolName}" is currently disabled.`]);
    }

    const compiled = getCompiledValidator(toolName, tool.parameters);
    if (!compiled.ok) {
      return buildResult(false, toolName, [compiled.error]);
    }

    try {
      const isValid = compiled.validateFn(rawArgs);
      if (isValid) {
        return buildResult(true, toolName, []);
      }

      const rawErrors = Array.isArray(compiled.validateFn.errors)
        ? compiled.validateFn.errors
        : [];
      const errors =
        rawErrors.length > 0
          ? rawErrors.map(formatAjvError)
          : ['Arguments failed schema validation.'];

      return buildResult(false, toolName, errors);
    } catch {
      return buildResult(false, toolName, ['Tool validation failed unexpectedly.']);
    }
  }

  return { validate };
}

export default createToolValidator;
