/**
 * J.A.R.V.I.S. – Backend API Server  (server/index.js)
 * Node.js + Express  |  Port 3001
 *
 * Provides:
 *   POST /api/chat   – proxies messages to Google Gemini
 *   GET  /api/health – quick health-check
 *
 * Security:
 *   - GEMINI_API_KEY lives here only, never sent to the browser
 *   - Rate-limited: 30 req / 1 min per IP
 *   - Request body capped at 50 KB
 *   - No Firebase token verification (by design for Stage 3)
 */

import express     from 'express';
import cors        from 'cors';
import rateLimit   from 'express-rate-limit';
import { config }  from 'dotenv';
import path        from 'path';
import { fileURLToPath } from 'url';
import modelRegistry from './config/modelRegistry.js';
import {
  CORE_IDENTITY_MEMORIES,
  buildIdentitySystemInstruction,
} from './config/identity.js';
import modelManager  from './services/modelManager.js';
import { ModelFailover, classifyModelError } from './services/modelFailover.js';
import {
  createConversation,
  getConversationMessages,
  getLatestConversationMessages,
  isValidConversationId,
} from './services/conversationService.js';
import {
  createMemory,
  listMemories,
  updateMemory,
  deleteMemory,
  ensureCoreIdentityMemories,
} from './services/longTermMemoryService.js';
import { executeChatTurn } from './services/chatPipeline.js';
import { startDiscordBot } from './services/discordBot.js';
import { DEFAULT_SHARED_CONVERSATION_ID } from './services/discordAuth.js';
import { createDiscordVoiceManager } from './services/discordVoice.js';
import { createEdgeTts, createGeminiStt } from './services/discordSpeechService.js';
import {
  createCorsOriginValidator,
  validateChatRequestBody,
  withTimeout,
} from './services/security.js';
import { normalizeGeminiResponse } from './services/geminiResponse.js';
import { ToolRegistry } from './services/toolRegistry.js';
import { registerJarvisTools } from './services/jarvisTools.js';

// ── Load .env from server/ directory ──────────────────────────────────────────
const __dirname = path.dirname(fileURLToPath(import.meta.url));
config({ path: path.join(__dirname, '.env') });

// ── Lazy-import Gemini SDK ─────────────────────────────────────────────────────
let genAI = null;
let sdkType = null;

async function getGeminiClient() {
  if (genAI && sdkType) return { genAI, sdkType };

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'YOUR_GEMINI_API_KEY') {
    throw new Error('GEMINI_API_KEY is not configured in server/.env');
  }

  try {
    // Try the new Google Gen AI SDK first
    const { GoogleGenAI } = await import('@google/genai');
    genAI = new GoogleGenAI({ apiKey });
    sdkType = 'genai';
    console.log('[JARVIS] Gemini SDK loaded: @google/genai');
    return { genAI, sdkType };
  } catch {
    // Fallback to @google/generative-ai
    try {
      const { GoogleGenerativeAI } = await import('@google/generative-ai');
      genAI = new GoogleGenerativeAI(apiKey);
      sdkType = 'generative-ai';
      console.log('[JARVIS] Gemini SDK loaded: @google/generative-ai');
      return { genAI, sdkType };
    } catch (err2) {
      throw new Error(`Failed to load any Gemini SDK: ${err2.message}`);
    }
  }
}

const GEMINI_TIMEOUT_MS = Number.parseInt(process.env.GEMINI_TIMEOUT_MS, 10) || 25000;

/**
 * Execute a single model call and return a normalized structured response
 * (`text`, `functionCalls`, `candidateContent`, `finishReason`) for both SDKs.
 */
async function executeGeminiModelResponse(
  modelConfig,
  { message, history = [], contents, tools, toolConfig } = {}
) {
  const client = await getGeminiClient();
  const requestContents = Array.isArray(contents)
    ? contents
    : [
        ...history,
        { role: 'user', parts: [{ text: message }] },
      ];

  if (client.sdkType === 'genai') {
    const config = {
      systemInstruction: SYSTEM_INSTRUCTION,
      ...(Array.isArray(tools) && tools.length > 0 ? { tools } : {}),
      ...(toolConfig ? { toolConfig } : {}),
    };
    const result = await withTimeout(
      client.genAI.models.generateContent({
        model: modelConfig.modelId,
        contents: requestContents,
        config,
      }),
      GEMINI_TIMEOUT_MS,
      'Gemini request'
    );
    return normalizeGeminiResponse(result, 'genai');
  }

  // @google/generative-ai fallback SDK
  const model = client.genAI.getGenerativeModel({
    model: modelConfig.modelId,
    systemInstruction: SYSTEM_INSTRUCTION,
    ...(Array.isArray(tools) && tools.length > 0 ? { tools } : {}),
    ...(toolConfig ? { toolConfig } : {}),
  });

  let result;
  if (Array.isArray(contents) || (Array.isArray(tools) && tools.length > 0) || toolConfig) {
    result = await withTimeout(
      model.generateContent({
        contents: requestContents,
        ...(Array.isArray(tools) && tools.length > 0 ? { tools } : {}),
        ...(toolConfig ? { toolConfig } : {}),
      }),
      GEMINI_TIMEOUT_MS,
      'Gemini request'
    );
  } else {
    const chat = model.startChat({ history });
    result = await withTimeout(
      chat.sendMessage(message),
      GEMINI_TIMEOUT_MS,
      'Gemini request'
    );
  }

  return normalizeGeminiResponse(result, 'generative-ai');
}

/**
 * Execute a single model call via the existing Gemini SDK integration.
 * Preserves the plain-text string contract for normal chat.
 */
async function executeGeminiModel(modelConfig, { message, history }) {
  const structured = await executeGeminiModelResponse(modelConfig, { message, history });
  return structured.text;
}

const modelFailover = new ModelFailover({
  modelManager,
  executeModel: executeGeminiModel,
});

const toolRegistry = registerJarvisTools(new ToolRegistry(), { modelFailover });

/**
 * Helper for structured JSON extraction using the currently active Gemini model.
 */
async function executeGeminiJson(prompt, systemInstruction) {
  const active = modelFailover.getActiveModel();
  if (!active) {
    throw new Error('No active Gemini model available for memory extraction.');
  }
  const client = await getGeminiClient();

  if (client.sdkType === 'genai') {
    const result = await client.genAI.models.generateContent({
      model: active.modelId,
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      config: { systemInstruction },
    });
    return result.text || '';
  }

  const model = client.genAI.getGenerativeModel({
    model: active.modelId,
    systemInstruction,
  });
  const result = await model.generateContent(prompt);
  return result.response.text();
}

// ── JARVIS system persona (with centralized identity) ──────────────────────────
const SYSTEM_INSTRUCTION = buildIdentitySystemInstruction();

// Max recent history entries sent to Gemini (controls token usage)
const MAX_HISTORY = 12;

// ── Express app ───────────────────────────────────────────────────────────────
const app  = express();
const PORT = process.env.PORT || 3001;
app.disable('x-powered-by');

// ── Security headers & safe request timing log (never logs bodies or keys) ───
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');

  const startMs = Date.now();
  res.on('finish', () => {
    const elapsed = Date.now() - startMs;
    if (res.statusCode >= 400 || req.path === '/api/chat') {
      console.log(`[JARVIS API] ${req.method} ${req.path} ${res.statusCode} ${elapsed}ms`);
    }
  });
  next();
});

// ── Middleware ────────────────────────────────────────────────────────────────
app.use(cors({
  origin: createCorsOriginValidator(),
  methods: ['GET', 'POST', 'PUT', 'DELETE'],
  allowedHeaders: ['Content-Type'],
}));

app.use(express.json({ limit: '50kb' }));

// General API rate limiter: 120 requests per minute per IP
const apiLimiter = rateLimit({
  windowMs:        60 * 1000,
  max:             120,
  standardHeaders: true,
  legacyHeaders:   false,
  message: { error: 'Too many API requests. Please slow down and try again shortly.' },
});
app.use('/api', apiLimiter);

// Stricter rate limiter for expensive AI endpoint: 30 requests per minute per IP
const chatLimiter = rateLimit({
  windowMs:        60 * 1000,
  max:             30,
  standardHeaders: true,
  legacyHeaders:   false,
  message: { error: 'Too many requests. Please wait a moment before sending more messages.' },
});

// Rate limiter for Firestore write endpoints (conversations/memories): 30 req/min/IP
const writeLimiter = rateLimit({
  windowMs:        60 * 1000,
  max:             30,
  standardHeaders: true,
  legacyHeaders:   false,
  message: { error: 'Too many write requests. Please wait a moment and try again.' },
});

// ── Health check ──────────────────────────────────────────────────────────────
app.get('/api/health', (_req, res) => {
  res.json({
    status:    'ok',
    service:   'J.A.R.V.I.S. Backend',
    timestamp: new Date().toISOString(),
    geminiKey: process.env.GEMINI_API_KEY ? '✓ configured' : '✗ missing',
  });
});

// ── GET /api/models – public model list & active state (no secrets) ──────────
app.get('/api/models', (_req, res) => {
  const models = modelRegistry.getEnabledModels().map(m => ({
    name:         m.name,
    provider:     m.provider,
    modelId:      m.modelId,
    priority:     m.priority,
    capabilities: m.capabilities,
  }));
  const active = modelFailover.getActiveModel();
  res.json({
    models,
    activeModel: active ? { name: active.name, modelId: active.modelId, priority: active.priority } : null,
    states: modelFailover.getModelStates(),
  });
});

// ── POST /api/conversations – create a new conversation for a fresh session ─
app.post('/api/conversations', writeLimiter, async (_req, res) => {
  try {
    const created = await createConversation();
    return res.status(201).json(created);
  } catch (err) {
    console.error('[JARVIS /api/conversations] Failed to create conversation:', err.message);
    return res.status(500).json({ error: 'Failed to create new conversation.' });
  }
});

// ── GET /api/conversations/shared – load canonical shared personal conversation
app.get('/api/conversations/shared', async (req, res) => {
  try {
    const sharedId =
      (typeof process.env.SHARED_CONVERSATION_ID === 'string' && process.env.SHARED_CONVERSATION_ID.trim()) ||
      DEFAULT_SHARED_CONVERSATION_ID;
    const messages = await getConversationMessages(sharedId, {
      limit: req.query.limit,
    });
    return res.json({
      conversationId: sharedId,
      messages,
    });
  } catch (err) {
    console.error('[JARVIS /api/conversations/shared] Failed to load shared conversation:', err.message);
    return res.status(500).json({ error: 'Failed to load shared conversation.' });
  }
});

// ── GET /api/conversations/latest – load most recent conversation ────────────
app.get('/api/conversations/latest', async (req, res) => {
  try {
    const result = await getLatestConversationMessages({
      limit: req.query.limit,
    });
    return res.json(result);
  } catch (err) {
    console.error('[JARVIS /api/conversations/latest] Failed to load latest conversation:', err.message);
    return res.status(500).json({ error: 'Failed to load latest conversation.' });
  }
});

// ── GET /api/conversations/:conversationId/messages – load recent messages ────
app.get('/api/conversations/:conversationId/messages', async (req, res) => {
  try {
    const { conversationId } = req.params;
    if (!isValidConversationId(conversationId)) {
      return res.status(400).json({ error: 'Invalid conversationId.' });
    }

    const messages = await getConversationMessages(conversationId, {
      limit: req.query.limit,
    });

    return res.json({
      conversationId: conversationId.trim(),
      messages,
    });
  } catch (err) {
    console.error('[JARVIS /api/conversations] Failed to load messages:', err.message);
    return res.status(500).json({ error: 'Failed to load conversation history.' });
  }
});

// ── Long-Term Memory CRUD endpoints ──────────────────────────────────────────
app.get('/api/memories', async (req, res) => {
  try {
    const memories = await listMemories({ limit: req.query.limit, userScope: 'owner' });
    return res.json({ memories });
  } catch (err) {
    console.error('[JARVIS /api/memories] Failed to list memories:', err.message);
    return res.status(500).json({ error: 'Failed to load long-term memories.' });
  }
});

app.post('/api/memories', writeLimiter, async (req, res) => {
  try {
    const created = await createMemory(req.body || {});
    return res.status(201).json({ memory: created });
  } catch (err) {
    if (err?.status === 400) {
      return res.status(400).json({ error: err.message });
    }
    console.error('[JARVIS /api/memories] Failed to create memory:', err.message);
    return res.status(500).json({ error: 'Failed to create memory.' });
  }
});

app.put('/api/memories/:memoryId', writeLimiter, async (req, res) => {
  try {
    const updated = await updateMemory(req.params.memoryId, req.body || {});
    return res.json({ memory: updated });
  } catch (err) {
    if (err?.status === 400 || err?.status === 404) {
      return res.status(err.status).json({ error: err.message });
    }
    console.error('[JARVIS /api/memories] Failed to update memory:', err.message);
    return res.status(500).json({ error: 'Failed to update memory.' });
  }
});

app.delete('/api/memories/:memoryId', writeLimiter, async (req, res) => {
  try {
    const result = await deleteMemory(req.params.memoryId);
    return res.json(result);
  } catch (err) {
    if (err?.status === 400 || err?.status === 404) {
      return res.status(err.status).json({ error: err.message });
    }
    console.error('[JARVIS /api/memories] Failed to delete memory:', err.message);
    return res.status(500).json({ error: 'Failed to delete memory.' });
  }
});

// ── POST /api/chat ────────────────────────────────────────────────────────────
app.post('/api/chat', chatLimiter, async (req, res) => {
  try {
    // ── 1. Validate input ──────────────────────────────────────────────────
    const validation = validateChatRequestBody(req.body, {
      maxMessageLength: 2000,
      maxHistoryItems: 50,
    });
    if (!validation.ok) {
      return res.status(validation.status).json({ error: validation.error });
    }
    const { message: trimmed, history, conversationId } = validation.value;
    const sharedId =
      (typeof process.env.SHARED_CONVERSATION_ID === 'string' && process.env.SHARED_CONVERSATION_ID.trim()) ||
      DEFAULT_SHARED_CONVERSATION_ID;

    // ── 2-5. Execute shared chat pipeline (Context -> Failover -> Firestore -> LTM) ─
    const chatResult = await executeChatTurn({
      message: trimmed,
      history,
      conversationId: typeof conversationId === 'string' ? conversationId : sharedId,
      origin: 'web',
      userScope: 'owner',
      recentLimit: MAX_HISTORY,
      modelFailover,
      executeGeminiJson,
    });

    return res.json(chatResult);

  } catch (err) {
    const classification = classifyModelError(err);
    const status = [400, 401, 403, 404, 429, 503].includes(Number(err?.status))
      ? Number(err.status)
      : classification.status;
    const msg = (err.message || '').toLowerCase();
    console.error(`[JARVIS /api/chat] Upstream error (status ${status})`);

    // ── Classify error without exposing credentials ───────────────────────
    if (status === 400) {
      return res.status(400).json({ error: 'Malformed request sent to Gemini.' });
    }
    if (status === 401) {
      return res.status(401).json({ error: 'Invalid Gemini API key. Please check your server/.env configuration.' });
    }
    if (status === 403) {
      return res.status(403).json({ error: 'Gemini API permission denied for this key or model.' });
    }
    if (err?.allExhausted) {
      return res.status(429).json({
        error: 'All configured Gemini models have reached their limits.',
      });
    }
    if (status === 429) {
      return res.status(429).json({ error: 'Gemini API quota exceeded. Please try again later.' });
    }
    if (msg.includes('not configured')) {
      return res.status(503).json({ error: 'Gemini API key is not configured on the server.' });
    }
    if (status === 503) {
      return res.status(503).json({ error: 'Gemini is currently experiencing high demand. Please try again in a moment.' });
    }
    if (status === 404) {
      return res.status(502).json({ error: 'Configured Gemini model is unavailable. Check GEMINI_MODEL in server/.env.' });
    }
    if (status === 504 || msg.includes('timed out')) {
      return res.status(504).json({ error: 'J.A.R.V.I.S. timed out waiting for Gemini. Please try again.' });
    }
    if (msg.includes('fetch') || msg.includes('network') || msg.includes('econnrefused') || msg.includes('enotfound')) {
      return res.status(503).json({ error: 'Network error reaching Gemini. Check your internet connection.' });
    }

    return res.status(500).json({ error: 'J.A.R.V.I.S. encountered an internal error. Please try again.' });
  }
});

// ── 404 handler ───────────────────────────────────────────────────────────────
app.use((_req, res) => {
  res.status(404).json({ error: 'Endpoint not found.' });
});

// ── Global safe error handler (malformed JSON, CORS rejections, etc.) ─────────
app.use((err, _req, res, _next) => {
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    return res.status(400).json({ error: 'Malformed JSON request body.' });
  }
  if (err?.status === 403) {
    return res.status(403).json({ error: 'Origin not allowed by CORS.' });
  }
  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Request payload too large.' });
  }
  console.error('[JARVIS API] Unhandled middleware error:', err?.message || 'Unknown error');
  return res.status(500).json({ error: 'Internal server error.' });
});

// ── Start ─────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`\n╔══════════════════════════════════════╗`);
  console.log(`║   J.A.R.V.I.S. Backend  v3.0        ║`);
  console.log(`║   http://localhost:${PORT}             ║`);
  console.log(`╚══════════════════════════════════════╝`);
  console.log(`  Gemini key : ${process.env.GEMINI_API_KEY ? '✓ loaded' : '✗ MISSING – set GEMINI_API_KEY in server/.env'}`);
  console.log(`  ${modelRegistry.toSummary()}`);
  console.log(`  Primary    : ${modelManager.selectModel().modelId}`);
  console.log(`  Rate limit : 30 req / min / IP`);
  console.log(`  Max history: ${MAX_HISTORY} messages\n`);

  getGeminiClient().catch((err) => {
    console.warn('[JARVIS] Gemini SDK pre-warm skipped:', err?.message || err);
  });

  ensureCoreIdentityMemories(CORE_IDENTITY_MEMORIES).catch((err) => {
    console.warn('[JARVIS Memory] Core identity sync skipped:', err?.message || err);
  });

  const transcribeAudio = createGeminiStt({
    getGeminiClient,
    getActiveModelId: () => modelFailover.getActiveModel()?.modelId || 'gemini-2.5-flash',
  });
  const synthesizeSpeech = createEdgeTts({ env: process.env });

  let discordStop = null;
  startDiscordBot({
    handleChat: ({ message, conversationId, origin = 'discord', userScope = 'owner', onReplyReady }) =>
      executeChatTurn({
        message,
        conversationId,
        origin,
        userScope,
        recentLimit: MAX_HISTORY,
        modelFailover,
        executeGeminiJson,
        onReplyReady,
      }),
    createVoiceManager: ({ client, authConfig, handleChat, logger }) =>
      createDiscordVoiceManager({
        client,
        authConfig,
        handleChat,
        transcribeAudio,
        synthesizeSpeech,
        logger,
      }),
  })
    .then((res) => {
      if (res?.started && typeof res.stop === 'function') {
        discordStop = res.stop;
      }
    })
    .catch((err) => {
      console.warn('[JARVIS Discord] Startup skipped:', err?.message || err);
    });

  const shutdown = async (signal) => {
    console.log(`[JARVIS] Received ${signal}, shutting down gracefully...`);
    if (discordStop) {
      await discordStop();
    }
    process.exit(0);
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
});
