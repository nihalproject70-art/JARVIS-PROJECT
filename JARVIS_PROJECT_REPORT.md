# J.A.R.V.I.S. Project Report

**Project Name:** `jarvis-project`  
**Version:** `3.0.0`  
**Architecture:** React + Vite Frontend with Node.js / Express Backend, Google Gemini AI, and Firebase Cloud Firestore

> **Security Note:** All API keys, service account credentials, and secret tokens are intentionally omitted from this report. Replace placeholder values (such as `<YOUR_GEMINI_API_KEY>`) with your own credentials during local setup.

---

## 1. Project Overview

**J.A.R.V.I.S.** is a personal AI assistant web application featuring voice and text interaction, persistent conversation history, keyword-based Retrieval-Augmented Generation (RAG) across past conversations, and automated long-term memory extraction.

### Technology Stack

| Layer | Technologies |
| :--- | :--- |
| **Frontend** | React 19 (`^19.3.1`), Vite 8 (`^8.4.0`), Firebase Auth (`firebase ^13.4.0`), Web Speech API (STT/TTS) |
| **Backend** | Node.js (ESM), Express 5 (`^5.1.0`), `cors`, `dotenv`, `express-rate-limit` |
| **AI / LLM** | Google Gemini via `@google/genai` (`^1.0.0`, primary) and `@google/generative-ai` (`^0.21.0`, fallback) |
| **Database** | Cloud Firestore via `firebase-admin` (`^14.5.1`) |
| **Linting** | `oxlint` (`^1.94.0`) |

---

## 2. Backend Setup & Configuration

The backend is implemented as an Express server in `server/index.js` running on port `3001` by default. During local development, Vite proxies all `/api/*` requests from `http://localhost:5173` to `http://localhost:3001` (configured in `vite.config.js`).

### 2.1 Prerequisites

- **Node.js** (supporting ES Modules) and **npm**
- A **Google Gemini API key** (stored only on the backend)
- A **Firebase project** with Cloud Firestore enabled and a **Firebase Admin Service Account** JSON file

### 2.2 Environment Variables (`server/.env`)

Create a `.env` file inside the `server/` directory (`server/.env`) with the required variables (do **not** commit this file to version control):

```env
# Required: Google Gemini API Key (keep strictly server-side)
GEMINI_API_KEY=<YOUR_GEMINI_API_KEY>

# Optional Server & Context Settings
PORT=3001
NODE_ENV=development
GEMINI_TIMEOUT_MS=25000
RECENT_CONTEXT_LIMIT=12

# Optional CORS Allowlist (comma-separated origins, required in production)
ALLOWED_ORIGINS=http://localhost:5173

# Optional Custom Path to Firebase Admin Service Account JSON
# FIREBASE_SERVICE_ACCOUNT_PATH=./server/config/serviceAccountKey.json
```

### 2.3 Firebase Admin SDK Setup

1. Download your Firebase Admin SDK service account JSON from the Firebase Console.
2. Place the file at:
   - `server/config/serviceAccountKey.json` (primary path), **or**
   - `backend/config/serviceAccountKey.json`, **or**
   - Specify a custom path via `FIREBASE_SERVICE_ACCOUNT_PATH` in `server/.env`.
3. `server/config/firebase.js` validates that the JSON contains `project_id`, `client_email`, and `private_key`, and initializes `firebase-admin` as a singleton (`admin`, `db`).
4. **Firestore Security Rules (`firestore.rules`):** Direct client-side and unauthenticated Firestore access is explicitly denied (`allow read, write: if false;`). All database reads and writes are performed exclusively by the trusted Express backend.

### 2.4 Installation & Startup Commands

Run from the project root directory:

```powershell
# 1. Install dependencies
npm install

# 2. Start the backend API server (port 3001)
npm run server

# 3. In a separate terminal, start the Vite frontend dev server (port 5173)
npm run dev
```

Additional scripts defined in `package.json`:
- `npm run build` — Builds the production frontend bundle (`dist/`).
- `npm run preview` — Previews the production frontend build.
- `npm run lint` — Runs `oxlint` across the codebase.

On startup, `server/index.js` logs the server status, verifies whether `GEMINI_API_KEY` is loaded (without printing the key), prints the Model Registry summary, pre-warms the Gemini client, and syncs core identity memories into Firestore.

---

## 3. Backend Architecture & Modules

### 3.1 Configuration (`server/config/`)

- **`firebase.js`** — Initializes `firebase-admin` once and exports `admin` and Firestore `db`. Never logs credentials or private keys.
- **`identity.js`** — Single source of truth for user and assistant identity (`JARVIS_IDENTITY`, `CORE_IDENTITY_MEMORIES`, and `buildIdentitySystemInstruction()`). Injected as the highest-priority system instruction on every Gemini request so identity cannot be overridden by retrieved history.
- **`modelRegistry.js`** — Central registry of enabled AI models sorted by ascending priority:
  - **Priority 1:** `Gemini 3.5 Flash Lite` (`gemini-3.5-flash-lite`)
  - **Priority 2:** `Gemini 3.1 Flash Lite` (`gemini-3.1-flash-lite`)

### 3.2 Core Services (`server/services/`)

- **`security.js`** — Provides environment-aware CORS origin allowlisting (`createCorsOriginValidator`, blocking `*` in production), strict `/api/chat` payload validation (`validateChatRequestBody`, capping messages at 2,000 characters and history at 50 items while stripping control characters), and `withTimeout()` (default `25000ms` timeout for upstream Gemini calls).
- **`modelManager.js` & `modelFailover.js`** — Selects the highest-priority enabled model and executes one model at a time. `classifyModelError()` categorizes upstream errors; on quota/rate-limit errors (`HTTP 429`), `ModelFailover` sequentially fails over to the next eligible model without exposing credentials.
- **`geminiResponse.js`** — Normalizes responses (`text`, `functionCalls`, `candidateContent`, `finishReason`) across both `@google/genai` and `@google/generative-ai`.
- **`conversationService.js`** — Manages `conversations/{conversationId}/messages/{messageId}` in Firestore, saving user and assistant turns atomically via `WriteBatch` and invalidating the RAG cache on writes.
- **`contextManager.js`** — Orchestrates a 3-step **Hybrid Context** pipeline before calling Gemini, enforcing an `8000`-character context budget:
  1. **Step 1 (Recent Context):** Fetches recent turns from the active Firestore conversation (default limit `12`, max `50`).
  2. **Step 2 (RAG Retrieval):** If recent context is insufficient based on `classifyQueryIntent()`, retrieves relevant snippets from older conversations.
  3. **Step 3 (Long-Term Memory):** Retrieves relevant durable user facts from `long_term_memory`.
- **`ragService.js`** — Performs keyword-based relevance scoring (supporting English and Unicode scripts such as Tamil) across older Firestore conversations with a 15-second in-memory cache (`RAG_CACHE_TTL_MS`).
- **`longTermMemoryService.js`, `memoryExtractor.js`, `memoryRetrievalService.js`** — Manages durable user facts in Firestore's `long_term_memory` collection (`learning_interest`, `career_goal`, `preference`, `project`, `decision`, `other`). After each `/api/chat` turn, `extractAndStoreMemories()` runs asynchronously in the background, validates JSON output against a strict schema (`confidence >= 0.7`), and filters out sensitive patterns (API keys, passwords, financial/ID numbers).
- **`toolRegistry.js`** — Central registry for validating, deep-freezing, and exporting Gemini-compatible function declarations for agentic tools.

---

## 4. Backend API Endpoints

| Method | Endpoint | Rate Limit | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/health` | 120 req/min | Returns service status, timestamp, and whether `GEMINI_API_KEY` is configured (`✓ configured` / `✗ missing`). |
| `GET` | `/api/models` | 120 req/min | Lists enabled models, the currently active model, and failover states (no secrets). |
| `POST` | `/api/conversations` | 30 req/min | Creates a new empty conversation document in Firestore and returns `conversationId`. |
| `GET` | `/api/conversations/latest` | 120 req/min | Loads the most recently updated conversation and its messages. |
| `GET` | `/api/conversations/:conversationId/messages` | 120 req/min | Loads chronological messages for a specific `conversationId`. |
| `GET` | `/api/memories` | 120 req/min | Lists stored long-term memories from `long_term_memory`. |
| `POST` | `/api/memories` | 30 req/min | Creates a new long-term memory entry. |
| `PUT` | `/api/memories/:memoryId` | 30 req/min | Updates an existing long-term memory entry. |
| `DELETE` | `/api/memories/:memoryId` | 30 req/min | Deletes a long-term memory entry. |
| `POST` | `/api/chat` | 30 req/min | Validates input, builds hybrid context, runs Gemini with failover, persists turns to Firestore, and triggers async memory extraction. |

---

## 5. Security Controls Summary

- **Zero Client-Side Secrets:** `GEMINI_API_KEY` and `serviceAccountKey.json` reside strictly on the backend and are never sent to the browser or logged.
- **HTTP Security Headers:** `x-powered-by` is disabled; responses set `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, and `Referrer-Policy: no-referrer`.
- **Payload & Rate Limiting:** Request JSON bodies are capped at `50kb`. General `/api` routes are limited to `120` requests/min/IP, while `/api/chat` and Firestore write endpoints are limited to `30` requests/min/IP.
- **Locked-Down Firestore Rules:** Client-side Firestore access is completely disabled via `firestore.rules`.
