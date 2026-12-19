import { useRef } from 'react';
import './MessageInput.css';

export default function MessageInput({ value, onChange, onSend, onClear, state, disabled = false }) {
  const inputRef = useRef(null);

  const handleKey = (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (!disabled) onSend();
    }
  };

  return (
    <div className="msg-input-bar">
      {/* Input row */}
      <div className="msg-input-row">
        {/* Chat icon */}
        <div className="msg-chat-icon">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5"
            width="16" height="16">
            <path d="M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z"/>
          </svg>
        </div>

        {/* Text input */}
        <input
          id="msg-input"
          ref={inputRef}
          type="text"
          className="msg-text-input"
          placeholder="Type a message..."
          value={value}
          onChange={e => onChange(e.target.value)}
          onKeyDown={handleKey}
          maxLength={500}
          autoComplete="off"
        />

        {/* Send button */}
        <button
          id="btn-send"
          className="msg-send-btn"
          onClick={onSend}
          disabled={!value.trim() || disabled}
          title={disabled ? 'Waiting for J.A.R.V.I.S. response...' : 'Send message'}
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
            width="16" height="16">
            <line x1="22" y1="2" x2="11" y2="13"/>
            <polygon points="22 2 15 22 11 13 2 9 22 2"/>
          </svg>
        </button>

        {/* Clear button */}
        <button
          id="btn-clear"
          className="msg-clear-btn"
          onClick={onClear}
          disabled={disabled}
          title="Clear conversation"
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5"
            width="14" height="14">
            <polyline points="3 6 5 6 21 6"/>
            <path d="M19 6l-1 14H6L5 6"/>
            <path d="M10 11v6M14 11v6"/>
            <path d="M9 6V4h6v2"/>
          </svg>
          Clear
        </button>
      </div>

      {/* Audio waveform display strip */}
      <div className="msg-waveform">
        {Array.from({ length: 32 }).map((_, i) => (
          <div
            key={i}
            className={`wf-bar ${state !== 'IDLE' ? 'wf-active' : ''}`}
            style={{
              height: `${Math.random() * 60 + 20}%`,
              animationDelay: `${(i * 0.04).toFixed(2)}s`,
              animationDuration: `${(0.4 + Math.random() * 0.4).toFixed(2)}s`,
            }}
          />
        ))}
      </div>
    </div>
  );
}
