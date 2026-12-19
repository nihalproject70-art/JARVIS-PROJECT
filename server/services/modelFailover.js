/**
 * J.A.R.V.I.S. – Model Failover Service  (server/services/modelFailover.js)
 *
 * Coordinates Model Manager and the Gemini API service to execute one model
 * at a time, sequentially failing over to the next eligible model only when an
 * eligible error occurs.
 *
 * Responsibilities:
 *   - Request the highest-priority enabled model from Model Manager.
 *   - Execute only one model at a time (never in parallel).
 *   - Classify API/network errors centrally.
 *   - Exclude failed models when requesting the next eligible model.
 *   - Attempt each model at most once per request (plus controlled 500 retry if enabled).
 *   - Preserve original error details and conversation context.
 */

import defaultModelManager from './modelManager.js';

const DEFAULT_RETRY_DELAY_MS = 250;

/**
 * Extract numeric retry-after duration in milliseconds if provided by upstream error.
 *
 * @param {any} err
 * @returns {number|null}
 */
function extractRetryAfterMs(err) {
  const raw =
    err?.retryAfterMs ??
    err?.retryAfter ??
    err?.headers?.['retry-after'] ??
    (typeof err?.response?.headers?.get === 'function'
      ? err.response.headers.get('retry-after')
      : undefined);

  if (raw === undefined || raw === null || raw === '') return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return seconds * 1000;
  }
  return null;
}

/**
 * Centralized error classifier for Gemini / network errors.
 *
 * @param {any} err
 * @returns {{
 *   status: number,
 *   category: string,
 *   failoverEligible: boolean,
 *   retrySameModel: boolean,
 *   maxRetries: number,
 *   retryAfterMs: number|null,
 *   reason: string
 * }}
 */
export function classifyModelError(err) {
  const rawStatus = Number(err?.status ?? err?.code);
  const msg = (err?.message || '').toLowerCase();
  const retryAfterMs = extractRetryAfterMs(err);

  // ── Authentication / Permission (never failover) ─────────────────────────
  if (
    rawStatus === 401 ||
    msg.includes('api_key_invalid') ||
    msg.includes('api key not valid') ||
    msg.includes('invalid api key')
  ) {
    return {
      status: 401,
      category: 'authentication',
      failoverEligible: false,
      retrySameModel: false,
      maxRetries: 0,
      retryAfterMs,
      reason: 'Authentication failed (HTTP 401).',
    };
  }

  if (
    rawStatus === 403 ||
    msg.includes('permission_denied') ||
    msg.includes('permission denied')
  ) {
    return {
      status: 403,
      category: 'permission',
      failoverEligible: false,
      retrySameModel: false,
      maxRetries: 0,
      retryAfterMs,
      reason: 'Permission denied (HTTP 403).',
    };
  }

  // ── Configuration / Bad Request / Model Identifier (do not blindly retry) ─
  if (
    rawStatus === 400 ||
    msg.includes('invalid_argument') ||
    msg.includes('bad request')
  ) {
    return {
      status: 400,
      category: 'bad_request',
      failoverEligible: false,
      retrySameModel: false,
      maxRetries: 0,
      retryAfterMs,
      reason: 'Malformed request (HTTP 400).',
    };
  }

  if (
    rawStatus === 404 ||
    msg.includes('not_found') ||
    msg.includes('no longer available') ||
    msg.includes('invalid model')
  ) {
    return {
      status: 404,
      category: 'configuration',
      failoverEligible: false,
      retrySameModel: false,
      maxRetries: 0,
      retryAfterMs,
      reason: 'Model not found or invalid model identifier (HTTP 404).',
    };
  }

  // ── Quota / Rate Limit (failover to another model; do not retry same) ────
  if (
    rawStatus === 429 ||
    msg.includes('quota') ||
    msg.includes('resource_exhausted') ||
    msg.includes('rate limit')
  ) {
    return {
      status: 429,
      category: 'quota',
      failoverEligible: true,
      retrySameModel: false,
      maxRetries: 0,
      retryAfterMs,
      reason: 'Quota or rate limit exceeded (HTTP 429).',
    };
  }

  // ── Service Unavailable (do not failover; quota-only switching) ──────────
  if (
    rawStatus === 503 ||
    msg.includes('unavailable') ||
    msg.includes('high demand') ||
    msg.includes('overloaded')
  ) {
    return {
      status: 503,
      category: 'unavailable',
      failoverEligible: false,
      retrySameModel: false,
      maxRetries: 0,
      retryAfterMs,
      reason: 'Model service unavailable (HTTP 503).',
    };
  }

  // ── Internal Server Error (do not failover; quota-only switching) ────────
  if (rawStatus === 500 || msg.includes('internal server error')) {
    return {
      status: 500,
      category: 'server_error',
      failoverEligible: false,
      retrySameModel: false,
      maxRetries: 0,
      retryAfterMs,
      reason: 'Upstream internal server error (HTTP 500).',
    };
  }

  // ── Network / Timeout Errors (do not failover; quota-only switching) ─────
  const errCode = (err?.code || err?.cause?.code || '').toString().toUpperCase();
  if (
    errCode === 'ECONNREFUSED' ||
    errCode === 'ENOTFOUND' ||
    errCode === 'ETIMEDOUT' ||
    errCode === 'ECONNRESET' ||
    errCode === 'EAI_AGAIN' ||
    msg.includes('network') ||
    msg.includes('fetch failed') ||
    msg.includes('timeout') ||
    msg.includes('econnrefused') ||
    msg.includes('enotfound') ||
    msg.includes('etimedout')
  ) {
    return {
      status: 503,
      category: 'network',
      failoverEligible: false,
      retrySameModel: false,
      maxRetries: 0,
      retryAfterMs,
      reason: 'Network or timeout error reaching AI provider.',
    };
  }

  // ── Unknown Errors (fail safely without infinite retries) ────────────────
  return {
    status: Number.isFinite(rawStatus) && rawStatus >= 400 ? rawStatus : 500,
    category: 'unknown',
    failoverEligible: false,
    retrySameModel: false,
    maxRetries: 0,
    retryAfterMs,
    reason: 'Unexpected error during model execution.',
  };
}

class ModelFailover {
  #modelManager;
  #executeModel;
  #logger;
  #sleep;
  #retryDelayMs;
  #exhaustedModelIds = new Set();

  /**
   * @param {object} options
   * @param {object} [options.modelManager]
   * @param {(modelConfig: object, context: { message: string, history: Array }) => Promise<string>} options.executeModel
   * @param {object} [options.logger]
   * @param {(ms: number) => Promise<void>} [options.sleep]
   * @param {number} [options.retryDelayMs]
   */
  constructor({
    modelManager = defaultModelManager,
    executeModel,
    logger = console,
    sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms)),
    retryDelayMs = DEFAULT_RETRY_DELAY_MS,
  } = {}) {
    if (!modelManager || typeof modelManager.selectModel !== 'function') {
      throw new Error('ModelFailover requires a valid modelManager with selectModel().');
    }
    if (typeof executeModel !== 'function') {
      throw new Error('ModelFailover requires an executeModel(modelConfig, context) function.');
    }

    this.#modelManager = modelManager;
    this.#executeModel = executeModel;
    this.#logger = logger;
    this.#sleep = sleep;
    this.#retryDelayMs = retryDelayMs;
  }

  /**
   * Return the currently active model configuration, or null if all models are exhausted.
   * @returns {object|null}
   */
  getActiveModel() {
    try {
      return this.#modelManager.selectModel({
        excludeModelIds: this.#exhaustedModelIds,
      });
    } catch {
      return null;
    }
  }

  /**
   * Return ACTIVE / INACTIVE status for every enabled model in priority order.
   * @returns {Array<{ priority: number, name: string, modelId: string, state: 'ACTIVE'|'INACTIVE', exhausted: boolean }>}
   */
  getModelStates() {
    const active = this.getActiveModel();
    const eligible = typeof this.#modelManager.getEligibleModels === 'function'
      ? this.#modelManager.getEligibleModels()
      : [];

    return eligible.map((m) => {
      const isExhausted = this.#exhaustedModelIds.has(m.modelId);
      const isActive = Boolean(active && active.modelId === m.modelId && !isExhausted);
      return {
        priority: m.priority,
        name: m.name,
        modelId: m.modelId,
        state: isActive ? 'ACTIVE' : 'INACTIVE',
        exhausted: isExhausted,
      };
    });
  }

  /**
   * Reset exhausted state back to P1 as active.
   */
  resetModels() {
    this.#exhaustedModelIds.clear();
  }

  /**
   * Execute a single model with controlled retry (only when classification allows).
   *
   * @param {object} modelConfig
   * @param {object} context
   * @param {{ structured?: boolean }} [options]
   * @returns {Promise<string|object>}
   */
  async #runModelAttempt(modelConfig, context, { structured = false } = {}) {
    let retries = 0;

    while (true) {
      try {
        const result = await this.#executeModel(modelConfig, context);

        if (structured) {
          const text = typeof result?.text === 'string' ? result.text.trim() : '';
          const functionCalls = Array.isArray(result?.functionCalls) ? result.functionCalls : [];
          if (text === '' && functionCalls.length === 0) {
            const emptyErr = new Error(`Model ${modelConfig.modelId} returned an empty structured response.`);
            emptyErr.status = 502;
            throw emptyErr;
          }
          return {
            text,
            functionCalls,
            candidateContent: result?.candidateContent ?? null,
            finishReason: result?.finishReason ?? null,
          };
        }

        if (typeof result !== 'string' || result.trim() === '') {
          const emptyErr = new Error(`Model ${modelConfig.modelId} returned an empty response.`);
          emptyErr.status = 502;
          throw emptyErr;
        }
        return result.trim();
      } catch (err) {
        const classification = classifyModelError(err);
        if (classification.retrySameModel && retries < classification.maxRetries) {
          retries += 1;
          this.#logger.warn?.(
            `[JARVIS Failover] ${modelConfig.modelId} failed (${classification.reason}), controlled retry ${retries}/${classification.maxRetries}...`
          );
          await this.#sleep(this.#retryDelayMs);
          continue;
        }
        throw err;
      }
    }
  }

  /**
   * Shared sequential failover loop for both plain-text and structured model calls.
   *
   * @param {object} context
   * @param {{ structured?: boolean }} [options]
   */
  async #executeWithFailover(context, { structured = false } = {}) {
    const attempts = [];
    let lastFailedModel = null;
    let lastError = null;
    let lastClassification = null;

    while (true) {
      let selectedModel;
      try {
        selectedModel = this.#modelManager.selectModel({
          excludeModelIds: this.#exhaustedModelIds,
        });
      } catch (selectionErr) {
        // First check failed because registry itself has no enabled models
        if (this.#exhaustedModelIds.size === 0 && attempts.length === 0) {
          throw selectionErr;
        }
        // All configured models are exhausted (INACTIVE)
        break;
      }

      try {
        const output = await this.#runModelAttempt(selectedModel, context, { structured });
        attempts.push({
          modelId: selectedModel.modelId,
          name: selectedModel.name,
          priority: selectedModel.priority,
          status: 'success',
        });

        const failoverOccurred = Boolean(lastFailedModel);
        const notification = failoverOccurred
          ? `P${lastFailedModel.priority} quota exceeded. Switching to ${selectedModel.name}.`
          : null;

        const baseMeta = {
          model: selectedModel,
          failoverOccurred,
          notification,
          activeModel: selectedModel,
          modelStates: this.getModelStates(),
          attempts,
        };

        if (structured) {
          return {
            ...output,
            ...baseMeta,
          };
        }

        return {
          reply: output,
          ...baseMeta,
        };
      } catch (err) {
        lastError = err;
        lastClassification = classifyModelError(err);

        attempts.push({
          modelId: selectedModel.modelId,
          name: selectedModel.name,
          priority: selectedModel.priority,
          status: 'failed',
          errorStatus: lastClassification.status,
          category: lastClassification.category,
        });

        this.#logger.warn?.(
          `[JARVIS Failover] Model ${selectedModel.modelId} failed (${lastClassification.reason})`
        );

        // Stop immediately for non-quota errors (401, 403, 400, 404, 500, 503, network, unknown)
        if (!lastClassification.failoverEligible) {
          if (err && typeof err === 'object') {
            err.failoverAttempts = attempts;
            err.classification = lastClassification;
          }
          throw err;
        }

        // Quota exceeded: mark current model INACTIVE and advance sequentially
        this.#exhaustedModelIds.add(selectedModel.modelId);
        lastFailedModel = selectedModel;
      }
    }

    // All configured models have reached their quota limits
    const summary = attempts
      .map(a => `${a.modelId} (${a.errorStatus ?? 'error'})`)
      .join(', ');

    const finalError = new Error('All configured Gemini models have reached their limits.');
    finalError.status = 429;
    finalError.allExhausted = true;
    finalError.summary = summary;
    finalError.cause = lastError;
    finalError.originalError = lastError;
    finalError.attempts = attempts;
    throw finalError;
  }

  /**
   * Execute a user message sequentially across eligible models until one succeeds
   * or a non-failover error / exhaustion occurs.
   *
   * @param {{ message: string, history?: Array }} params
   * @returns {Promise<{
   *   reply: string,
   *   model: object,
   *   failoverOccurred: boolean,
   *   notification: string|null,
   *   attempts: Array<{ modelId: string, name: string, status: string, errorStatus?: number }>
   * }>}
   */
  async execute({ message, history = [] } = {}) {
    return this.#executeWithFailover({ message, history }, { structured: false });
  }

  /**
   * Execute a model request sequentially across eligible models and return a
   * normalized structured response (`text`, `functionCalls`, `candidateContent`, `finishReason`).
   *
   * @param {object} context
   */
  async executeStructured(context = {}) {
    return this.#executeWithFailover(context, { structured: true });
  }
}

export { ModelFailover };
export default ModelFailover;
