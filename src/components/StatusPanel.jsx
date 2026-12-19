import './StatusPanel.css';

const STATE_CONFIG = {
  IDLE: {
    label: 'IDLE',
    sub: 'Tap the mic to speak',
    color: '#00dcff',
    bars: [0.3, 0.5, 0.3, 0.5, 0.3],
  },
  LISTENING: {
    label: 'LISTENING',
    sub: 'Say something...',
    color: '#00ff88',
    bars: [0.6, 1.0, 0.7, 1.0, 0.6],
  },
  THINKING: {
    label: 'THINKING',
    sub: 'Processing...',
    color: '#00ffd0',
    bars: [0.4, 0.7, 1.0, 0.7, 0.4],
  },
  SPEAKING: {
    label: 'SPEAKING',
    sub: 'Response ready',
    color: '#7ecfdf',
    bars: [0.8, 0.5, 0.9, 0.5, 0.8],
  },
  ERROR: {
    label: 'ERROR',
    sub: 'Check mic or network',
    color: '#ff5c5c',
    bars: [0.2, 0.9, 0.2, 0.9, 0.2],
  },
};

export default function StatusPanel({ jarvisState, activeModel }) {
  const cfg = STATE_CONFIG[jarvisState] || STATE_CONFIG.IDLE;
  const isActive = jarvisState !== 'IDLE';

  return (
    <div className="status-panel" style={{ '--state-color': cfg.color }}>
      {/* Corner accent */}
      <span className="sp-corner sp-tl" />
      <span className="sp-corner sp-br" />

      <div className="sp-inner">
        {/* Waveform icon */}
        <div className={`sp-wave ${isActive ? 'sp-wave-active' : ''}`}>
          {cfg.bars.map((h, i) => (
            <div
              key={i}
              className="sp-bar"
              style={{
                height: `${h * 100}%`,
                animationDelay: `${i * 0.12}s`,
              }}
            />
          ))}
        </div>

        {/* Text */}
        <div className="sp-text">
          <span className="sp-label-sm">Status</span>
          <span className="sp-state-label">{cfg.label}</span>
          <span className="sp-sub">{cfg.sub}</span>
        </div>
      </div>

      {/* Bottom data line */}
      <div className="sp-data-row">
        <span className="sp-data-item">SYS: OK</span>
        <span className="sp-data-sep">|</span>
        <span className="sp-data-item">NET: OK</span>
        <span className="sp-data-sep">|</span>
        <span className="sp-data-item" title={activeModel || 'AI Ready'}>
          AI: {activeModel || 'RDY'}
        </span>
      </div>
    </div>
  );
}
