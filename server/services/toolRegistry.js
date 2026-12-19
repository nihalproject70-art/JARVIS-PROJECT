/**
 * J.A.R.V.I.S. – Tool Registry  (server/services/toolRegistry.js)
 *
 * Central registry for agentic tool definitions and Gemini function declarations.
 *
 * Responsibilities:
 *   - Store validated tool definitions in an internal Map keyed by tool name.
 *   - Prevent duplicate tool registrations.
 *   - Deep-freeze parameter schemas so stored definitions are immutable.
 *   - Generate Gemini-compatible function declarations (without exposing handlers
 *     or internal permission metadata).
 *   - Never execute tool handlers.
 */

const TOOL_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/;
const ALLOWED_PERMISSION_LEVELS = new Set(['read', 'write', 'delete']);
const ALLOWED_SCHEMA_TYPES = new Set([
  'object',
  'string',
  'number',
  'integer',
  'boolean',
  'array',
]);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Recursively clone and freeze plain objects/arrays so callers cannot mutate
 * stored schemas either through the input reference or returned references.
 *
 * @template T
 * @param {T} value
 * @returns {T}
 */
function deepCloneAndFreeze(value) {
  if (Array.isArray(value)) {
    return Object.freeze(value.map((item) => deepCloneAndFreeze(item)));
  }
  if (isPlainObject(value)) {
    const cloned = {};
    for (const [key, val] of Object.entries(value)) {
      cloned[key] = deepCloneAndFreeze(val);
    }
    return Object.freeze(cloned);
  }
  return value;
}

/**
 * Recursively validate a JSON Schema node using lowercase types.
 *
 * @param {unknown} schema
 * @param {string} pathLabel
 */
function validateSchemaNode(schema, pathLabel) {
  if (!isPlainObject(schema)) {
    throw new Error(`Tool parameter schema at "${pathLabel}" must be an object.`);
  }

  if (schema.type !== undefined) {
    if (typeof schema.type !== 'string' || !ALLOWED_SCHEMA_TYPES.has(schema.type)) {
      throw new Error(
        `Tool parameter schema at "${pathLabel}" must use a lowercase JSON Schema type (${[...ALLOWED_SCHEMA_TYPES].join(', ')}).`
      );
    }
  }

  if (schema.properties !== undefined) {
    if (!isPlainObject(schema.properties)) {
      throw new Error(`Tool parameter schema "${pathLabel}.properties" must be an object.`);
    }
    for (const [propName, propSchema] of Object.entries(schema.properties)) {
      validateSchemaNode(propSchema, `${pathLabel}.properties.${propName}`);
    }
  }

  if (schema.items !== undefined) {
    validateSchemaNode(schema.items, `${pathLabel}.items`);
  }

  if (schema.required !== undefined) {
    if (
      !Array.isArray(schema.required) ||
      schema.required.some((item) => typeof item !== 'string' || item.trim() === '')
    ) {
      throw new Error(`Tool parameter schema "${pathLabel}.required" must be an array of non-empty strings.`);
    }
  }
}

/**
 * Validate and normalize a single tool definition.
 *
 * @param {object} toolDef
 * @returns {object}
 */
function validateAndNormalizeTool(toolDef) {
  if (!isPlainObject(toolDef)) {
    throw new Error('Tool definition must be a plain object.');
  }

  const {
    name,
    description,
    parameters,
    handler,
    enabled = true,
    mutatesState = false,
    permissionLevel,
  } = toolDef;

  if (typeof name !== 'string' || !TOOL_NAME_RE.test(name)) {
    throw new Error(
      'Tool "name" must be 1-64 chars, start with a letter or underscore, and contain only letters, digits, underscores, or hyphens.'
    );
  }

  if (typeof description !== 'string' || description.trim() === '') {
    throw new Error(`Tool "${name}": "description" must be a non-empty string.`);
  }

  if (!isPlainObject(parameters) || parameters.type !== 'object') {
    throw new Error(`Tool "${name}": "parameters" must be an object schema with type "object".`);
  }
  validateSchemaNode(parameters, `${name}.parameters`);

  if (typeof handler !== 'function') {
    throw new Error(`Tool "${name}": "handler" must be a function.`);
  }

  if (typeof enabled !== 'boolean') {
    throw new Error(`Tool "${name}": "enabled" must be a boolean.`);
  }

  if (typeof mutatesState !== 'boolean') {
    throw new Error(`Tool "${name}": "mutatesState" must be a boolean.`);
  }

  const resolvedPermission = permissionLevel ?? (mutatesState ? 'write' : 'read');
  if (typeof resolvedPermission !== 'string' || !ALLOWED_PERMISSION_LEVELS.has(resolvedPermission)) {
    throw new Error(
      `Tool "${name}": "permissionLevel" must be one of: ${[...ALLOWED_PERMISSION_LEVELS].join(', ')}.`
    );
  }

  return Object.freeze({
    name,
    description: description.trim(),
    parameters: deepCloneAndFreeze(parameters),
    handler,
    enabled,
    mutatesState,
    permissionLevel: resolvedPermission,
  });
}

class ToolRegistry {
  /** @type {Map<string, object>} */
  #tools = new Map();

  /**
   * @param {Array<object>} [initialTools]
   */
  constructor(initialTools = []) {
    if (!Array.isArray(initialTools)) {
      throw new Error('ToolRegistry initialTools must be an array.');
    }
    for (const toolDef of initialTools) {
      this.register(toolDef);
    }
  }

  /**
   * Register a validated tool definition. Rejects duplicates.
   *
   * @param {object} toolDefinition
   * @returns {object} Frozen stored tool definition
   */
  register(toolDefinition) {
    const normalized = validateAndNormalizeTool(toolDefinition);

    if (this.#tools.has(normalized.name)) {
      throw new Error(`Duplicate tool registration: "${normalized.name}" is already registered.`);
    }

    this.#tools.set(normalized.name, normalized);
    return normalized;
  }

  /**
   * Look up a registered tool by exact name.
   *
   * @param {string} name
   * @returns {object|null}
   */
  getTool(name) {
    if (typeof name !== 'string' || !name) return null;
    return this.#tools.get(name) ?? null;
  }

  /**
   * Check whether a tool is registered under the given name.
   *
   * @param {string} name
   * @returns {boolean}
   */
  hasTool(name) {
    if (typeof name !== 'string' || !name) return false;
    return this.#tools.has(name);
  }

  /**
   * Return all enabled tools in registration order.
   *
   * @returns {Array<object>}
   */
  getEnabledTools() {
    return [...this.#tools.values()].filter((tool) => tool.enabled);
  }

  /**
   * Generate Gemini FunctionDeclaration objects for all enabled tools,
   * omitting internal handler and permission metadata.
   *
   * @returns {Array<{ name: string, description: string, parameters: object }>}
   */
  getGeminiFunctionDeclarations() {
    return this.getEnabledTools().map((tool) =>
      Object.freeze({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      })
    );
  }

  /**
   * Generate the `tools` array expected by both `@google/genai` and
   * `@google/generative-ai`, or `[]` when no tools are enabled.
   *
   * @returns {Array<{ functionDeclarations: Array<object> }>}
   */
  getGeminiTools() {
    const functionDeclarations = this.getGeminiFunctionDeclarations();
    if (functionDeclarations.length === 0) {
      return [];
    }
    return [{ functionDeclarations }];
  }
}

export { ToolRegistry };
export default ToolRegistry;
