/**
 * J.A.R.V.I.S. – Shared Chat Pipeline  (server/services/chatPipeline.js)
 *
 * Encapsulates the core turn-execution flow shared by:
 *   - POST /api/chat (web frontend)
 *   - Discord Text Bot & Voice Assistant (server/services/discordBot.js)
 *
 * Keeping this in one module ensures all channels share Hybrid Context,
 * Model Failover, Firestore persistence, per-conversation serialization,
 * and async Long-Term Memory extraction without duplicating logic.
 */

import { Timestamp } from 'firebase-admin/firestore';
import { orchestrateContext } from './contextManager.js';
import { saveConversationTurn } from './conversationService.js';
import { extractAndStoreMemories } from './memoryExtractor.js';

const conversationTurnQueues = new Map();

/**
 * Serialize turns targeting the same conversationId so concurrent Web/Discord
 * requests never read stale context or interleave writes.
 *
 * @template T
 * @param {string} lockKey
 * @param {() => Promise<T>} task
 * @returns {Promise<T>}
 */
export function withConversationLock(lockKey, task) {
  const key = typeof lockKey === 'string' && lockKey.trim() ? lockKey.trim() : '__default__';
  const prev = conversationTurnQueues.get(key) || Promise.resolve();
  const next = prev.then(task, task);
  const cleanup = next.finally(() => {
    if (conversationTurnQueues.get(key) === cleanup) {
      conversationTurnQueues.delete(key);
    }
  });
  conversationTurnQueues.set(key, cleanup);
  return next;
}

/**
 * Execute a single J.A.R.V.I.S. chat turn.
 *
 * @param {object} params
 * @param {string} params.message
 * @param {Array<{ role: string, text: string }>} [params.history]
 * @param {string} [params.conversationId]
 * @param {string} [params.origin]
 * @param {string} [params.userScope]
 * @param {number} [params.recentLimit]
 * @param {object} params.modelFailover
 * @param {(prompt: string, systemInstruction: string) => Promise<string>} params.executeGeminiJson
 * @param {(payload: { reply: string, model: string, conversationId: string, notification?: string }) => Promise<void> | void} [params.onReplyReady]
 * @returns {Promise<{
 *   reply: string,
 *   model: string,
 *   conversationId: string,
 *   notification?: string
 * }>}
 */
export async function executeChatTurn({
  message,
  history = [],
  conversationId,
  origin = 'web',
  userScope = 'owner',
  recentLimit = 12,
  modelFailover,
  executeGeminiJson,
  onReplyReady,
}) {
  const cleanConvId = typeof conversationId === 'string' ? conversationId.trim() : undefined;
  const cleanScope = typeof userScope === 'string' && userScope.trim() ? userScope.trim() : 'owner';
  const cleanOrigin = typeof origin === 'string' && origin.trim() ? origin.trim() : 'web';
  const isDiscordText = cleanOrigin === 'discord';

  return withConversationLock(cleanConvId || '__new__', async () => {
    const turnStartMs = Date.now();

    const { history: safeHistory, metadata } = await orchestrateContext({
      conversationId: cleanConvId,
      currentMessage: message,
      clientHistory: history,
      userScope: cleanScope,
      recentLimit,
    });

    const userTimestamp = Timestamp.now();
    const geminiStartMs = Date.now();
    const result = await modelFailover.execute({
      message,
      history: safeHistory,
    });
    const geminiMs = Date.now() - geminiStartMs;

    const replyPayload = {
      reply: result.reply,
      model: result.model.modelId,
      conversationId: cleanConvId || '',
      ...(result.notification ? { notification: result.notification } : {}),
    };

    const firestoreStartMs = Date.now();
    const savePromise = saveConversationTurn({
      conversationId: cleanConvId,
      userMessage: message,
      assistantReply: result.reply,
      modelId: result.model.modelId,
      origin: cleanOrigin,
      userScope: cleanScope,
      userTimestamp,
    }).then((saved) => ({ saved, firestoreMs: Date.now() - firestoreStartMs }));

    const notifyPromise = typeof onReplyReady === 'function'
      ? Promise.resolve(onReplyReady(replyPayload))
      : Promise.resolve();

    const [{ saved, firestoreMs }] = await Promise.all([savePromise, notifyPromise]);

    extractAndStoreMemories({
      message,
      conversationId: saved.conversationId,
      userScope: cleanScope,
      extractJson: executeGeminiJson,
    }).catch((memErr) => {
      console.warn('[JARVIS Memory] Background extraction error:', memErr?.message || memErr);
    });

    if (isDiscordText) {
      const timings = metadata?.timings || { recentMs: 0, ragMs: 0, memoryMs: 0, totalMs: 0 };
      const contextOnlyMs = timings.recentMs + timings.memoryMs;
      const totalMs = Date.now() - turnStartMs;
      console.log(`[JARVIS TEXT] Context: ${contextOnlyMs}ms`);
      console.log(`[JARVIS TEXT] RAG: ${timings.ragMs}ms`);
      console.log(`[JARVIS TEXT] Gemini: ${geminiMs}ms`);
      console.log(`[JARVIS TEXT] Firestore: ${firestoreMs}ms`);
      console.log(`[JARVIS TEXT] Total: ${totalMs}ms`);
    }

    return {
      reply: result.reply,
      model: result.model.modelId,
      conversationId: saved.conversationId,
      ...(result.notification ? { notification: result.notification } : {}),
    };
  });
}
