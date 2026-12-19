import { useEffect, useRef } from 'react';
import './ConversationPanel.css';

export default function ConversationPanel({ messages, onClear }) {
  const listRef = useRef(null);

  // Auto-scroll to bottom on new messages
  useEffect(() => {
    if (listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight;
    }
  }, [messages]);

  return (
    <div className="conv-panel">
      {/* Panel header */}
      <div className="conv-header">
        <div className="conv-header-left">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5"
            width="14" height="14" className="conv-icon">
            <path d="M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z"/>
          </svg>
          <span className="conv-title">Conversation</span>
        </div>
        {messages.length > 0 && (
          <span className="conv-count">{messages.length}</span>
        )}
      </div>

      {/* Corner accents */}
      <span className="conv-corner conv-tl" />
      <span className="conv-corner conv-br" />

      {/* Message list */}
      <div className="conv-list" ref={listRef}>
        {messages.length === 0 ? (
          <div className="conv-empty">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1"
              width="28" height="28" className="conv-empty-icon">
              <circle cx="12" cy="12" r="10"/>
              <path d="M12 8v4M12 16h.01"/>
            </svg>
            <p>No messages yet…</p>
            <p className="conv-empty-sub">Say "Jarvis" or click the button.</p>
          </div>
        ) : (
          messages.map(msg => (
            <div
              key={msg.id}
              className={`conv-msg conv-msg-${msg.role}`}
              style={{ animation: 'fade-in-up 0.3s ease' }}
            >
              <div className="conv-msg-label">
                {msg.role === 'user' ? 'YOU' : 'J.A.R.V.I.S.'}
              </div>
              <div className="conv-msg-bubble">
                {msg.text}
              </div>
              <div className="conv-msg-time">
                {msg.ts.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
