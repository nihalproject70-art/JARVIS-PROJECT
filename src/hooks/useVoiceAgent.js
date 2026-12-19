import { useState, useRef, useEffect, useCallback } from 'react';
import {
  buildSpeechSegments,
  getAvailableVoicesByLanguage,
  selectVoicesMap,
  TTS_PROFILES,
} from '../services/ttsService';
import {
  selectBestTranscriptAlternative,
  applyContextualTranscriptCorrection,
} from '../services/sttService';

const SILENCE_DELAY_MS = 900;
const RESTART_DELAY_MS = 150;
const RECOGNITION_TEARDOWN_TIMEOUT_MS = 150;
const VOICES_WAIT_TIMEOUT_MS = 1500;
const SEGMENT_PAUSE_MS = 70;
const DUPLICATE_SUBMIT_WINDOW_MS = 1500;
const MISSING_TAMIL_VOICE_MSG =
  'No Tamil (ta-IN) speech voice is available in this browser/OS. ' +
  'Install a Tamil TTS voice or use Microsoft Edge Natural Tamil voices for clear Tamil speech.';

/**
 * Wait briefly for browser SpeechSynthesis voices (including async Online/Natural voices
 * via `voiceschanged`) when the initial list is empty or lacks Tamil voices.
 */
function waitForVoices(synth, cachedVoices = [], { requireTamil = false } = {}) {
  const inspect = () => {
    const live = getAvailableVoicesByLanguage(synth);
    if (live.voices.length > 0) return live;
    if (cachedVoices.length > 0) {
      return getAvailableVoicesByLanguage({ getVoices: () => cachedVoices });
    }
    return live;
  };

  const initial = inspect();
  if (initial.voices.length > 0 && (!requireTamil || initial.tamilVoices.length > 0)) {
    return Promise.resolve(initial);
  }

  if (typeof synth.addEventListener !== 'function') {
    return Promise.resolve(initial);
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      synth.removeEventListener('voiceschanged', onVoicesChanged);
      resolve(inspect());
    };

    const onVoicesChanged = () => {
      const current = inspect();
      if (current.voices.length > 0 && (!requireTamil || current.tamilVoices.length > 0)) {
        finish();
      }
    };

    const timer = setTimeout(finish, VOICES_WAIT_TIMEOUT_MS);
    synth.addEventListener('voiceschanged', onVoicesChanged);
  });
}

/**
 * Continuous hands-free voice assistant hook using Web Speech API
 * (SpeechRecognition + SpeechSynthesis).
 *
 * States: IDLE | LISTENING | THINKING | SPEAKING | ERROR
 */
export function useVoiceAgent({ onSendMessage, initialLang = 'en-IN' }) {
  const SpeechRecognitionAPI =
    typeof window !== 'undefined'
      ? window.SpeechRecognition || window.webkitSpeechRecognition
      : null;

  const isRecognitionSupported = Boolean(SpeechRecognitionAPI);
  const isSynthesisSupported =
    typeof window !== 'undefined' && 'speechSynthesis' in window;

  const [isSessionActive, setIsSessionActive] = useState(false);
  const [voiceState, setVoiceState] = useState('IDLE');
  const [interimTranscript, setInterimTranscript] = useState('');
  const [voiceError, setVoiceError] = useState('');
  const [recognitionLang, setRecognitionLangState] = useState(initialLang);

  // Refs for synchronous access inside Web Speech callbacks
  const sessionActiveRef = useRef(false);
  const voiceStateRef = useRef('IDLE');
  const recognitionLangRef = useRef(initialLang);
  const recognitionRef = useRef(null);
  const recognitionGenRef = useRef(0);
  const recognitionStopPromiseRef = useRef(null);
  const activeUtteranceRef = useRef(null);
  const speechGenRef = useRef(0);
  const voicesRef = useRef([]);
  const selectedVoicesRef = useRef({ ta: null, en: null });
  const silenceTimerRef = useRef(null);
  const restartTimerRef = useRef(null);
  const segmentPauseTimerRef = useRef(null);
  const finalTranscriptRef = useRef('');
  const latestInterimRef = useRef('');
  const isSubmittingRef = useRef(false);
  const lastSubmittedRef = useRef({ text: '', ts: 0 });
  const onSendMessageRef = useRef(onSendMessage);

  useEffect(() => {
    onSendMessageRef.current = onSendMessage;
  }, [onSendMessage]);

  const updateVoiceState = useCallback((next) => {
    voiceStateRef.current = next;
    setVoiceState(next);
  }, []);

  const clearTimers = useCallback(() => {
    if (silenceTimerRef.current) {
      clearTimeout(silenceTimerRef.current);
      silenceTimerRef.current = null;
    }
    if (restartTimerRef.current) {
      clearTimeout(restartTimerRef.current);
      restartTimerRef.current = null;
    }
    if (segmentPauseTimerRef.current) {
      clearTimeout(segmentPauseTimerRef.current);
      segmentPauseTimerRef.current = null;
    }
  }, []);

  const stopRecognitionInstance = useCallback(() => {
    const rec = recognitionRef.current;
    if (!rec) {
      return recognitionStopPromiseRef.current || Promise.resolve();
    }

    recognitionRef.current = null;
    recognitionGenRef.current += 1;
    rec.onstart = null;
    rec.onresult = null;
    rec.onerror = null;

    const stopPromise = new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        rec.onend = null;
        if (recognitionStopPromiseRef.current === stopPromise) {
          recognitionStopPromiseRef.current = null;
        }
        resolve();
      };

      const fallbackTimer = setTimeout(done, RECOGNITION_TEARDOWN_TIMEOUT_MS);
      rec.onend = () => {
        clearTimeout(fallbackTimer);
        done();
      };

      try {
        // Use abort() for immediate teardown so the next session does not stall
        rec.abort();
      } catch {
        try {
          rec.stop();
        } catch {
          clearTimeout(fallbackTimer);
          done();
        }
      }
    });

    recognitionStopPromiseRef.current = stopPromise;
    return stopPromise;
  }, []);

  const cancelSpeech = useCallback(() => {
    speechGenRef.current += 1;
    activeUtteranceRef.current = null;
    if (segmentPauseTimerRef.current) {
      clearTimeout(segmentPauseTimerRef.current);
      segmentPauseTimerRef.current = null;
    }
    if (!isSynthesisSupported) return;
    try {
      const synth = window.speechSynthesis;
      if (synth.speaking || synth.pending) {
        synth.cancel();
      }
    } catch {
      // Ignore synthesis cancel errors
    }
  }, [isSynthesisSupported]);

  // Pre-warm and track voices list as browser loads them asynchronously
  useEffect(() => {
    if (!isSynthesisSupported) return undefined;
    const synth = window.speechSynthesis;
    const syncVoices = () => {
      const { voices: loaded, tamilVoices } = getAvailableVoicesByLanguage(synth);
      if (loaded.length > 0) {
        voicesRef.current = loaded;
        selectedVoicesRef.current = selectVoicesMap(loaded);
      }
      if (tamilVoices.length > 0) {
        setVoiceError((prev) => (prev === MISSING_TAMIL_VOICE_MSG ? '' : prev));
      }
    };
    syncVoices();
    synth.addEventListener?.('voiceschanged', syncVoices);
    return () => {
      synth.removeEventListener?.('voiceschanged', syncVoices);
    };
  }, [isSynthesisSupported]);

  // Forward declarations via refs so startListening <-> speak can call each other cleanly
  const startListeningRef = useRef(null);

  const speakResponse = useCallback(
    async (text) => {
      if (!sessionActiveRef.current) {
        updateVoiceState('IDLE');
        return;
      }

      const segments = isSynthesisSupported ? buildSpeechSegments(text) : [];
      if (!isSynthesisSupported || segments.length === 0) {
        if (sessionActiveRef.current) {
          startListeningRef.current?.();
        } else {
          updateVoiceState('IDLE');
        }
        return;
      }

      // Ensure recognition is stopped before speaking to prevent mic feedback
      clearTimers();
      stopRecognitionInstance();
      setInterimTranscript('');
      updateVoiceState('SPEAKING');

      const synth = window.speechSynthesis;
      const speechGen = ++speechGenRef.current;
      activeUtteranceRef.current = null;
      try {
        if (synth.speaking || synth.pending) {
          synth.cancel();
        }
      } catch {
        // Ignore
      }

      const needsTamil = segments.some((seg) => seg.lang === 'ta');
      const { voices, tamilVoices } = await waitForVoices(synth, voicesRef.current, {
        requireTamil: needsTamil,
      });

      if (speechGenRef.current !== speechGen || !sessionActiveRef.current) {
        if (speechGenRef.current === speechGen && !sessionActiveRef.current) {
          updateVoiceState('IDLE');
        }
        return;
      }

      if (voices.length > 0) {
        voicesRef.current = voices;
        selectedVoicesRef.current = selectVoicesMap(voices);
      }

      if (needsTamil && voices.length > 0 && tamilVoices.length === 0) {
        setVoiceError(MISSING_TAMIL_VOICE_MSG);
      } else if (tamilVoices.length > 0) {
        setVoiceError((prev) => (prev === MISSING_TAMIL_VOICE_MSG ? '' : prev));
      }

      const voiceMap = selectedVoicesRef.current;

      const finishAll = () => {
        if (speechGenRef.current !== speechGen) return;
        activeUtteranceRef.current = null;
        if (sessionActiveRef.current) {
          startListeningRef.current?.();
        } else {
          updateVoiceState('IDLE');
        }
      };

      const speakSegment = (index) => {
        if (speechGenRef.current !== speechGen || !sessionActiveRef.current) {
          if (speechGenRef.current === speechGen && !sessionActiveRef.current) {
            activeUtteranceRef.current = null;
            updateVoiceState('IDLE');
          }
          return;
        }

        if (index >= segments.length) {
          finishAll();
          return;
        }

        const segment = segments[index];
        const profile = TTS_PROFILES[segment.lang] || TTS_PROFILES.en;
        const utterance = new SpeechSynthesisUtterance(segment.text);
        activeUtteranceRef.current = utterance;

        const voice = voiceMap[segment.lang] || null;
        if (voice) {
          utterance.voice = voice;
          utterance.lang = segment.lang === 'ta' ? 'ta-IN' : (voice.lang || profile.lang);
        } else {
          // Never force an English voice onto Tamil text
          utterance.lang = profile.lang;
        }
        utterance.rate = profile.rate;
        utterance.pitch = profile.pitch;
        utterance.volume = profile.volume;

        let settled = false;
        const handleDone = () => {
          if (settled) return;
          settled = true;
          utterance.onend = null;
          utterance.onerror = null;
          if (activeUtteranceRef.current === utterance) {
            activeUtteranceRef.current = null;
          }
          if (speechGenRef.current !== speechGen) return;
          if (index + 1 >= segments.length) {
            finishAll();
            return;
          }
          segmentPauseTimerRef.current = setTimeout(() => {
            segmentPauseTimerRef.current = null;
            if (speechGenRef.current === speechGen) {
              speakSegment(index + 1);
            }
          }, SEGMENT_PAUSE_MS);
        };

        utterance.onend = handleDone;
        utterance.onerror = handleDone;

        try {
          if (synth.paused) {
            synth.resume();
          }
          synth.speak(utterance);
        } catch {
          handleDone();
        }
      };

      speakSegment(0);
    },
    [clearTimers, isSynthesisSupported, stopRecognitionInstance, updateVoiceState]
  );

  const submitUtterance = useCallback(
    async (rawText) => {
      const text = applyContextualTranscriptCorrection(rawText);
      if (!text || isSubmittingRef.current || !sessionActiveRef.current) {
        return;
      }

      const now = Date.now();
      if (
        lastSubmittedRef.current.text === text &&
        now - lastSubmittedRef.current.ts < DUPLICATE_SUBMIT_WINDOW_MS
      ) {
        return;
      }
      lastSubmittedRef.current = { text, ts: now };

      isSubmittingRef.current = true;
      clearTimers();
      stopRecognitionInstance();
      finalTranscriptRef.current = '';
      latestInterimRef.current = '';
      setInterimTranscript('');
      updateVoiceState('THINKING');

      try {
        const reply = await onSendMessageRef.current(text);
        if (!sessionActiveRef.current) {
          updateVoiceState('IDLE');
          return;
        }
        if (reply) {
          speakResponse(reply);
        } else {
          startListeningRef.current?.();
        }
      } catch (err) {
        if (!sessionActiveRef.current) {
          updateVoiceState('IDLE');
          return;
        }
        setVoiceError(err?.message || 'Failed to get response from J.A.R.V.I.S.');
        updateVoiceState('ERROR');
        // Resume listening after brief error display if session is still active
        restartTimerRef.current = setTimeout(() => {
          if (sessionActiveRef.current) {
            startListeningRef.current?.();
          }
        }, 2000);
      } finally {
        isSubmittingRef.current = false;
      }
    },
    [clearTimers, speakResponse, stopRecognitionInstance, updateVoiceState]
  );

  const startListening = useCallback(async () => {
    if (!sessionActiveRef.current) return;
    if (!SpeechRecognitionAPI) {
      setVoiceError('Web Speech API is not supported in this browser.');
      sessionActiveRef.current = false;
      setIsSessionActive(false);
      updateVoiceState('ERROR');
      return;
    }

    // Wait for any previous recognition instance to finish tearing down
    clearTimers();
    await stopRecognitionInstance();

    if (!sessionActiveRef.current || isSubmittingRef.current) {
      return;
    }

    finalTranscriptRef.current = '';
    latestInterimRef.current = '';
    setInterimTranscript('');
    setVoiceError('');
    updateVoiceState('LISTENING');

    const gen = ++recognitionGenRef.current;
    const recognition = new SpeechRecognitionAPI();
    recognition.lang = recognitionLangRef.current || 'en-IN';
    recognition.interimResults = true;
    recognition.continuous = true;
    recognition.maxAlternatives = 3;

    recognition.onstart = () => {
      if (gen !== recognitionGenRef.current || !sessionActiveRef.current) return;
      setVoiceError('');
    };

    recognition.onresult = (event) => {
      if (gen !== recognitionGenRef.current || !sessionActiveRef.current || isSubmittingRef.current) return;

      let finalChunk = '';
      let interimChunk = '';

      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        const result = event.results[i];
        const transcript = selectBestTranscriptAlternative(result);
        if (result.isFinal) {
          finalChunk += `${transcript} `;
        } else {
          interimChunk += `${transcript} `;
        }
      }

      if (finalChunk) {
        finalTranscriptRef.current = applyContextualTranscriptCorrection(
          `${finalTranscriptRef.current} ${finalChunk}`
        );
      }
      latestInterimRef.current = applyContextualTranscriptCorrection(interimChunk);

      const combined = `${finalTranscriptRef.current} ${latestInterimRef.current}`.trim();
      setInterimTranscript(combined);

      // Reset 1.2s silence detection timer whenever user speaks
      if (combined) {
        if (silenceTimerRef.current) {
          clearTimeout(silenceTimerRef.current);
        }
        silenceTimerRef.current = setTimeout(() => {
          const utteranceToSend =
            `${finalTranscriptRef.current} ${latestInterimRef.current}`.trim();
          if (utteranceToSend && sessionActiveRef.current && !isSubmittingRef.current) {
            submitUtterance(utteranceToSend);
          }
        }, SILENCE_DELAY_MS);
      }
    };

    recognition.onerror = (event) => {
      if (gen !== recognitionGenRef.current) return;
      const code = event?.error;
      // 'aborted' and 'no-speech' are normal lifecycle events
      if (code === 'aborted' || code === 'no-speech') {
        return;
      }

      if (code === 'not-allowed' || code === 'service-not-allowed' || code === 'audio-capture') {
        clearTimers();
        stopRecognitionInstance();
        sessionActiveRef.current = false;
        setIsSessionActive(false);
        setVoiceError(
          code === 'audio-capture'
            ? 'No microphone detected. Please connect a microphone.'
            : 'Microphone permission denied. Please allow microphone access.'
        );
        updateVoiceState('ERROR');
        return;
      }

      if (code === 'language-not-supported') {
        clearTimers();
        stopRecognitionInstance();
        sessionActiveRef.current = false;
        setIsSessionActive(false);
        setVoiceError(`Speech recognition language (${recognitionLangRef.current}) is not supported in this browser.`);
        updateVoiceState('ERROR');
        return;
      }

      if (code === 'network') {
        setVoiceError('Speech recognition network interruption. Reconnecting…');
        return;
      }

      setVoiceError(`Speech recognition error: ${code}`);
      updateVoiceState('ERROR');
    };

    recognition.onend = () => {
      if (gen !== recognitionGenRef.current) {
        return;
      }
      if (recognitionRef.current === recognition) {
        recognitionRef.current = null;
      }

      // Do NOT restart while THINKING, SPEAKING, or when session has ended
      if (
        !sessionActiveRef.current ||
        isSubmittingRef.current ||
        voiceStateRef.current === 'THINKING' ||
        voiceStateRef.current === 'SPEAKING'
      ) {
        return;
      }

      // If there's an unsubmitted transcript when recognition ended unexpectedly, submit it
      const pendingText = `${finalTranscriptRef.current} ${latestInterimRef.current}`.trim();
      if (pendingText) {
        submitUtterance(pendingText);
        return;
      }

      // Unexpected disconnection in LISTENING/ERROR -> restart smoothly
      restartTimerRef.current = setTimeout(() => {
        if (
          sessionActiveRef.current &&
          !isSubmittingRef.current &&
          voiceStateRef.current !== 'THINKING' &&
          voiceStateRef.current !== 'SPEAKING'
        ) {
          startListeningRef.current?.();
        }
      }, RESTART_DELAY_MS);
    };

    recognitionRef.current = recognition;
    try {
      recognition.start();
    } catch (err) {
      recognitionRef.current = null;
      setVoiceError(err?.message || 'Unable to start speech recognition.');
      updateVoiceState('ERROR');
    }
  }, [SpeechRecognitionAPI, clearTimers, stopRecognitionInstance, submitUtterance, updateVoiceState]);

  useEffect(() => {
    startListeningRef.current = startListening;
  }, [startListening]);

  const stopSession = useCallback(() => {
    sessionActiveRef.current = false;
    isSubmittingRef.current = false;
    setIsSessionActive(false);
    clearTimers();
    stopRecognitionInstance();
    cancelSpeech();
    finalTranscriptRef.current = '';
    latestInterimRef.current = '';
    setInterimTranscript('');
    setVoiceError('');
    updateVoiceState('IDLE');
  }, [cancelSpeech, clearTimers, stopRecognitionInstance, updateVoiceState]);

  const startSession = useCallback(() => {
    if (!isRecognitionSupported) {
      setVoiceError('Web Speech API (SpeechRecognition) is not supported in this browser.');
      updateVoiceState('ERROR');
      return;
    }
    if (sessionActiveRef.current) return;
    sessionActiveRef.current = true;
    setIsSessionActive(true);
    setVoiceError('');
    startListening();
  }, [isRecognitionSupported, startListening, updateVoiceState]);

  const toggleSession = useCallback(() => {
    if (sessionActiveRef.current) {
      stopSession();
    } else {
      startSession();
    }
  }, [startSession, stopSession]);

  // Clean up all voice resources on unmount
  useEffect(() => {
    return () => {
      sessionActiveRef.current = false;
      clearTimers();
      stopRecognitionInstance();
      cancelSpeech();
    };
  }, [cancelSpeech, clearTimers, stopRecognitionInstance]);

  const setRecognitionLang = useCallback((nextLang) => {
    const normalized = nextLang === 'ta-IN' ? 'ta-IN' : 'en-IN';
    if (recognitionLangRef.current === normalized) return;
    recognitionLangRef.current = normalized;
    setRecognitionLangState(normalized);
    if (sessionActiveRef.current && voiceStateRef.current === 'LISTENING') {
      startListeningRef.current?.();
    }
  }, []);

  return {
    isSessionActive,
    voiceState,
    interimTranscript,
    voiceError,
    recognitionLang,
    setRecognitionLang,
    isRecognitionSupported,
    isSynthesisSupported,
    startSession,
    stopSession,
    toggleSession,
    clearVoiceError: () => setVoiceError(''),
  };
}
