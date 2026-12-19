/**
 * J.A.R.V.I.S. – Model Registry  (server/config/modelRegistry.js)
 *
 * Central registry of all available AI model configurations.
 * Maintains model metadata, priority ordering, and enabled status.
 *
 * Responsibilities:
 *   - Store model name, provider, model ID, priority, enabled status and capabilities.
 *   - Return enabled models sorted by priority (1 = highest).
 *   - Prevent duplicate model IDs for the same provider.
 *   - Never store API keys.
 */

// ── Default model definitions ────────────────────────────────────────────────
// Priority 1 = highest; models are tried in ascending priority order.
const DEFAULT_MODELS = [
  {
    name:         'Gemini 3.5 Flash Lite',
    provider:     'Google',
    modelId:      'gemini-3.5-flash-lite',
    priority:     1,
    enabled:      true,
    capabilities: ['text-generation'],
  },
  {
    name:         'Gemini 3.1 Flash Lite',
    provider:     'Google',
    modelId:      'gemini-3.1-flash-lite',
    priority:     2,
    enabled:      true,
    capabilities: ['text-generation'],
  },
];

// ── Required fields for every model entry ────────────────────────────────────
const REQUIRED_FIELDS = ['name', 'provider', 'modelId', 'priority', 'enabled', 'capabilities'];

// ── Validation helpers ───────────────────────────────────────────────────────

/**
 * Validate a single model configuration object.
 * Throws a descriptive error if anything is wrong.
 *
 * @param {object} model
 * @param {number} index – position in the input array (for error messages)
 */
function validateModel(model, index) {
  if (!model || typeof model !== 'object') {
    throw new Error(`Model at index ${index} is not a valid object.`);
  }

  for (const field of REQUIRED_FIELDS) {
    if (!(field in model) || model[field] === undefined || model[field] === null) {
      throw new Error(
        `Model at index ${index} ("${model.name || 'unknown'}") is missing required field: "${field}".`
      );
    }
  }

  if (typeof model.name !== 'string' || model.name.trim() === '') {
    throw new Error(`Model at index ${index}: "name" must be a non-empty string.`);
  }
  if (typeof model.provider !== 'string' || model.provider.trim() === '') {
    throw new Error(`Model at index ${index}: "provider" must be a non-empty string.`);
  }
  if (typeof model.modelId !== 'string' || model.modelId.trim() === '') {
    throw new Error(`Model at index ${index}: "modelId" must be a non-empty string.`);
  }
  if (typeof model.priority !== 'number' || !Number.isFinite(model.priority) || model.priority < 1) {
    throw new Error(`Model at index ${index} ("${model.name}"): "priority" must be a positive integer.`);
  }
  if (typeof model.enabled !== 'boolean') {
    throw new Error(`Model at index ${index} ("${model.name}"): "enabled" must be a boolean.`);
  }
  if (!Array.isArray(model.capabilities) || model.capabilities.length === 0) {
    throw new Error(`Model at index ${index} ("${model.name}"): "capabilities" must be a non-empty array.`);
  }
}

/**
 * Check the full list for duplicate model IDs within the same provider.
 *
 * @param {object[]} models
 */
function checkDuplicates(models) {
  const seen = new Map(); // key = "provider::modelId"
  for (const m of models) {
    const key = `${m.provider}::${m.modelId}`;
    if (seen.has(key)) {
      throw new Error(
        `Duplicate model ID "${m.modelId}" for provider "${m.provider}". ` +
        `First registered as "${seen.get(key)}", duplicate is "${m.name}".`
      );
    }
    seen.set(key, m.name);
  }
}

// ── ModelRegistry class ──────────────────────────────────────────────────────

class ModelRegistry {
  /** @type {object[]} All registered models (enabled + disabled). */
  #models = [];

  /**
   * @param {object[]} [modelDefinitions] – optional override; defaults to DEFAULT_MODELS.
   */
  constructor(modelDefinitions) {
    const definitions = modelDefinitions ?? DEFAULT_MODELS;

    if (!Array.isArray(definitions) || definitions.length === 0) {
      throw new Error('ModelRegistry requires at least one model definition.');
    }

    // Validate every entry
    definitions.forEach((m, i) => validateModel(m, i));

    // Check for duplicate provider+modelId combinations
    checkDuplicates(definitions);

    // Store sorted by priority (ascending = highest priority first)
    this.#models = [...definitions].sort((a, b) => a.priority - b.priority);

    // Freeze each stored model to prevent accidental mutation
    this.#models.forEach(Object.freeze);
  }

  /**
   * Return all registered models (enabled and disabled), sorted by priority.
   * @returns {object[]}
   */
  getAllModels() {
    return [...this.#models];
  }

  /**
   * Return only enabled models, sorted by priority (ascending).
   * @returns {object[]}
   */
  getEnabledModels() {
    return this.#models.filter(m => m.enabled);
  }

  /**
   * Return the highest-priority enabled model, or null if none are enabled.
   * @returns {object|null}
   */
  getPrimaryModel() {
    return this.getEnabledModels()[0] ?? null;
  }

  /**
   * Return enabled model IDs in priority order.
   * Useful for building a fallback list for API calls.
   * @returns {string[]}
   */
  getEnabledModelIds() {
    return this.getEnabledModels().map(m => m.modelId);
  }

  /**
   * Look up a model by its modelId (across all providers).
   * @param {string} modelId
   * @returns {object|null}
   */
  getModelById(modelId) {
    return this.#models.find(m => m.modelId === modelId) ?? null;
  }

  /**
   * Summary string for startup logging (no secrets).
   * @returns {string}
   */
  toSummary() {
    const lines = this.#models.map(m => {
      const status = m.enabled ? '✓ enabled' : '✗ disabled';
      return `  [P${m.priority}] ${m.name} (${m.modelId}) – ${status}`;
    });
    return `Model Registry (${this.#models.length} model(s)):\n${lines.join('\n')}`;
  }
}

// ── Singleton instance ───────────────────────────────────────────────────────
// Built from the defaults. If the registry fails to initialise, the error
// propagates immediately so the server never starts in a broken state.
const registry = new ModelRegistry();

// ── Exports ──────────────────────────────────────────────────────────────────
export default registry;
export { ModelRegistry };
