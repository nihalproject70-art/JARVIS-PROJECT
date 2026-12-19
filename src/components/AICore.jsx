import './AICore.css';

/* SVG dimensions */
const SIZE = 280;
const C    = SIZE / 2; // 140

export default function AICore({ state }) {
  const isListening = state === 'LISTENING';
  const isThinking  = state === 'THINKING';
  const isSpeaking  = state === 'SPEAKING';
  const isError     = state === 'ERROR';
  const isIdle      = state === 'IDLE';

  return (
    <div className={`ai-core-wrapper ai-core-${state?.toLowerCase()}`}>
      <svg
        viewBox={`0 0 ${SIZE} ${SIZE}`}
        width={SIZE}
        height={SIZE}
        className="ai-core-svg"
        aria-label="J.A.R.V.I.S. AI Core"
      >
        <defs>
          {/* Cyan radial glow */}
          <radialGradient id="coreGlow" cx="50%" cy="50%" r="50%">
            <stop offset="0%"   stopColor="#00dcff" stopOpacity="0.25" />
            <stop offset="60%"  stopColor="#00dcff" stopOpacity="0.06" />
            <stop offset="100%" stopColor="#00dcff" stopOpacity="0" />
          </radialGradient>

          {/* Teal radial */}
          <radialGradient id="tealGlow" cx="50%" cy="50%" r="50%">
            <stop offset="0%"   stopColor="#00ffd0" stopOpacity="0.3" />
            <stop offset="70%"  stopColor="#00ffd0" stopOpacity="0.05" />
            <stop offset="100%" stopColor="#00ffd0" stopOpacity="0" />
          </radialGradient>

          {/* Inner core fill */}
          <radialGradient id="innerFill" cx="50%" cy="50%" r="50%">
            <stop offset="0%"   stopColor="#001a2e" stopOpacity="1" />
            <stop offset="100%" stopColor="#000c1a" stopOpacity="1" />
          </radialGradient>

          {/* Filter: glow */}
          <filter id="glowFilter" x="-30%" y="-30%" width="160%" height="160%">
            <feGaussianBlur stdDeviation="3" result="blur" />
            <feMerge>
              <feMergeNode in="blur" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>

          {/* Filter: strong glow */}
          <filter id="strongGlow" x="-50%" y="-50%" width="200%" height="200%">
            <feGaussianBlur stdDeviation="6" result="blur" />
            <feMerge>
              <feMergeNode in="blur" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
        </defs>

        {/* ── Background radial glow ── */}
        <circle cx={C} cy={C} r="130" fill="url(#coreGlow)" />

        {/* ── Ring 1 – outermost dashed ring (slow CW) ── */}
        <circle
          cx={C} cy={C} r="128"
          fill="none"
          stroke="rgba(0,220,255,0.12)"
          strokeWidth="1"
        />
        <circle
          cx={C} cy={C} r="128"
          fill="none"
          stroke="rgba(0,220,255,0.5)"
          strokeWidth="1"
          strokeDasharray="4 8"
          className={`core-ring ring-spin-cw ${isThinking ? 'ring-fast' : ''}`}
          filter="url(#glowFilter)"
        />

        {/* ── Ring 2 – outer solid arc (CCW) ── */}
        <circle
          cx={C} cy={C} r="116"
          fill="none"
          stroke="rgba(0,220,255,0.08)"
          strokeWidth="1"
        />
        <circle
          cx={C} cy={C} r="116"
          fill="none"
          stroke="#00dcff"
          strokeWidth="1.5"
          strokeDasharray="70 230"
          strokeLinecap="round"
          className={`core-ring ring-spin-ccw ${isListening ? 'ring-listen' : ''}`}
          filter="url(#glowFilter)"
        />

        {/* ── Ring 3 – tick marks ring ── */}
        {Array.from({ length: 36 }).map((_, i) => {
          const angle  = (i * 10 * Math.PI) / 180;
          const r1 = 104, r2 = i % 3 === 0 ? 98 : 101;
          const x1 = C + r1 * Math.cos(angle), y1 = C + r1 * Math.sin(angle);
          const x2 = C + r2 * Math.cos(angle), y2 = C + r2 * Math.sin(angle);
          return (
            <line
              key={i}
              x1={x1} y1={y1} x2={x2} y2={y2}
              stroke={i % 3 === 0 ? 'rgba(0,220,255,0.6)' : 'rgba(0,220,255,0.2)'}
              strokeWidth={i % 3 === 0 ? '1.2' : '0.7'}
            />
          );
        })}

        {/* ── Ring 4 – mid dashed ring (CW, medium) ── */}
        <circle
          cx={C} cy={C} r="90"
          fill="none"
          stroke="rgba(0,255,208,0.06)"
          strokeWidth="1"
        />
        <circle
          cx={C} cy={C} r="90"
          fill="none"
          stroke="#00ffd0"
          strokeWidth="1"
          strokeDasharray="8 12"
          className={`core-ring ring-spin-cw ring-medium ${isSpeaking ? 'ring-pulse' : ''}`}
          filter="url(#glowFilter)"
        />

        {/* ── Ring 5 – thin inner segment ring (CCW) ── */}
        <circle
          cx={C} cy={C} r="76"
          fill="none"
          stroke="#00dcff"
          strokeWidth="1"
          strokeDasharray="20 40"
          strokeLinecap="round"
          className="core-ring ring-spin-ccw ring-slow"
          filter="url(#glowFilter)"
        />

        {/* ── Sector arcs – decorative HUD segments ── */}
        {[0, 60, 120, 180, 240, 300].map((deg, i) => {
          const a1 = (deg       * Math.PI) / 180;
          const a2 = ((deg + 40) * Math.PI) / 180;
          const r  = 64;
          const x1 = C + r * Math.cos(a1), y1 = C + r * Math.sin(a1);
          const x2 = C + r * Math.cos(a2), y2 = C + r * Math.sin(a2);
          return (
            <path
              key={i}
              d={`M ${x1} ${y1} A ${r} ${r} 0 0 1 ${x2} ${y2}`}
              fill="none"
              stroke={i % 2 === 0 ? '#00dcff' : '#00ffd0'}
              strokeWidth="2"
              strokeLinecap="round"
              opacity={isThinking ? 0.9 : 0.4}
              filter="url(#glowFilter)"
              className={isThinking ? 'thinking-sector' : ''}
              style={{ animationDelay: `${i * 0.1}s` }}
            />
          );
        })}

        {/* ── Inner glow ring ── */}
        <circle
          cx={C} cy={C} r="52"
          fill="url(#innerFill)"
          stroke="rgba(0,220,255,0.4)"
          strokeWidth="1.5"
          filter="url(#glowFilter)"
          className={isSpeaking ? 'ring-pulse' : ''}
        />

        {/* ── Core inner fill ── */}
        <circle
          cx={C} cy={C} r="50"
          fill="rgba(0, 20, 40, 0.95)"
          stroke={isError ? 'rgba(255,92,92,0.8)' : 'rgba(0,220,255,0.6)'}
          strokeWidth="1"
        />

        {/* ── State-specific visuals ── */}

        {/* LISTENING: equalizer bars */}
        {isListening && [0,1,2,3,4,5,6].map(i => (
          <rect
            key={i}
            x={C - 18 + i * 6}
            y={C}
            width="4"
            height="1"
            rx="2"
            fill="#00ff88"
            filter="url(#glowFilter)"
            className="eq-bar"
            style={{ animationDelay: `${i * 0.08}s`, transformOrigin: `${C - 16 + i * 6}px ${C}px` }}
          />
        ))}

        {/* THINKING: rotating dashed arc overlay */}
        {isThinking && (
          <circle
            cx={C} cy={C} r="50"
            fill="none"
            stroke="#00ffd0"
            strokeWidth="2"
            strokeDasharray="20 60"
            strokeLinecap="round"
            filter="url(#strongGlow)"
            className="core-ring ring-spin-cw ring-fast"
            opacity="0.9"
          />
        )}

        {/* SPEAKING: pulse rings */}
        {isSpeaking && [1, 2, 3].map(i => (
          <circle
            key={i}
            cx={C} cy={C} r={50 + i * 8}
            fill="none"
            stroke="rgba(0,220,255,0.3)"
            strokeWidth="1"
            filter="url(#glowFilter)"
            className="speak-ring"
            style={{ animationDelay: `${i * 0.3}s` }}
          />
        ))}

        {/* ── Centre text ── */}
        <text
          x={C}
          y={C - 7}
          textAnchor="middle"
          fill="#00dcff"
          fontFamily="Orbitron, monospace"
          fontSize="10"
          fontWeight="700"
          letterSpacing="2"
          filter="url(#glowFilter)"
        >
          J.A.R.V.I.S.
        </text>
        <text
          x={C}
          y={C + 8}
          textAnchor="middle"
          fill="rgba(0,220,255,0.5)"
          fontFamily="Share Tech Mono, monospace"
          fontSize="6"
          letterSpacing="1"
        >
          {state}
        </text>

        {/* ── Teal outer shimmer ── */}
        <circle
          cx={C} cy={C} r="134"
          fill="none"
          stroke="rgba(0,255,208,0.08)"
          strokeWidth="2"
          className={`core-ring ring-spin-cw ${isListening ? 'ring-listen' : ''}`}
        />
      </svg>
    </div>
  );
}
