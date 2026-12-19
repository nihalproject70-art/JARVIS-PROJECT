/**
 * J.A.R.V.I.S. – Shared Chat Pipeline  (server/services/chatPipeline.js)
 *
 * Encapsulates the core turn-execution flow shared by:
 *   - POST /api/chat (web frontend)
 *   - Discord Bot integration (server/services/discordBot.js)
 *
 * Keeping this in one module ensures both channels share Hybrid Context,
 * Model Failover, Firestore persistence, and async Long-Term Memory extraction
 * without duplicating logic or altering existing HTTP API behavior.
 */

import { Timestamp } from 'firebase-admin/firestore';
import { buildHybridContext } from './contextManager.js';
import { saveConversationTurn } from './conversationService.js';
import { extractAndStoreMemories } from './memoryExtractor.js';

/**
 * Execute a single J.A.R.V.I.S. chat turn.
 *
 * @param {object} params
 * @param {string} params.message
 * @param {Array<{ role: string, text: string }>} [params.history]
 * @param {string} [params.conversationId]
 * @param {number} [params.recentLimit]
 * @param {object} params.modelFailover
 * @param {(prompt: string, systemInstruction: string) => Promise<string>} params.executeGeminiJson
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
  recentLimit = 12,
  modelFailover,
  executeGeminiJson,
}) {
  const safeHistory = await buildHybridContext({
    conversationId: typeof conversationId === 'string' ? conversationId : undefined,
    currentMessage: message,
    clientHistory: history,
    recentLimit,
  });

  const userTimestamp = Timestamp.now();
  const result = await modelFailover.execute({
    message,
    history: safeHistory,
  });

  const saved = await saveConversationTurn({
    conversationId: typeof conversationId === 'string' ? conversationId : undefined,
    userMessage: message,
    assistantReply: result.reply,
    modelId: result.model.modelId,
    userTimestamp,
  });

  extractAndStoreMemories({
    message,
    conversationId: saved.conversationId,
    extractJson: executeGeminiJson,
  }).catch((memErr) => {
    console.warn('[JARVIS Memory] Background extraction error:', memErr?.message || memErr);
  });

  return {
    reply: result.reply,
    model: result.model.modelId,
    conversationId: saved.conversationId,
    ...(result.notification ? { notification: result.notification } : {}),
  };
}
