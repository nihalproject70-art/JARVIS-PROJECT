/**
 * J.A.R.V.I.S. – Agentic Tool Definitions  (server/services/jarvisTools.js)
 *
 * Adapts existing JARVIS backend services into validated, read-only tool
 * definitions compatible with `ToolRegistry`.
 */

function projectActiveModel(model) {
  if (!model || typeof model !== 'object') {
    return null;
  }
  return {
    name: typeof model.name === 'string' ? model.name : '',
    modelId: typeof model.modelId === 'string' ? model.modelId : '',
    priority: Number.isFinite(Number(model.priority)) ? Number(model.priority) : null,
  };
}

function projectModelState(entry) {
  return {
    priority: Number.isFinite(Number(entry.priority)) ? Number(entry.priority) : null,
    name: typeof entry.name === 'string' ? entry.name : '',
    modelId: typeof entry.modelId === 'string' ? entry.modelId : '',
    state: entry.state === 'ACTIVE' ? 'ACTIVE' : 'INACTIVE',
    exhausted: Boolean(entry.exhausted),
  };
}

function buildUnavailableStatusFallback() {
  return {
    available: false,
    activeModel: null,
    models: [],
    exhaustedCount: 0,
  };
}

/**
 * Create JARVIS tool definitions backed by existing live service instances.
 *
 * @param {{ modelFailover: { getActiveModel: Function, getModelStates: Function } }} dependencies
 * @returns {Array<object>}
 */
export function createJarvisTools({ modelFailover } = {}) {
  if (
    !modelFailover ||
    typeof modelFailover.getActiveModel !== 'function' ||
    typeof modelFailover.getModelStates !== 'function'
  ) {
    throw new Error(
      'createJarvisTools requires a modelFailover instance with getActiveModel() and getModelStates().'
    );
  }

  const getModelStatusTool = {
    name: 'get_model_status',
    description:
      'Get the current status of configured Gemini AI models, including which model is currently active and whether any models are inactive or exhausted.',
    parameters: {
      type: 'object',
      properties: {},
    },
    enabled: true,
    mutatesState: false,
    permissionLevel: 'read',
    handler: async () => {
      try {
        const activeRaw = modelFailover.getActiveModel();
        const statesRaw = modelFailover.getModelStates();

        const activeModel = projectActiveModel(activeRaw);
        const models = Array.isArray(statesRaw)
          ? statesRaw.filter((entry) => entry && typeof entry === 'object').map(projectModelState)
          : [];
        const exhaustedCount = models.filter((entry) => entry.exhausted).length;

        return {
          available: Boolean(activeModel),
          activeModel,
          models,
          exhaustedCount,
        };
      } catch {
        return buildUnavailableStatusFallback();
      }
    },
  };

  return [getModelStatusTool];
}

/**
 * Create and register JARVIS tools on an existing ToolRegistry instance.
 *
 * @param {import('./toolRegistry.js').ToolRegistry} toolRegistry
 * @param {{ modelFailover: { getActiveModel: Function, getModelStates: Function } }} [dependencies]
 * @returns {import('./toolRegistry.js').ToolRegistry}
 */
export function registerJarvisTools(toolRegistry, dependencies = {}) {
  if (!toolRegistry || typeof toolRegistry.register !== 'function') {
    throw new Error('registerJarvisTools requires a valid ToolRegistry instance with register().');
  }

  const tools = createJarvisTools(dependencies);
  for (const tool of tools) {
    toolRegistry.register(tool);
  }

  return toolRegistry;
}
