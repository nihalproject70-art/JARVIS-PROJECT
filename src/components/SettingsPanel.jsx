import { useState, useEffect } from 'react';
import {
  fetchMemories,
  updateMemoryItem,
  deleteMemoryItem,
} from '../services/chatService';
import './SettingsPanel.css';

export default function SettingsPanel({ user, onClose, onLogout }) {
  const [memories, setMemories] = useState([]);
  const [loadingMemories, setLoadingMemories] = useState(true);
  const [memoryError, setMemoryError] = useState('');
  const [editingId, setEditingId] = useState(null);
  const [editContent, setEditContent] = useState('');
  const [savingId, setSavingId] = useState(null);

  useEffect(() => {
    const controller = new AbortController();
    fetchMemories({ limit: 50, signal: controller.signal })
      .then((list) => {
        if (!controller.signal.aborted) {
          setMemories(list);
          setLoadingMemories(false);
        }
      })
      .catch((err) => {
        if (err?.name !== 'AbortError') {
          setMemoryError(err.message || 'Failed to load memories.');
          setLoadingMemories(false);
        }
      });
    return () => controller.abort();
  }, []);

  const handleStartEdit = (mem) => {
    setEditingId(mem.id);
    setEditContent(mem.content);
    setMemoryError('');
  };

  const handleSaveEdit = async (memoryId) => {
    const trimmed = editContent.trim();
    if (!trimmed) {
      setMemoryError('Memory content cannot be empty.');
      return;
    }
    setSavingId(memoryId);
    setMemoryError('');
    try {
      const updated = await updateMemoryItem(memoryId, { content: trimmed });
      setMemories((prev) => prev.map((m) => (m.id === memoryId ? updated : m)));
      setEditingId(null);
      setEditContent('');
    } catch (err) {
      setMemoryError(err.message || 'Failed to update memory.');
    } finally {
      setSavingId(null);
    }
  };

  const handleDelete = async (memoryId) => {
    setSavingId(memoryId);
    setMemoryError('');
    try {
      await deleteMemoryItem(memoryId);
      setMemories((prev) => prev.filter((m) => m.id !== memoryId));
      if (editingId === memoryId) {
        setEditingId(null);
        setEditContent('');
      }
    } catch (err) {
      setMemoryError(err.message || 'Failed to delete memory.');
    } finally {
      setSavingId(null);
    }
  };
  return (
    <div className="settings-overlay" onClick={e => e.target === e.currentTarget && onClose()}>
      <div className="settings-panel">
        {/* Corner accents */}
        <span className="set-corner set-tl" />
        <span className="set-corner set-tr" />
        <span className="set-corner set-bl" />
        <span className="set-corner set-br" />

        {/* Header */}
        <div className="set-header">
          <div className="set-title-row">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" width="16" height="16">
              <circle cx="12" cy="12" r="3"/>
              <path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 010 2.83 2 2 0 01-2.83 0l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"/>
            </svg>
            <h2 className="set-title">SETTINGS</h2>
          </div>
          <button className="set-close-btn" onClick={onClose} id="btn-settings-close">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width="16" height="16">
              <line x1="18" y1="6" x2="6" y2="18"/>
              <line x1="6" y1="6" x2="18" y2="18"/>
            </svg>
          </button>
        </div>

        <div className="set-divider" />

        {/* Account section */}
        <div className="set-section">
          <p className="set-section-label">ACCOUNT</p>
          <div className="set-info-row">
            <span className="set-info-key">Email</span>
            <span className="set-info-val">{user?.email || '—'}</span>
          </div>
          <div className="set-info-row">
            <span className="set-info-key">UID</span>
            <span className="set-info-val set-uid">{user?.uid ? user.uid.slice(0, 16) + '…' : '—'}</span>
          </div>
          <div className="set-info-row">
            <span className="set-info-key">Status</span>
            <span className="set-info-val set-status-ok">● Authenticated</span>
          </div>
        </div>

        <div className="set-divider" />

        {/* System section */}
        <div className="set-section">
          <p className="set-section-label">SYSTEM</p>
          <div className="set-info-row">
            <span className="set-info-key">Version</span>
            <span className="set-info-val">J.A.R.V.I.S. v4.0 — Stage 4</span>
          </div>
          <div className="set-info-row">
            <span className="set-info-key">AI Core</span>
            <span className="set-info-val set-status-ok">● Online</span>
          </div>
          <div className="set-info-row">
            <span className="set-info-key">Voice</span>
            <span className="set-info-val set-status-ok">● Web Speech API (en-IN)</span>
          </div>
          <div className="set-info-row">
            <span className="set-info-key">Gemini API</span>
            <span className="set-info-val set-status-ok">● Connected (Backend)</span>
          </div>
        </div>

        <div className="set-divider" />

        {/* Long-Term Memory section */}
        <div className="set-section">
          <p className="set-section-label">LONG-TERM MEMORY</p>
          {memoryError && <p className="set-memory-error">{memoryError}</p>}
          {loadingMemories ? (
            <p className="set-memory-empty">Loading stored memories…</p>
          ) : memories.length === 0 ? (
            <p className="set-memory-empty">No long-term memories stored yet.</p>
          ) : (
            <div className="set-memory-list">
              {memories.map((mem) => (
                <div key={mem.id} className="set-memory-item">
                  <div className="set-memory-meta">
                    <span className="set-memory-cat">{mem.category.replace('_', ' ')}</span>
                    <span className="set-memory-imp">{mem.importance}</span>
                  </div>
                  {editingId === mem.id ? (
                    <div className="set-memory-edit">
                      <input
                        type="text"
                        className="set-memory-input"
                        value={editContent}
                        onChange={(e) => setEditContent(e.target.value)}
                        maxLength={300}
                        disabled={savingId === mem.id}
                      />
                      <div className="set-memory-actions">
                        <button
                          type="button"
                          className="set-memory-btn"
                          onClick={() => handleSaveEdit(mem.id)}
                          disabled={savingId === mem.id}
                        >
                          Save
                        </button>
                        <button
                          type="button"
                          className="set-memory-btn"
                          onClick={() => setEditingId(null)}
                          disabled={savingId === mem.id}
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <p className="set-memory-text">{mem.content}</p>
                      <div className="set-memory-actions">
                        <button
                          type="button"
                          className="set-memory-btn"
                          onClick={() => handleStartEdit(mem)}
                          disabled={savingId === mem.id}
                        >
                          Edit
                        </button>
                        <button
                          type="button"
                          className="set-memory-btn set-memory-btn-del"
                          onClick={() => handleDelete(mem.id)}
                          disabled={savingId === mem.id}
                        >
                          Delete
                        </button>
                      </div>
                    </>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="set-divider" />

        {/* Stage 4 notice */}
        <div className="set-notice">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" width="14" height="14">
            <circle cx="12" cy="12" r="10"/>
            <line x1="12" y1="8" x2="12" y2="12"/>
            <line x1="12" y1="16" x2="12.01" y2="16"/>
          </svg>
          <p>Stage 4 enables continuous hands-free voice conversation via Web Speech API and Gemini AI.</p>
        </div>

        {/* Logout */}
        <button id="btn-settings-logout" className="set-logout-btn" onClick={onLogout}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" width="14" height="14">
            <path d="M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4"/>
            <polyline points="16 17 21 12 16 7"/>
            <line x1="21" y1="12" x2="9" y2="12"/>
          </svg>
          LOGOUT
        </button>
      </div>
    </div>
  );
}
