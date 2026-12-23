# J.A.R.V.I.S. Backend – Discord Integration Architecture Audit & Safety Report

> **Audit Scope:** Read-only technical audit of the existing J.A.R.V.I.S. Node.js/Express backend (`server/`), React frontend (`src/`), Firestore security rules (`firestore.rules`), and Discord bot integration (`server/services/discordBot.js`). No source files or Firestore records were modified during this audit.

---

## A. Executive Summary

The J.A.R.V.I.S. backend **already implements the core shared-pipeline architecture** required to serve both the React website and a Discord bot from a single Node.js/Express process and a single Firestore database. Specifically:

- `server/services/chatPipeline.js` (`executeChatTurn`) already centralizes Context Management (`buildHybridContext`), Model Failover (`modelFailover.execute`), Firestore persistence (`saveConversationTurn`), and asynchronous Long-Term Memory extraction (`extractAndStoreMemories`).
- `server/index.js` already wires both `POST /api/chat` (website) and `startDiscordBot(...)` (Discord) into `executeChatTurn`.
- `server/services/discordBot.js` already implements Discord.js v14 gateway login, DMs, `@bot` mentions, `!jarvis` prefix commands, `/jarvis` slash commands, 1900-character message chunking, bot self-filtering, and fault-isolated startup.

**However, the system is NOT yet ready for shared-conversation personal use.** Four critical gaps prevent the requested behavior:

1. **No Shared Conversation ID:** `discordBot.js` isolates each channel/DM as `discord-<channelId>`, while the React frontend (`src/components/Dashboard.jsx`) stores `conversationId` in `sessionStorage` and calls `POST /api/conversations` whenever a new browser tab or fresh session opens. Neither platform uses `personal-jarvis`.
2. **No Discord User Authorization:** `discordBot.js` currently responds to **any** Discord user who DMs the bot, mentions it, uses `!jarvis`, or invokes `/jarvis`. There is no `DISCORD_ALLOWED_USER_IDS` check.
3. **No Origin Metadata or Concurrency Guard:** `conversationService.js` (`saveConversationTurn`) does not record `origin` (`'web'` vs `'discord'`), and concurrent turns on a single shared `personal-jarvis` document have no per-conversation serialization to prevent interleaved context reads.
4. **RAG Exclusion of Active Conversation:** `ragService.js` (`retrieveRelevantHistory`) excludes the entire `excludeConversationId`. Once both platforms share one permanent `personal-jarvis` conversation, messages older than `RECENT_CONTEXT_LIMIT` (12) inside `personal-jarvis` will be dropped from recent context **and** excluded from RAG unless RAG is updated to exclude only the already-loaded recent message IDs.

Additionally, `server/services/toolRegistry.js` is implemented and unit-tested, **but is not wired into `chatPipeline.js` or `executeGeminiModel` in `server/index.js`**, meaning tool execution is currently inactive on both platforms.

---

## B. Existing Architecture Analysis

### Website Message Flow (`POST /api/chat`)

1. **Frontend (`src/components/Dashboard.jsx` & `src/services/chatService.js`):**
   - On mount, `Dashboard.jsx` reads `jarvis_conversation_id` from `sessionStorage` (`readStoredConversationId()`).
   - If present, it calls `fetchConversationMessages(existingId)` (`GET /api/conversations/:conversationId/messages`).
   - If absent (e.g., new tab or cleared session), it calls `createNewConversation()` (`POST /api/conversations`) and saves the new random Firestore ID in `sessionStorage`. *(Note: `GET /api/conversations/latest` exists in `server/index.js` and `fetchLatestConversationMessages` exists in `src/services/chatService.js`, but `Dashboard.jsx` does not call them.)*
   - On user submit, `sendChatMessage` sends `POST /api/chat` with `{ message, history, conversationId }` (up to 12 recent client messages, no Firebase Auth token).
2. **Express Middleware (`server/index.js`):**
   - Applies security headers (`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`), CORS allowlist (`createCorsOriginValidator`), 50 KB JSON body limit, `apiLimiter` (120 req/min/IP), and `chatLimiter` (30 req/min/IP).
   - Validates payload via `validateChatRequestBody` (`server/services/security.js`): strips control characters, enforces `maxMessageLength: 2000` and `maxHistoryItems: 50`, and validates `conversationId`.
3. **Shared Chat Pipeline (`server/services/chatPipeline.js` -> `executeChatTurn`):**
   - **Step 1 – Hybrid Context (`server/services/contextManager.js` -> `buildHybridContext` / `orchestrateContext`):**
     - Classifies query intent (`classifyQueryIntent`). Skips retrieval for trivial greetings and general-knowledge queries.
     - **Recent Context (`getRecentContext`):** Fetches up to `recentLimit` (default `12`) messages from `conversations/{conversationId}/messages` via `getConversationMessages`. Falls back to `clientHistory` only if Firestore returns 0 messages.
     - **RAG (`retrieveRelevantHistory` in `server/services/ragService.js`):** Runs if recent context is insufficient. Scans up to 10 conversations (`updatedAt desc`) and 20 messages per conversation using keyword scoring (`scoreMessageRelevance`), with a 15-second in-memory cache (`ragCandidateCache`). Excludes `excludeConversationId`.
     - **Long-Term Memory (`retrieveRelevantMemories` in `server/services/memoryRetrievalService.js`):** Runs if recent context is insufficient and no strong RAG match (`score >= 3`) was found (or for personal/complex queries). Reads up to 100 docs from `long_term_memory` via `listMemories` and scores by keyword + importance boost.
     - Deduplicates sources (`deduplicateRetrievedSources`), formats leading memory/RAG turns, and enforces `DEFAULT_MAX_CONTEXT_CHARS` (`8000` chars).
   - **Step 2 – Model Failover (`server/services/modelFailover.js` -> `ModelFailover.execute`):**
     - Uses `ModelManager` (`server/services/modelManager.js`) and `ModelRegistry` (`server/config/modelRegistry.js`) to try enabled models in priority order (`gemini-3.5-flash-lite` P1, `gemini-3.1-flash-lite` P2).
     - Calls `executeGeminiModel` (`server/index.js`), which invokes `executeGeminiModelResponse` with `SYSTEM_INSTRUCTION` from `buildIdentitySystemInstruction()` (`server/config/identity.js`) and a `25000ms` timeout (`withTimeout`).
   - **Step 3 – Persistence (`server/services/conversationService.js` -> `saveConversationTurn`):**
     - Writes both `user` and `assistant` message documents and updates `conversations/{conversationId}.updatedAt` in a single atomic Firestore `WriteBatch` (creating the conversation doc if `NOT_FOUND`). Calls `invalidateRagCache()`.
   - **Step 4 – Async Memory Extraction (`server/services/memoryExtractor.js` -> `extractAndStoreMemories`):**
     - Runs fire-and-forget after `saveConversationTurn` using `executeGeminiJson`. Filters trivial greetings (`isCandidateForExtraction`), validates JSON output (`validateExtractedFacts`), blocks sensitive patterns (`containsSensitiveInfo`), and upserts into `long_term_memory` via `upsertExtractedMemory`.

### Feasibility of Requested Architecture

The requested architecture diagram matches the actual backend design. **No rewrite or second AI/DB stack is needed.** All AI services (`contextManager`, `ragService`, `modelRegistry`, `modelFailover`, `longTermMemoryService`, `memoryExtractor`, `memoryRetrievalService`, `conversationService`, `chatPipeline`) are already shared.

### Preservation Check of Existing AI Services

| Existing Service | Current Status | Website vs. Discord Consistency Notes |
| --- | --- | --- |
| `chatPipeline.js` | **Active & Shared** | Both `/api/chat` and `discordBot.js` call `executeChatTurn`. Needs `origin` parameter pass-through and per-conversation concurrency lock. |
| `contextManager.js` | **Active & Shared** | Discord passes no `clientHistory` (defaults to `[]`), which is fine because Firestore `getRecentContext` is primary. |
| `conversationService.js` | **Active & Shared** | Needs optional `origin` field (`'web' \| 'discord'`) on saved messages and returned by `getConversationMessages`. |
| `ragService.js` | **Active & Shared** | **Inconsistency risk with single `personal-jarvis` ID:** Currently excludes the entire `excludeConversationId`. Needs `excludeMessageIds` option so older messages in `personal-jarvis` beyond `recentLimit` remain searchable. |
| `modelRegistry.js` | **Active & Shared** | Identical for both platforms. |
| `modelFailover.js` | **Active & Shared** | Identical for both platforms. Note: `notification` (e.g., P1->P2 failover notice) is returned by `executeChatTurn` and shown on Web, but currently ignored by `discordBot.js`. |
| `longTermMemoryService.js` | **Active & Shared** | Identical for both platforms (`long_term_memory` collection). |
| `memoryExtractor.js` | **Active & Shared** | Identical for both platforms (`executeGeminiJson`). |
| `memoryRetrievalService.js` | **Active & Shared** | Identical for both platforms. |
| `security.js` | **Active (Web only)** | `validateChatRequestBody` strips `CONTROL_CHARS_RE` on Web; `discordBot.js` does not yet strip control chars or rate-limit Discord inputs. |
| `toolRegistry.js` | **Implemented, NOT Wired** | Unit-tested in `toolRegistry.test.js`, and `executeGeminiModelResponse` supports `tools`/`toolConfig`, but neither `server/index.js` nor `chatPipeline.js` imports or executes tools. Behavior is identical (inactive) on both platforms. |

---

## C. Existing Discord Implementation

Inspected `server/services/discordBot.js`, `server/services/discordBot.test.js`, and `server/index.js` (lines 43, 494–505).

| Requirement | Status | Evidence in `server/services/discordBot.js` |
| --- | --- | --- |
| Discord bot authentication | **Implemented** | `client.login(token)` using `env.DISCORD_TOKEN` (lines 177–181, 267). |
| Discord gateway connection | **Implemented** | `Client` configured with `Guilds`, `GuildMessages`, `DirectMessages`, `MessageContent` intents + `Partials.Channel` (lines 183–191). |
| Direct messages | **Implemented** | `extractDiscordPrompt`: `!message.guildId` accepts any non-empty message (lines 57, 65–68). |
| Mention-based messages | **Implemented** | `extractDiscordPrompt`: `^<@!?${botUserId}>\s*` strips mentions in server channels (lines 58–74). |
| `!jarvis` prefix command | **Implemented** | `extractDiscordPrompt`: `DEFAULT_PREFIX = '!jarvis'` (lines 25, 76–81). |
| Slash commands | **Implemented** | `registerSlashCommand` registers `/jarvis` with `prompt` string option; `Events.InteractionCreate` handles it with `deferReply` / `editReply` / `followUp` (lines 128–155, 233–264). |
| Receiving messages | **Implemented** | `Events.MessageCreate` listener (lines 207–231). |
| Sending AI responses | **Implemented** | `message.reply(chunks[0])` + `message.channel.send(extra)` and `interaction.editReply` / `followUp`. |
| Long responses (>2000 chars) | **Implemented** | `splitDiscordMessage(text, 1900)` splits cleanly on `\n\n`, `\n`, or space (lines 93–122). |
| Error handling | **Implemented** | `try/catch` around `login`, `MessageCreate`, `InteractionCreate`, and `registerSlashCommand`; `Events.Error` listener. Never crashes Express. |
| Bot self-message filtering | **Implemented** | `if (!message || message.author?.bot) return null;` (line 52). |
| Duplicate message prevention | **Missing** | No deduplication by `message.id` or `interaction.id` on gateway reconnect/replay. |
| User authorization | **Missing** | No allowlist check against `message.author.id` or `interaction.user.id`. |
| Graceful shutdown | **Missing** | `server/index.js` has no `SIGINT`/`SIGTERM` handler calling `client.destroy()`. |
| Reconnection handling | **Partial** | `discord.js` handles WebSocket reconnects internally and `Events.Error` is logged, but `ShardDisconnect`, `ShardReconnecting`, `ShardResume`, and `Warn` events are not logged, and `client` is not retained for lifecycle management. |

**Existing Unit Tests (`server/services/discordBot.test.js`):**
- Executed `node --test server/services/discordBot.test.js`: **5/5 tests pass** (`buildDiscordConversationId`, `extractDiscordPrompt` bot/guild filtering, `extractDiscordPrompt` DM/mention/`!jarvis`, `splitDiscordMessage`, and `startDiscordBot` skip on `DISCORD_ENABLED=false` or empty `DISCORD_TOKEN`).
- Note: There are **no** unit tests yet for `MessageCreate` / `InteractionCreate` handlers, user authorization, duplicate event filtering, or `personal-jarvis` routing.

---

## D. Missing Components

1. **Shared Conversation ID Resolution:**
   - Backend constant/config for `SHARED_CONVERSATION_ID` (defaulting to `'personal-jarvis'`).
   - `discordBot.js` still routes to `discord-${channelId}` instead of `personal-jarvis`.
   - `Dashboard.jsx` still uses `sessionStorage` + `createNewConversation()` instead of loading `'personal-jarvis'` (or backend-configured shared ID) across tabs and refreshes.
2. **Discord User Authorization (`DISCORD_ALLOWED_USER_IDS`):**
   - Required to restrict bot access (DMs, mentions, `!jarvis`, `/jarvis`) strictly to authorized user ID(s).
3. **Origin Metadata (`origin: 'web' | 'discord'`):**
   - `chatPipeline.js`, `conversationService.js`, and `Dashboard.jsx` do not track or display message origin.
4. **Per-Conversation Turn Serialization & Concurrency Safety:**
   - No async lock/queue keyed by `conversationId` around `executeChatTurn` to prevent concurrent Web + Discord messages from reading stale context simultaneously.
5. **Active-Conversation RAG Support:**
   - `ragService.js` / `contextManager.js` cannot retrieve older messages from `personal-jarvis` beyond `RECENT_CONTEXT_LIMIT` because `excludeConversationId` drops the entire conversation.
6. **Live Sync / Refresh on Website:**
   - `Dashboard.jsx` only fetches messages on initial mount. Messages sent from Discord while a browser tab is already open will not appear in that tab until refresh unless light polling or a manual/visibility-change sync is added.
7. **Discord Operational Hardening:**
   - Duplicate `message.id` / `interaction.id` guard.
   - Discord-side per-user rate limiting.
   - Control-character sanitization on Discord prompts (`CONTROL_CHARS_RE` from `security.js`).
   - Graceful shutdown (`SIGINT`/`SIGTERM` -> `client.destroy()`).
   - Gateway lifecycle logging (`ShardDisconnect`, `ShardResume`, `Warn`).
8. **Tool Registry Wiring (Optional / Out of Scope unless desired):**
   - `toolRegistry.js` is not connected to `chatPipeline.js` or `executeGeminiModel`.

---

## E. Integration Risks

1. **Unauthorized Access to Personal Memory & History (High / Security):**
   - Without `DISCORD_ALLOWED_USER_IDS`, anyone sharing a server with the bot—or anyone who discovers the bot and DMs it—can query Nihal's `personal-jarvis` conversation, trigger RAG/LTM retrieval of personal facts, and pollute `long_term_memory`.
2. **Split-Brain Conversations Across Tabs & Platforms (High / Functional):**
   - `Dashboard.jsx` uses `sessionStorage` + `POST /api/conversations`, so every new tab creates a separate conversation ID, and `discordBot.js` creates `discord-<channelId>`. Without unifying both on `personal-jarvis`, requirements 1–7 in Section 4 cannot be met.
3. **Concurrent Write & Stale Context Race Conditions (Medium / Data Integrity):**
   - If a user sends a message on Web and Discord at the same time, `saveConversationTurn` creates distinct message doc IDs (no message overwrite), **but** both `buildHybridContext` calls may read the same pre-turn snapshot, and `convRef.update({ updatedAt })` may reflect the earlier turn if it finishes last.
4. **RAG Blind Spot on Long-Running `personal-jarvis` Thread (Medium / AI Quality):**
   - As `personal-jarvis` grows past 12 messages, `ragService.js` skips `personal-jarvis` entirely due to `excludeConversationId`, causing older facts inside `personal-jarvis` (not captured in `long_term_memory`) to become unreachable.
5. **Dual-Process Bot Conflict (Medium / Deployment):**
   - Running two instances of `node server/index.js` with the same `DISCORD_TOKEN` connects two gateway clients, causing duplicate replies and duplicate Firestore writes.
6. **Discord 3-Second Interaction Timeout (Low–Medium / UX):**
   - Slash commands call `interaction.deferReply()` immediately (giving 15 minutes), which is good. However, `GEMINI_TIMEOUT_MS` is `25000ms` and `ModelFailover` could try P1 + P2 sequentially (~50s worst case); `deferReply()` handles this, whereas `MessageCreate` only sends typing indicators.

---

## F. Shared Conversation Design

To safely share one permanent conversation (`personal-jarvis`) across Web and Discord without deleting or migrating existing Firestore history:

1. **Canonical Conversation ID:**
   - Define `SHARED_CONVERSATION_ID` (default `'personal-jarvis'`) in backend config/env.
   - Do **not** delete or migrate existing `conversations/*` documents. Existing older conversations remain intact in Firestore and continue to be searchable by `ragService.js`.
2. **Website Resolution (`Dashboard.jsx`):**
   - Replace `sessionStorage`-backed `createNewConversation()` initialization with loading the shared conversation ID (`'personal-jarvis'`, or fetched from a small config/endpoint such as `GET /api/conversations/shared` or `DEFAULT_CONVERSATION_ID = 'personal-jarvis'`).
   - Persist `'personal-jarvis'` in `localStorage` (or always use `'personal-jarvis'` for the personal assistant view) so refreshing the page or opening a second browser tab loads the exact same `personal-jarvis` conversation.
   - Re-fetch `fetchConversationMessages('personal-jarvis')` on `visibilitychange` / focus (or light interval) so Discord messages appear in already-open tabs.
3. **Discord Resolution (`discordBot.js`):**
   - Route authorized Discord DMs, mentions, `!jarvis` messages, and `/jarvis` slash commands to `SHARED_CONVERSATION_ID` (`'personal-jarvis'`) instead of `discord-${channelId}`.
4. **Origin Metadata (`conversationService.js`):**
   - Add `origin: 'web' | 'discord'` (default `'web'` when omitted for backward compatibility with existing records) to both `userPayload` and `assistantPayload` in `saveConversationTurn`.
   - Return `origin: data.origin || 'web'` in `getConversationMessages` so existing historical messages without `origin` remain valid.
5. **Concurrency Control (`chatPipeline.js`):**
   - Add a lightweight per-`conversationId` async queue/mutex inside `chatPipeline.js` so turns targeting `personal-jarvis` execute sequentially (`Context Read -> Model -> Save`) rather than reading stale context concurrently.
6. **RAG Compatibility (`ragService.js` & `contextManager.js`):**
   - Pass `excludeMessageIds` (the IDs of messages already loaded in `getRecentContext`) to `retrieveRelevantHistory` instead of excluding the entire `personal-jarvis` conversation ID. That way, older messages in `personal-jarvis` beyond the recent 12-message window are still retrieved by RAG alongside legacy conversations.

---

## G. Recommended Architecture

```text
                  J.A.R.V.I.S. AI ASSISTANT
                             │
            ┌────────────────┴────────────────┐
            ▼                                 ▼
     JARVIS WEBSITE                     DISCORD BOT
   (React / Dashboard)                (discord.js v14)
   - Loads 'personal-jarvis'          - Auth: DISCORD_ALLOWED_USER_IDS
   - Syncs on mount/focus             - Dedup + Sanitize + Rate Limit
            │                                 │
            │ POST /api/chat                  │ handleChat()
            │ (origin: 'web')                 │ (origin: 'discord')
            └────────────────┬────────────────┘
                             ▼
                  NODE.JS / EXPRESS BACKEND
                             │
                             ▼
                SHARED CHAT PIPELINE (chatPipeline.js)
                [Per-ConversationId Async Turn Queue]
                             │
          ┌──────────────────┼──────────────────┐
          ▼                  ▼                  ▼
   Context Manager     Model Failover      RAG Service
  (Recent + RAG +     (P1 -> P2 Gemini)   (Legacy + older
   Long-Term Mem)                          personal-jarvis)
          │                  │                  │
          └──────────────────┼──────────────────┘
                             ▼
                     CLOUD FIRESTORE
               (Admin SDK / Server-Only)
                             │
            ┌────────────────┴────────────────┐
            ▼                                 ▼
  conversations/personal-jarvis/     long_term_memory/
    messages/{msgId}                  {memoryId}
    (role, content, timestamp,
     modelId, origin: 'web'|'discord')
```

---

## H. File-by-File Implementation Plan

| File Path | Current Responsibility | Required Changes | Reason | Dependencies | Risk |
| --- | --- | --- | --- | --- | --- |
| `server/services/discordBot.js` | Isolated Discord bot using `discord-<channelId>` with no user auth or dedup. | Add `DISCORD_ALLOWED_USER_IDS` authorization in `MessageCreate` & `InteractionCreate`; route to `SHARED_CONVERSATION_ID` (`personal-jarvis`); sanitize prompt via `security.js` helper; add `message.id`/`interaction.id` dedup cache, per-user rate limit, shard lifecycle logging, and return `stop()`/`client` for graceful shutdown. | Enforce owner-only access, share `personal-jarvis`, prevent duplicate/abusive events, and support clean shutdown. | `security.js` | **Low** |
| `server/services/chatPipeline.js` | Shared `executeChatTurn` orchestrating context, failover, save, and LTM. | Accept optional `origin = 'web'` and pass to `saveConversationTurn`; wrap turn execution in a per-`conversationId` promise queue/mutex. | Preserve `web`/`discord` origin metadata and prevent concurrent turn races on `personal-jarvis`. | `conversationService.js` | **Low** |
| `server/services/conversationService.js` | Reads/writes `conversations/{id}/messages` in Firestore. | Accept `origin` in `saveConversationTurn` (`'web' \| 'discord'`); include `origin` in `getConversationMessages` output (default `'web'` if absent on legacy docs). | Preserve platform origin without migrating old Firestore documents. | None | **Low** |
| `server/services/contextManager.js` & `server/services/ragService.js` | Recent context + cross-conversation RAG (`excludeConversationId`). | Support `excludeMessageIds` in `retrieveRelevantHistory` and pass loaded recent message IDs from `contextManager.js` when `conversationId === 'personal-jarvis'` (or always). | Ensure messages older than `RECENT_CONTEXT_LIMIT` inside `personal-jarvis` remain searchable by RAG. | `conversationService.js` | **Medium** |
| `server/index.js` | Express server, `/api/chat`, `/api/conversations/*`, and `startDiscordBot` startup. | Pass `origin: 'web'` in `POST /api/chat`; pass `origin: 'discord'` and `SHARED_CONVERSATION_ID` in `startDiscordBot`; add `SIGINT`/`SIGTERM` graceful shutdown calling Discord `client.destroy()`. | Ensure consistent origin tagging and clean process exit. | `discordBot.js`, `chatPipeline.js` | **Low** |
| `src/components/Dashboard.jsx` | Uses `sessionStorage` + `createNewConversation()` per tab. | Default to `'personal-jarvis'` (and persist in `localStorage`); load history on mount and refresh on window focus/`visibilitychange` (or optional light polling) to surface Discord messages. | Satisfy single shared conversation across refreshes, multiple tabs, and Discord. | `src/services/chatService.js` | **Medium** |
| `server/services/discordBot.test.js` | Tests prompt extraction, chunking, and disabled/missing token. | Add unit tests for `DISCORD_ALLOWED_USER_IDS` enforcement, `personal-jarvis` routing, duplicate message/interaction suppression, and `origin: 'discord'`. | Verify security and routing without live Discord gateway calls. | `discordBot.js` | **Low** |

**New Files Needed:** None required. All changes fit cleanly into existing modules.

---

## I. Environment Configuration

Current variable names present in `server/.env` (values omitted):
- `GEMINI_API_KEY`
- `GEMINI_MODEL`
- `PORT`
- `DISCORD_TOKEN`
- `DISCORD_CLIENT_ID`
- `DISCORD_GUILD_ID`

Recommended additional variable names in `server/.env` (and documented in `.env.example` without secrets):
- `DISCORD_ENABLED` (`true` / `false`, default `true` when token is present)
- `DISCORD_ALLOWED_USER_IDS` (comma-separated Discord snowflake user IDs authorized to interact with J.A.R.V.I.S.)
- `SHARED_CONVERSATION_ID` (default `personal-jarvis`)
- `DISCORD_PREFIX` (optional, default `!jarvis`)
- `DISCORD_RATE_LIMIT_MAX` / `DISCORD_RATE_LIMIT_WINDOW_MS` (optional per-user Discord rate limiting)

**Security Note:** Never expose `DISCORD_TOKEN`, `GEMINI_API_KEY`, or `server/config/serviceAccountKey.json` to `VITE_*` variables or the React client. `firestore.rules` must remain `allow read, write: if false;`.

---

## J. Testing Plan

### Unit Tests (`node --test`)
- `server/services/discordBot.test.js`:
  - Unauthorized Discord user ID is silently ignored (or politely denied without calling `handleChat`) in DMs, mentions, `!jarvis`, and `/jarvis`.
  - Authorized Discord user ID triggers `handleChat` with `conversationId: 'personal-jarvis'` and `origin: 'discord'`.
  - Duplicate `message.id` / `interaction.id` is ignored.
- `server/services/conversationService.test.js` & `server/services/contextManager.test.js`:
  - `origin` is persisted and returned properly; legacy messages without `origin` default safely.
  - Concurrent `executeChatTurn` calls on `'personal-jarvis'` serialize cleanly without dropping context.
  - `ragService.test.js`: `excludeMessageIds` excludes only recent messages while retrieving older messages from the same conversation.

### Integration & End-to-End Verification Checklist
1. **Discord -> Firestore:** Send a message from an authorized Discord user (e.g., `"My favorite editor is Neovim"`); verify `conversations/personal-jarvis/messages` in Firestore contains both user (`origin: 'discord'`) and assistant (`origin: 'discord'`) docs.
2. **Discord -> Website:** Open the J.A.R.V.I.S. website and verify the Discord message and reply appear in the chat panel.
3. **Identity Check:** Ask on the website `"What is my name?"` and verify J.A.R.V.I.S. answers `"Nihal"`.
4. **Website -> Discord:** Send a message from the website (e.g., `"Remember my codename is Atlas"`), then ask on Discord `"What codename did I just mention?"` and verify Discord retrieves the website turn.
5. **Website Refresh:** Refresh the browser and verify `personal-jarvis` and its history reload intact.
6. **Second Browser Tab:** Open a second tab to the website and verify it loads `personal-jarvis` with the same history.
7. **RAG Retrieval:** With >12 messages in `personal-jarvis` (plus legacy conversations), ask about an older topic beyond the 12-message window and verify RAG retrieves it.
8. **Long-Term Memory Extraction:** Send a durable preference via Discord and verify a new fact is extracted into `long_term_memory` with `sourceConversationId: 'personal-jarvis'`.
9. **Unauthorized Discord User:** Test with a non-allowlisted Discord account (DM and server channel); verify no AI call is made and no Firestore write occurs.
10. **Simultaneous Messages:** Send a Web message and a Discord message concurrently; verify all 4 message documents (`web` user/assistant + `discord` user/assistant) are persisted cleanly without overwrites.

---

## K. Deployment Plan

1. **Pre-Deployment:**
   - Ensure `DISCORD_ALLOWED_USER_IDS` is set in `server/.env` before enabling `DISCORD_ENABLED=true`.
   - Ensure **only one** backend instance runs with `DISCORD_TOKEN` active to prevent duplicate gateway connections.
   - Verify `Message Content Intent` is enabled in the Discord Developer Portal for the bot application.
2. **Rollout:**
   - Deploy backend changes first (backward-compatible with existing Firestore documents).
   - Deploy React frontend update (`Dashboard.jsx` using `personal-jarvis`).
3. **Monitoring & Verification:**
   - Confirm `[JARVIS Discord] Connected as <bot_tag>` and slash command registration in server logs.
   - Monitor `/api/health` and `[JARVIS API]` / `[JARVIS Discord]` error logs.
4. **Rollback:**
   - Set `DISCORD_ENABLED=false` in `server/.env` and restart `node server/index.js` to immediately isolate and disable the Discord bot without affecting the website or Firestore data.

---

## L. Final Recommendations (Prioritized Sequence)

1. **P0 – Security:** Add `DISCORD_ALLOWED_USER_IDS` authorization and prompt sanitization to `server/services/discordBot.js` before connecting the bot to any shared server.
2. **P0 – Shared Conversation ID:** Switch `discordBot.js` from `discord-<channelId>` to `SHARED_CONVERSATION_ID` (`'personal-jarvis'`), and update `src/components/Dashboard.jsx` from `sessionStorage` + `createNewConversation()` to `'personal-jarvis'` with tab/focus sync.
3. **P1 – Origin & Concurrency:** Add `origin` (`'web' | 'discord'`) to `chatPipeline.js` and `conversationService.js`, plus a per-`conversationId` async turn queue in `chatPipeline.js`.
4. **P1 – RAG on Long-Lived Thread:** Update `ragService.js` and `contextManager.js` to use `excludeMessageIds` instead of excluding the entire `personal-jarvis` conversation.
5. **P2 – Operational Hardening:** Add duplicate event ID deduplication, Discord rate limiting, shard lifecycle logging, and `SIGINT`/`SIGTERM` graceful shutdown (`client.destroy()`).
6. **P3 – Optional Tooling:** Wire `toolRegistry.js` into `chatPipeline.js` / `executeGeminiModel` only if agentic tool calling is desired across both platforms.
