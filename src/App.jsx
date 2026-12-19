import { useState, useEffect } from 'react';
import { onAuthStateChanged } from 'firebase/auth';
import { auth } from './firebase';
import LoginPage from './components/LoginPage';
import Dashboard from './components/Dashboard';
import './App.css';

function App() {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (currentUser) => {
      setUser(currentUser);
      setLoading(false);
    });
    return () => unsubscribe();
  }, []);

  if (loading) {
    return (
      <div className="app-loading">
        <div className="loading-core">
          <svg viewBox="0 0 120 120" width="120" height="120">
            <circle cx="60" cy="60" r="50" fill="none" stroke="rgba(0,220,255,0.15)" strokeWidth="1" />
            <circle cx="60" cy="60" r="50" fill="none" stroke="#00dcff" strokeWidth="1.5"
              strokeDasharray="80 235" strokeLinecap="round"
              style={{ transformOrigin: '60px 60px', animation: 'spin-cw 1.2s linear infinite' }} />
            <circle cx="60" cy="60" r="36" fill="none" stroke="rgba(0,255,208,0.3)" strokeWidth="1" />
            <circle cx="60" cy="60" r="36" fill="none" stroke="#00ffd0" strokeWidth="1"
              strokeDasharray="40 186" strokeLinecap="round"
              style={{ transformOrigin: '60px 60px', animation: 'spin-ccw 0.8s linear infinite' }} />
            <text x="60" y="65" textAnchor="middle" fill="#00dcff"
              style={{ fontFamily: 'Orbitron,monospace', fontSize: '10px', letterSpacing: '2px' }}>
              BOOT
            </text>
          </svg>
        </div>
        <p className="loading-text">INITIALISING J.A.R.V.I.S.</p>
      </div>
    );
  }

  return user ? <Dashboard user={user} /> : <LoginPage />;
}

export default App;
