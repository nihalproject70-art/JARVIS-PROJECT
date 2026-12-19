import { useState } from 'react';
import { signInWithEmailAndPassword } from 'firebase/auth';
import { auth } from '../firebase';
import './LoginPage.css';

export default function LoginPage() {
  const [email, setEmail]       = useState('');
  const [password, setPassword] = useState('');
  const [error, setError]       = useState('');
  const [loading, setLoading]   = useState(false);

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      await signInWithEmailAndPassword(auth, email, password);
    } catch (err) {
      const msgs = {
        'auth/user-not-found':    'No account found with this email.',
        'auth/wrong-password':    'Incorrect password.',
        'auth/invalid-email':     'Invalid email address.',
        'auth/invalid-credential': 'Invalid credentials. Check email and password.',
      };
      setError(msgs[err.code] || err.message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="login-bg">
      {/* Animated grid overlay */}
      <div className="login-grid" />

      {/* Corner accents */}
      <div className="corner corner-tl" />
      <div className="corner corner-tr" />
      <div className="corner corner-bl" />
      <div className="corner corner-br" />

      <div className="login-card">
        {/* Header */}
        <div className="login-header">
          <div className="login-logo-ring">
            <svg viewBox="0 0 80 80" width="80" height="80">
              <circle cx="40" cy="40" r="36" fill="none" stroke="rgba(0,220,255,0.15)" strokeWidth="1"/>
              <circle cx="40" cy="40" r="36" fill="none" stroke="#00dcff" strokeWidth="1.5"
                strokeDasharray="60 165" strokeLinecap="round"
                className="login-spin-cw"/>
              <circle cx="40" cy="40" r="26" fill="none" stroke="rgba(0,255,208,0.3)" strokeWidth="1"/>
              <circle cx="40" cy="40" r="26" fill="none" stroke="#00ffd0" strokeWidth="1"
                strokeDasharray="30 133" strokeLinecap="round"
                className="login-spin-ccw"/>
              <circle cx="40" cy="40" r="16" fill="rgba(0,220,255,0.06)" stroke="rgba(0,220,255,0.3)" strokeWidth="1"/>
              <text x="40" y="44" textAnchor="middle" fill="#00dcff"
                style={{fontFamily:'Orbitron,monospace', fontSize:'7px', letterSpacing:'1px', fontWeight:'700'}}>
                J.A.R.V.I.S
              </text>
            </svg>
          </div>
          <h1 className="login-title">J.A.R.V.I.S.</h1>
          <p className="login-subtitle">Just A Rather Very Intelligent System</p>
          <div className="login-divider" />
        </div>

        {/* Form */}
        <form className="login-form" onSubmit={handleSubmit}>
          <div className="form-group">
            <label className="form-label">EMAIL ADDRESS</label>
            <div className="input-wrapper">
              <svg className="input-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                <path d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z"/>
              </svg>
              <input
                id="login-email"
                type="email"
                className="form-input"
                placeholder="user@domain.com"
                value={email}
                onChange={e => setEmail(e.target.value)}
                required
                autoComplete="email"
              />
            </div>
          </div>

          <div className="form-group">
            <label className="form-label">PASSWORD</label>
            <div className="input-wrapper">
              <svg className="input-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                <rect x="3" y="11" width="18" height="11" rx="2" ry="2"/>
                <path d="M7 11V7a5 5 0 0110 0v4"/>
              </svg>
              <input
                id="login-password"
                type="password"
                className="form-input"
                placeholder="••••••••"
                value={password}
                onChange={e => setPassword(e.target.value)}
                required
                autoComplete="current-password"
              />
            </div>
          </div>

          {error && (
            <div className="login-error">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width="14" height="14">
                <circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>
              </svg>
              {error}
            </div>
          )}

          <button
            id="login-submit"
            type="submit"
            className={`login-btn ${loading ? 'loading' : ''}`}
            disabled={loading}
          >
            {loading ? (
              <span className="btn-spinner" />
            ) : (
              'INITIALISE ACCESS'
            )}
          </button>
        </form>

        <p className="login-footer">SYSTEM SECURE · ENCRYPTED CONNECTION</p>
      </div>
    </div>
  );
}
