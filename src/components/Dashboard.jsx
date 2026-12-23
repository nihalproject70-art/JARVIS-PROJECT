import { useState, useRef, useCallback, useEffect } from 'react';
import { signOut } from 'firebase/auth';
import { auth } from '../firebase';
import {
  sendChatMessage,
  fetchConversationMessages,
} from '../services/chatService';
import { useVoiceAgent } from '../hooks/useVoiceAgent';
import TopBar from './TopBar';
import StatusPanel from './StatusPanel';
import AICore from './AICore';
import ConversationPanel from './ConversationPanel';
import MicButton from './MicButton';
import MessageInput from './MessageInput';
import SettingsPanel from './SettingsPanel';
import './Dashboard.css';

// ── JARVIS status states ──────────────────────────────────────────────────────
export const STATES = {
  IDLE: 'IDLE',
  LISTENING: 'LISTENING',
  THINKING: 'THINKING',
  SPEAKING: 'SPEAKING',
  ERROR: 'ERROR',
};

const CONVERSATION_ID_STORAGE_KEY = 'jarvis_conversation_id';
const SHARED_CONVERSATION_ID = 'personal-jarvis';

function readStoredConversationId() {
  try {
    return localStorage.getItem(CONVERSATION_ID_STORAGE_KEY) || SHARED_CONVERSATION_ID;
  } catch {
    return SHARED_CONVERSATION_ID;
  }
}

function getOrCreateSessionConversationId() {
  const existing = readStoredConversationId();
  try {
    localStorage.setItem(CONVERSATION_ID_STORAGE_KEY, existing);
  } catch {
    // Ignore storage quota/privacy errors
  }
  return Promise.resolve(existing);
}

// ── Main Dashboard ────────────────────────────────────────────────────────────
export default function Dashboard({ user }) {
  const [textState,    setTextState]    = useState(STATES.IDLE);
  const [messages,     setMessages]     = useState([]);
  const [inputText,    setInputText]    = useState('');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [isRequesting, setIsRequesting] = useState(false); // prevents duplicate submissions
  const [isRestoringHistory, setIsRestoringHistory] = useState(true);
  const [chatError,    setChatError]    = useState('');
  const [modelNotification, setModelNotification] = useState('');
  const [activeModel,  setActiveModel]  = useState('');

  const msgIdRef = useRef(0);
  const messagesRef = useRef([]);
  const conversationIdRef = useRef(readStoredConversationId());
  const speakingTimerRef = useRef(null);

  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  const persistConversationId = useCallback((nextId) => {
    if (!nextId || nextId === conversationIdRef.current) return;
    conversationIdRef.current = nextId;
    try {
      localStorage.setItem(CONVERSATION_ID_STORAGE_KEY, nextId);
    } catch {
      // Ignore storage quota/privacy errors
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const existingId = readStoredConversationId();

    const initOrRestoreSession = async () => {
      try {
        if (existingId) {
          conversationIdRef.current = existingId;
          const res = await fetchConversationMessages(existingId, {
            limit: 50,
            signal: controller.signal,
          });
          if (controller.signal.aborted) return;

          if (res.messages.length > 0) {
            const mapped = res.messages.map(m => ({
              id: m.id,
              role: m.role === 'assistant' ? 'jarvis' : 'user',
              text: m.content,
              ts: m.timestamp ? new Date(m.timestamp) : new Date(),
              ...(m.modelId ? { modelId: m.modelId } : {}),
            }));
            setMessages(mapped);
          }
          return;
        }

        // Fresh browser session: create a new Firestore conversation document once
        const newId = await getOrCreateSessionConversationId();
        if (controller.signal.aborted) return;
        persistConversationId(newId);
      } catch (err) {
        if (err?.name !== 'AbortError') {
          console.error('[JARVIS history]', err.message);
        }
      } finally {
        if (!controller.signal.aborted) {
          setIsRestoringHistory(false);
        }
      }
    };

    initOrRestoreSession();

    const syncSharedMessages = () => {
      if (document.visibilityState === 'hidden') return;
      const activeId = conversationIdRef.current || SHARED_CONVERSATION_ID;
      fetchConversationMessages(activeId, { limit: 50 })
        .then((res) => {
          if (Array.isArray(res?.messages) && res.messages.length > 0) {
            setMessages(
              res.messages.map((m) => ({
                id: m.id,
                role: m.role === 'assistant' ? 'jarvis' : 'user',
                text: m.content,
                ts: m.timestamp ? new Date(m.timestamp) : new Date(),
                ...(m.modelId ? { modelId: m.modelId } : {}),
              }))
            );
          }
        })
        .catch(() => {});
    };

    window.addEventListener('focus', syncSharedMessages);
    document.addEventListener('visibilitychange', syncSharedMessages);

    fetch('/api/models', { signal: controller.signal })
      .then(r => (r.ok ? r.json() : null))
      .then(data => {
        if (!controller.signal.aborted && data?.activeModel?.modelId) {
          setActiveModel(data.activeModel.modelId);
        }
      })
      .catch(() => {
        // Non-fatal: active model will also update on chat responses
      });
    return () => {
      controller.abort();
      window.removeEventListener('focus', syncSharedMessages);
      document.removeEventListener('visibilitychange', syncSharedMessages);
    };
  }, [persistConversationId]);

  useEffect(() => {
    return () => {
      if (speakingTimerRef.current) {
        clearTimeout(speakingTimerRef.current);
      }
    };
  }, []);

  // ── Helpers ────────────────────────────────────────────────────────────────
  const addMessage = useCallback((role, text, modelId = null) => {
    msgIdRef.current += 1;
    setMessages(prev => [
      ...prev,
      {
        id: msgIdRef.current,
        role,
        text,
        ts: new Date(),
        ...(modelId ? { modelId } : {}),
      },
    ]);
  }, []);

  // ── Shared Gemini chat handler for voice turns ─────────────────────────────
  const handleVoiceUtterance = useCallback(async (text) => {
    if (isRequesting || isRestoringHistory) return '';
    const historySnapshot = messagesRef.current;

    addMessage('user', text);
    setChatError('');
    setIsRequesting(true);

    try {
      const { reply, modelId, conversationId } = await sendChatMessage(text, historySnapshot, {
        conversationId: conversationIdRef.current,
        onNotification: (msg) => setModelNotification(msg),
      });
      if (modelId) setActiveModel(modelId);
      persistConversationId(conversationId);
      addMessage('jarvis', reply, modelId);
      return reply;
    } catch (err) {
      setChatError(err?.message || 'Failed to reach J.A.R.V.I.S. backend.');
      throw err;
    } finally {
      setIsRequesting(false);
    }
  }, [addMessage, isRequesting, isRestoringHistory, persistConversationId]);

  // ── Continuous Voice Agent (Web Speech API + SpeechSynthesis) ──────────────
  const {
    isSessionActive,
    voiceState,
    interimTranscript,
    voiceError,
    stopSession,
    toggleSession,
    clearVoiceError,
  } = useVoiceAgent({ onSendMessage: handleVoiceUtterance });

  // Unified HUD state: voice session takes precedence when active or in ERROR
  const effectiveState =
    isSessionActive || voiceState !== STATES.IDLE ? voiceState : textState;

  // ── Logout ────────────────────────────────────────────────────────────────
  const handleLogout = async () => {
    stopSession();
    try { await signOut(auth); } catch (e) { console.error(e); }
  };

  // ── Clear conversation ────────────────────────────────────────────────────
  const clearConversation = () => {
    if (isRequesting) return;
    setMessages([]);
    setChatError('');
    clearVoiceError();
    if (!isSessionActive) {
      setTextState(STATES.IDLE);
    }
  };

  // ── Text chat send message → Gemini via backend ───────────────────────────
  const sendMessage = useCallback(async () => {
    const text = inputText.trim();
    if (!text || isRequesting || isRestoringHistory) return;

    const historySnapshot = messagesRef.current;

    addMessage('user', text);
    setInputText('');
    setChatError('');
    setIsRequesting(true);
    setTextState(STATES.THINKING);

    if (speakingTimerRef.current) {
      clearTimeout(speakingTimerRef.current);
      speakingTimerRef.current = null;
    }

    try {
      const { reply, modelId, conversationId } = await sendChatMessage(text, historySnapshot, {
        conversationId: conversationIdRef.current,
        onNotification: (msg) => setModelNotification(msg),
      });
      if (modelId) setActiveModel(modelId);
      persistConversationId(conversationId);
      setTextState(STATES.SPEAKING);
      addMessage('jarvis', reply, modelId);
      speakingTimerRef.current = setTimeout(() => {
        setTextState(STATES.IDLE);
        speakingTimerRef.current = null;
      }, 3000);
    } catch (err) {
      console.error('[JARVIS chat]', err.message);
      setChatError(err.message || 'Failed to reach J.A.R.V.I.S. backend.');
      setTextState(STATES.ERROR);
      speakingTimerRef.current = setTimeout(() => {
        setTextState(STATES.IDLE);
        speakingTimerRef.current = null;
      }, 2500);
    } finally {
      setIsRequesting(false);
    }
  }, [inputText, isRequesting, isRestoringHistory, addMessage, persistConversationId]);

  const activeError = voiceError || chatError;

  // ── Render ────────────────────────────────────────────────────────────────
  return (
    <div className="dashboard">
      {/* Animated background grid */}
      <div className="dash-grid" />

      {/* HUD outer border frame */}
      <div className="hud-frame">
        {/* Corner brackets */}
        <span className="hud-corner hud-tl" />
        <span className="hud-corner hud-tr" />
        <span className="hud-corner hud-bl" />
        <span className="hud-corner hud-br" />

        {/* ── Top Bar ── */}
        <TopBar
          user={user}
          onSettings={() => setSettingsOpen(true)}
          onLogout={handleLogout}
        />

        {/* ── Main 3-column grid ── */}
        <div className="dash-main">
          {/* Left – Status panel */}
          <div className="dash-left">
            <StatusPanel jarvisState={effectiveState} activeModel={activeModel} />

            {/* Model switch notification */}
            {modelNotification && (
              <div className="chat-error-panel" role="status">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" width="12" height="12">
                  <circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>
                </svg>
                <span>{modelNotification}</span>
                <button
                  className="chat-error-dismiss"
                  onClick={() => setModelNotification('')}
                >
                  ✕
                </button>
              </div>
            )}

            {/* Error display */}
            {activeError && (
              <div className="chat-error-panel">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" width="12" height="12">
                  <circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>
                </svg>
                <span>{activeError}</span>
                <button
                  className="chat-error-dismiss"
                  onClick={() => {
                    setChatError('');
                    clearVoiceError();
                  }}
                >
                  ✕
                </button>
              </div>
            )}

            {/* Stage indicator */}
            <div className="stage-badge">
              <span className="stage-dot" />
              {isSessionActive ? 'VOICE SESSION ACTIVE' : 'STAGE 4 · VOICE READY'}
            </div>
          </div>

          {/* Centre – AI Core + Mic */}
          <div className="dash-center">
            <AICore state={effectiveState} />
            <MicButton
              isListening={effectiveState === STATES.LISTENING}
              isSessionActive={isSessionActive}
              onToggle={toggleSession}
              state={effectiveState}
              disabled={isRequesting}
            />
            <p className="tap-label">
              {effectiveState === STATES.LISTENING ? 'LISTENING… (CLICK TO END)' :
               effectiveState === STATES.THINKING  ? 'THINKING…' :
               effectiveState === STATES.SPEAKING  ? 'SPEAKING…' :
               effectiveState === STATES.ERROR     ? 'VOICE ERROR' :
               'TAP TO START VOICE'}
            </p>
            {interimTranscript && effectiveState === STATES.LISTENING && (
              <p className="interim-transcript" aria-live="polite">
                “{interimTranscript}”
              </p>
            )}
          </div>

          {/* Right – Conversation panel */}
          <div className="dash-right">
            <ConversationPanel
              messages={messages}
              onClear={clearConversation}
              isRequesting={isRequesting}
            />
          </div>
        </div>

        {/* ── Bottom input bar ── */}
        <MessageInput
          value={inputText}
          onChange={setInputText}
          onSend={sendMessage}
          onClear={clearConversation}
          state={effectiveState}
          disabled={isRequesting}
        />
      </div>

      {/* ── Settings overlay ── */}
      {settingsOpen && (
        <SettingsPanel
          user={user}
          onClose={() => setSettingsOpen(false)}
          onLogout={handleLogout}
        />
      )}
    </div>
  );
}
