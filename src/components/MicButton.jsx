import './MicButton.css';

export default function MicButton({ isListening, isSessionActive = false, onToggle, state, disabled = false }) {
  // Always allow clicking to end an active voice session; only disable when idle and text chat is busy
  const isDisabled = !isSessionActive && (disabled || state === 'THINKING' || state === 'SPEAKING');
  const isActive = isSessionActive || isListening;

  return (
    <div className="mic-container">
      {/* HUD side lines */}
      <div className="mic-hud-line mic-hud-left" />
      <div className="mic-hud-line mic-hud-right" />

      {/* Outer glow ring */}
      <div className={`mic-outer-ring ${isActive ? 'listening' : ''}`} />

      {/* Button */}
      <button
        id="btn-mic"
        className={`mic-btn ${isActive ? 'mic-listening' : ''} ${isDisabled ? 'mic-disabled' : ''}`}
        onClick={!isDisabled ? onToggle : undefined}
        aria-label={isSessionActive ? 'End voice session' : 'Start voice session'}
        title={
          isSessionActive
            ? 'Click to end voice session'
            : isDisabled
            ? `JARVIS is ${state.toLowerCase()}`
            : 'Start hands-free voice session'
        }
      >
        {/* Microphone SVG icon */}
        <svg viewBox="0 0 48 48" width="32" height="32" fill="none" className="mic-icon">
          {/* Mic body */}
          <rect x="18" y="6" width="12" height="22" rx="6" ry="6"
            fill="none"
            stroke={isActive ? '#00ff88' : '#00dcff'}
            strokeWidth="2.5"
            strokeLinejoin="round"
          />
          {/* Mic stand arc */}
          <path
            d="M10 24c0 7.732 6.268 14 14 14s14-6.268 14-14"
            stroke={isActive ? '#00ff88' : '#00dcff'}
            strokeWidth="2.5"
            strokeLinecap="round"
          />
          {/* Stand line */}
          <line x1="24" y1="38" x2="24" y2="44"
            stroke={isActive ? '#00ff88' : '#00dcff'}
            strokeWidth="2.5"
            strokeLinecap="round"
          />
          {/* Base */}
          <line x1="16" y1="44" x2="32" y2="44"
            stroke={isActive ? '#00ff88' : '#00dcff'}
            strokeWidth="2.5"
            strokeLinecap="round"
          />
          {/* Inner dot if listening */}
          {isListening && (
            <circle cx="24" cy="17" r="3"
              fill="#00ff88"
              opacity="0.9"
              className="mic-dot-pulse"
            />
          )}
        </svg>
      </button>
    </div>
  );
}
