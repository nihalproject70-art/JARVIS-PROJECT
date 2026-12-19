/**
 * J.A.R.V.I.S. – Model Manager  (server/services/modelManager.js)
 *
 * Selects a single eligible AI model from the Model Registry based on
 * enabled status and priority order.
 *
 * Responsibilities:
 *   - Read model configurations from the central Model Registry.
 *   - Select only the highest-priority enabled model per request.
 *   - Support excluding specific model IDs when selecting an eligible model.
 *   - Reject empty or fully disabled registries with clear errors.
 *   - Never store API keys or make external API calls.
 */

import defaultRegistry from '../config/modelRegistry.js';

/**
 * Normalize exclusion input into a Set of model IDs.
 *
 * @param {string|string[]|Set<string>} [exclude]
 * @returns {Set<string>}
 */
function normalizeExcludedIds(exclude) {
  if (!exclude) return new Set();
  if (typeof exclude === 'string') {
    const trimmed = exclude.trim();
    return trimmed ? new Set([trimmed]) : new Set();
  }
  if (exclude instanceof Set) {
    return new Set(
      [...exclude].filter(id => typeof id === 'string' && id.trim() !== '')
    );
  }
  if (Array.isArray(exclude)) {
    return new Set(
      exclude.filter(id => typeof id === 'string' && id.trim() !== '')
    );
  }
  throw new Error('excludeModelIds must be a string, array of strings, or Set.');
}

class ModelManager {
  #registry;

  /**
   * @param {object} [registry] – ModelRegistry instance; defaults to singleton registry.
   */
  constructor(registry = defaultRegistry) {
    if (
      !registry ||
      typeof registry.getAllModels !== 'function' ||
      typeof registry.getEnabledModels !== 'function'
    ) {
      throw new Error(
        'ModelManager requires a valid ModelRegistry with getAllModels() and getEnabledModels().'
      );
    }
    this.#registry = registry;
  }

  /**
   * Return all enabled models from the registry, sorted by ascending priority,
   * optionally excluding specific model IDs.
   *
   * @param {{ excludeModelIds?: string|string[]|Set<string> }} [options]
   * @returns {object[]}
   */
  getEligibleModels(options = {}) {
    const allModels = this.#registry.getAllModels();
    if (!Array.isArray(allModels) || allModels.length === 0) {
      throw new Error('Model registry is empty. At least one model must be registered.');
    }

    const enabledModels = this.#registry
      .getEnabledModels()
      .filter(model => model && model.enabled === true)
      .sort((a, b) => a.priority - b.priority);

    if (enabledModels.length === 0) {
      throw new Error('No enabled models are available in the model registry.');
    }

    const excludedIds = normalizeExcludedIds(options.excludeModelIds);
    if (excludedIds.size === 0) {
      return enabledModels;
    }

    return enabledModels.filter(model => !excludedIds.has(model.modelId));
  }

  /**
   * Select a single highest-priority enabled model, optionally excluding
   * one or more model IDs.
   *
   * @param {{ excludeModelIds?: string|string[]|Set<string> }} [options]
   * @returns {object} Selected model configuration
   */
  selectModel(options = {}) {
    const eligibleModels = this.getEligibleModels(options);

    if (eligibleModels.length === 0) {
      throw new Error('No eligible enabled models remain after applying exclusions.');
    }

    // Sequential selection: return only the single highest-priority eligible model
    return eligibleModels[0];
  }
}

const modelManager = new ModelManager(defaultRegistry);

export default modelManager;
export { ModelManager };
