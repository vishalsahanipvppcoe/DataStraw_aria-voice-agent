import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  getSpeechRecognitionConstructor,
  type BrowserSpeechRecognition,
} from '../speech/speechTypes.ts';
import {
  categorizeVoices,
  decideAutoRestart,
  detectSpeechCapabilities,
  mapSpeechError,
  splitIntoSentences,
  type VoiceSummary,
} from '../speech/speechUtils.ts';
import {
  resolveDiagnosticsVoiceSelection,
  selectDiagnosticsSpeechVoice,
} from '../speech/voiceSelector.ts';

interface TranscriptEntry {
  id: number;
  timestamp: string;
  lang: string;
  rawTranscript: string;
  confidence: number | null;
  duringAriaTts: boolean;
  delayMs: number | null;
}

interface EventLogEntry {
  id: number;
  timestamp: string;
  message: string;
}

const SAMPLE_ENGLISH =
  'Hello! Welcome to Aura Skincare support. How can I help you with your order today?';

const SAMPLE_HINDI =
  'नमस्ते! ऑरा स्किनकेयर सपोर्ट में आपका स्वागत है। आज मैं आपके ऑर्डर में कैसे मदद कर सकती हूँ?';

const SAMPLE_HINGLISH =
  'Namaste! Aap apna order ID aur phone ke last four digits bata dijiye, main abhi check kar deti hoon.';

const SAMPLE_LONG_REPLY =
  'Thank you for calling Aura Skincare support, I am happy to explain our policies clearly. ' +
  'Shipping is completely free on orders of four hundred ninety nine rupees and above, while orders below that have a fifty rupee shipping fee and arrive in three to five business days. ' +
  'If you want to return an item, we accept returns within seven days of delivery only for unopened and unused products in their original packaging. ' +
  'For damaged or defective items, please report the issue within forty eight hours of delivery along with photos so we can arrange a replacement. ' +
  'Orders can be cancelled only while they are still in processing, and Cash on Delivery is available up to two thousand five hundred rupees. ' +
  'Please let me know your order ID and the last four digits of your phone number so I can check your order right away.';

const DIGIT_TEST_PHRASES = [
  'English: "Order one zero three, phone one one seven seven"',
  'Hindi: "ऑर्डर एक शून्य तीन, फ़ोन एक एक सात सात"',
  'Hinglish: "Mera order O R D one zero three hai, digits double one seven seven"',
];

function nowTime(): string {
  return new Date().toLocaleTimeString('en-IN', { hour12: false });
}

function toVoiceSummary(voice: SpeechSynthesisVoice): VoiceSummary {
  return {
    name: voice.name,
    lang: voice.lang,
    localService: voice.localService,
    default: voice.default,
  };
}

export function SpeechDiagnostics() {
  const capabilities = useMemo(
    () =>
      detectSpeechCapabilities({
        SpeechRecognition: (window as unknown as { SpeechRecognition?: unknown }).SpeechRecognition,
        webkitSpeechRecognition: (window as unknown as { webkitSpeechRecognition?: unknown })
          .webkitSpeechRecognition,
        speechSynthesis: 'speechSynthesis' in window ? window.speechSynthesis : undefined,
        navigator,
      }),
    [],
  );

  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
  const [selectedVoiceName, setSelectedVoiceName] = useState('');
  const [speed, setSpeed] = useState<number>(1.0);
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [ttsStartDelayMs, setTtsStartDelayMs] = useState<number | null>(null);
  const [ttsTotalMs, setTtsTotalMs] = useState<number | null>(null);
  const [ttsProgress, setTtsProgress] = useState('');

  const [sttLang, setSttLang] = useState<'en-IN' | 'hi-IN' | 'en-US'>('en-IN');
  const [isListening, setIsListening] = useState(false);
  const [bargeInEnabled, setBargeInEnabled] = useState(true);
  const [interimText, setInterimText] = useState('');
  const [interimWhileAriaSpoke, setInterimWhileAriaSpoke] = useState(false);
  const [transcripts, setTranscripts] = useState<TranscriptEntry[]>([]);
  const [logs, setLogs] = useState<EventLogEntry[]>([]);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [rmsLevel, setRmsLevel] = useState(0);
  const [peakRms, setPeakRms] = useState(0);

  const isManualVoiceSelectionRef = useRef(false);
  const nextIdRef = useRef(1);
  const isSpeakingRef = useRef(false);
  const bargeInEnabledRef = useRef(bargeInEnabled);
  const ttsRunIdRef = useRef(0);
  const recognitionRef = useRef<BrowserSpeechRecognition | null>(null);
  const launchRecognitionRef = useRef<(langToUse: 'en-IN' | 'hi-IN' | 'en-US') => void>(
    () => {},
  );
  const userActiveRef = useRef(false);
  const lastErrorRef = useRef<string | null>(null);
  const restartCountRef = useRef(0);
  const restartTimerRef = useRef<number | null>(null);
  const speechEndTimeRef = useRef<number | null>(null);

  useEffect(() => {
    bargeInEnabledRef.current = bargeInEnabled;
  }, [bargeInEnabled]);

  const audioCtxRef = useRef<AudioContext | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const rafIdRef = useRef<number | null>(null);

  const appendLog = useCallback((message: string) => {
    const id = nextIdRef.current++;
    setLogs((prev) => [{ id, timestamp: nowTime(), message }, ...prev.slice(0, 39)]);
  }, []);

  const categorizedVoices = useMemo(
    () => categorizeVoices(voices.map(toVoiceSummary)),
    [voices],
  );

  // Load Chrome voices (speechSynthesis populates asynchronously on voiceschanged)
  useEffect(() => {
    if (!capabilities.hasSynthesis) {
      return;
    }

    const loadVoices = () => {
      const list = window.speechSynthesis.getVoices();
      setVoices(list);
      if (list.length > 0) {
        setSelectedVoiceName((current) =>
          resolveDiagnosticsVoiceSelection({
            voices: list,
            currentVoiceName: current,
            isManualSelection: isManualVoiceSelectionRef.current,
          }),
        );
      }
    };

    loadVoices();
    window.speechSynthesis.addEventListener('voiceschanged', loadVoices);
    return () => {
      window.speechSynthesis.removeEventListener('voiceschanged', loadVoices);
    };
  }, [capabilities.hasSynthesis]);

  const stopSpeaking = useCallback(
    (reason?: string) => {
      ttsRunIdRef.current += 1;
      isSpeakingRef.current = false;
      setIsSpeaking(false);
      setTtsProgress('');
      if (capabilities.hasSynthesis) {
        window.speechSynthesis.cancel();
      }
      if (reason) {
        appendLog(reason);
      }
    },
    [appendLog, capabilities.hasSynthesis],
  );

  const speakText = useCallback(
    (label: string, text: string) => {
      if (!capabilities.hasSynthesis) {
        setErrorBanner('Speech synthesis is unavailable in this browser.');
        return;
      }

      const sentences = splitIntoSentences(text);
      if (sentences.length === 0) {
        return;
      }

      const voicePlan = selectDiagnosticsSpeechVoice(text, voices, selectedVoiceName);
      if (!voicePlan.canSpeak) {
        setErrorBanner(voicePlan.warning);
        appendLog(voicePlan.warning ?? 'Hindi voice unavailable.');
        return;
      }
      if (voicePlan.note) {
        appendLog(voicePlan.note);
      }

      setErrorBanner(null);
      window.speechSynthesis.cancel();
      const runId = ++ttsRunIdRef.current;
      const clickedAt = performance.now();
      let firstStartRecorded = false;
      isSpeakingRef.current = true;
      setIsSpeaking(true);
      setTtsStartDelayMs(null);
      setTtsTotalMs(null);

      const chosenVoice = voicePlan.voice;
      appendLog(
        `TTS start (${label}) at ${speed.toFixed(1)}x in ${sentences.length} chunk(s) using "${chosenVoice?.name ?? 'default'}"`,
      );

      const speakChunk = (index: number) => {
        if (ttsRunIdRef.current !== runId) {
          return;
        }
        if (index >= sentences.length) {
          isSpeakingRef.current = false;
          setIsSpeaking(false);
          const totalMs = Math.round(performance.now() - clickedAt);
          setTtsTotalMs(totalMs);
          setTtsProgress(`Completed ${sentences.length}/${sentences.length} chunks (${totalMs} ms)`);
          appendLog(`TTS finished (${label}) in ${totalMs} ms without cutoff.`);
          return;
        }

        const utterance = new SpeechSynthesisUtterance(sentences[index]);
        if (chosenVoice) {
          utterance.voice = chosenVoice;
          utterance.lang = chosenVoice.lang;
        }
        utterance.rate = speed;

        utterance.onstart = () => {
          if (ttsRunIdRef.current !== runId) {
            return;
          }
          if (!firstStartRecorded) {
            firstStartRecorded = true;
            const startMs = Math.round(performance.now() - clickedAt);
            setTtsStartDelayMs(startMs);
            appendLog(`TTS first chunk onstart in ${startMs} ms.`);
          }
          setTtsProgress(`Speaking chunk ${index + 1}/${sentences.length}`);
        };

        utterance.onend = () => {
          if (ttsRunIdRef.current !== runId) {
            return;
          }
          speakChunk(index + 1);
        };

        utterance.onerror = (event) => {
          if (ttsRunIdRef.current !== runId) {
            return;
          }
          isSpeakingRef.current = false;
          setIsSpeaking(false);
          setTtsProgress(`Stopped on TTS error: ${event.error}`);
          appendLog(`TTS error on chunk ${index + 1}: ${event.error}`);
        };

        window.speechSynthesis.speak(utterance);
      };

      speakChunk(0);
    },
    [appendLog, capabilities.hasSynthesis, selectedVoiceName, speed, voices],
  );

  const stopRmsMonitor = useCallback(() => {
    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
    if (mediaStreamRef.current) {
      for (const track of mediaStreamRef.current.getTracks()) {
        track.stop();
      }
      mediaStreamRef.current = null;
    }
    if (audioCtxRef.current) {
      void audioCtxRef.current.close();
      audioCtxRef.current = null;
    }
    setRmsLevel(0);
  }, []);

  const startRmsMonitor = useCallback(async () => {
    if (!capabilities.hasMediaDevices) {
      appendLog('MediaDevices unavailable; skipping RMS meter.');
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      mediaStreamRef.current = stream;
      const ctx = new AudioContext();
      audioCtxRef.current = ctx;
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      source.connect(analyser);

      const samples = new Uint8Array(analyser.fftSize);
      const tick = () => {
        analyser.getByteTimeDomainData(samples);
        let sumSquares = 0;
        for (let i = 0; i < samples.length; i++) {
          const normalized = (samples[i] - 128) / 128;
          sumSquares += normalized * normalized;
        }
        const rms = Math.sqrt(sumSquares / samples.length);
        setRmsLevel(rms);
        setPeakRms((prev) => (rms > prev ? rms : prev));
        rafIdRef.current = requestAnimationFrame(tick);
      };
      rafIdRef.current = requestAnimationFrame(tick);
    } catch (err) {
      const name = err instanceof Error ? err.name : 'UnknownError';
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        setErrorBanner(
          'Microphone permission denied. Allow mic access in Chrome site settings and try again.',
        );
      } else if (name === 'NotFoundError') {
        setErrorBanner('No microphone found on this computer.');
      } else {
        setErrorBanner(`Microphone error (${name}).`);
      }
      appendLog(`getUserMedia failed: ${name}`);
    }
  }, [appendLog, capabilities.hasMediaDevices]);

  const stopMicTest = useCallback(() => {
    userActiveRef.current = false;
    if (restartTimerRef.current !== null) {
      window.clearTimeout(restartTimerRef.current);
      restartTimerRef.current = null;
    }
    if (recognitionRef.current) {
      try {
        recognitionRef.current.stop();
      } catch {
        // Ignore if recognition already ended
      }
      recognitionRef.current = null;
    }
    stopRmsMonitor();
    setIsListening(false);
    setInterimText('');
    appendLog('Mic test stopped by user.');
  }, [appendLog, stopRmsMonitor]);

  const launchRecognition = useCallback(
    (langToUse: 'en-IN' | 'hi-IN' | 'en-US') => {
      const Ctor = getSpeechRecognitionConstructor();
      if (!Ctor) {
        setErrorBanner(
          'Speech recognition is unavailable. Please open this page in Google Chrome.',
        );
        return;
      }

      const recognition = new Ctor();
      recognition.continuous = true;
      recognition.interimResults = true;
      recognition.maxAlternatives = 1;
      recognition.lang = langToUse;

      recognition.onstart = () => {
        setIsListening(true);
        lastErrorRef.current = null;
        appendLog(`SpeechRecognition started (lang=${langToUse}).`);
      };

      recognition.onspeechend = () => {
        speechEndTimeRef.current = performance.now();
      };

      recognition.onresult = (event) => {
        restartCountRef.current = 0;
        const spokeDuringAria = isSpeakingRef.current;

        for (let i = event.resultIndex; i < event.results.length; i++) {
          const result = event.results[i];
          const alt = result?.[0];
          if (!result || !alt) {
            continue;
          }

          if (spokeDuringAria && bargeInEnabledRef.current) {
            stopSpeaking(`Barge-in triggered by recognition transcript: "${alt.transcript}"`);
          }

          if (result.isFinal) {
            const delayMs =
              speechEndTimeRef.current !== null
                ? Math.round(performance.now() - speechEndTimeRef.current)
                : null;
            speechEndTimeRef.current = null;
            setInterimText('');
            setInterimWhileAriaSpoke(false);

            const id = nextIdRef.current++;
            setTranscripts((prev) => [
              {
                id,
                timestamp: nowTime(),
                lang: langToUse,
                rawTranscript: alt.transcript,
                confidence: Number.isFinite(alt.confidence) ? alt.confidence : null,
                duringAriaTts: spokeDuringAria,
                delayMs,
              },
              ...prev.slice(0, 29),
            ]);

            if (spokeDuringAria) {
              appendLog(
                `[DURING ARIA TTS] Final transcript heard: "${alt.transcript}"`,
              );
            }
          } else {
            setInterimText(alt.transcript);
            setInterimWhileAriaSpoke(spokeDuringAria);
            if (spokeDuringAria) {
              appendLog(`[DURING ARIA TTS] Interim heard: "${alt.transcript}"`);
            }
          }
        }
      };

      recognition.onerror = (event) => {
        lastErrorRef.current = event.error;
        const friendly = mapSpeechError(event.error);
        appendLog(`SpeechRecognition error (${event.error}): ${friendly}`);
        if (
          event.error === 'not-allowed' ||
          event.error === 'service-not-allowed' ||
          event.error === 'audio-capture' ||
          event.error === 'language-not-supported'
        ) {
          setErrorBanner(friendly);
          userActiveRef.current = false;
          stopRmsMonitor();
          setIsListening(false);
        }
      };

      recognition.onend = () => {
        setIsListening(false);
        const decision = decideAutoRestart({
          userActive: userActiveRef.current,
          lastErrorCode: lastErrorRef.current,
          consecutiveRestarts: restartCountRef.current,
        });

        appendLog(`SpeechRecognition ended. ${decision.reason}`);

        if (decision.shouldRestart) {
          restartCountRef.current = decision.nextCount;
          restartTimerRef.current = window.setTimeout(() => {
            if (userActiveRef.current) {
              launchRecognitionRef.current(langToUse);
            }
          }, 250);
        } else {
          userActiveRef.current = false;
          stopRmsMonitor();
        }
      };

      recognitionRef.current = recognition;
      try {
        recognition.start();
      } catch (err) {
        appendLog(
          `SpeechRecognition start threw: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
    [appendLog, stopRmsMonitor, stopSpeaking],
  );

  useEffect(() => {
    launchRecognitionRef.current = launchRecognition;
  }, [launchRecognition]);

  const startMicTest = useCallback(async () => {
    setErrorBanner(null);
    restartCountRef.current = 0;
    lastErrorRef.current = null;
    userActiveRef.current = true;
    setPeakRms(0);
    await startRmsMonitor();
    if (userActiveRef.current) {
      launchRecognition(sttLang);
    }
  }, [launchRecognition, startRmsMonitor, sttLang]);

  const handleLangChange = (nextLang: 'en-IN' | 'hi-IN' | 'en-US') => {
    setSttLang(nextLang);
    if (userActiveRef.current && recognitionRef.current) {
      appendLog(`Switching STT language to ${nextLang}...`);
      try {
        recognitionRef.current.stop();
      } catch {
        // onend handles restart
      }
      if (restartTimerRef.current !== null) {
        window.clearTimeout(restartTimerRef.current);
      }
      restartTimerRef.current = window.setTimeout(() => {
        if (userActiveRef.current) {
          launchRecognition(nextLang);
        }
      }, 300);
    }
  };

  useEffect(() => {
    return () => {
      userActiveRef.current = false;
      if (restartTimerRef.current !== null) {
        window.clearTimeout(restartTimerRef.current);
      }
      try {
        recognitionRef.current?.abort();
      } catch {
        // ignore cleanup error
      }
      if ('speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
      stopRmsMonitor();
    };
  }, [stopRmsMonitor]);

  return (
    <div className="diag-page">
      <header className="diag-header">
        <h1>Aria — Browser Speech Diagnostics (Task 1.5)</h1>
        <p className="muted">
          Simple Chrome STT, TTS, voice, speed, long-reply, and echo/barge-in check.
        </p>
      </header>

      <section className="diag-card">
        <h2>1. Browser Support</h2>
        <div className="status-row">
          <span className={capabilities.hasRecognition ? 'badge ok' : 'badge fail'}>
            SpeechRecognition: {capabilities.hasRecognition ? 'Supported' : 'Missing'}
          </span>
          <span className={capabilities.hasSynthesis ? 'badge ok' : 'badge fail'}>
            SpeechSynthesis: {capabilities.hasSynthesis ? 'Supported' : 'Missing'}
          </span>
          <span className={capabilities.hasMediaDevices ? 'badge ok' : 'badge fail'}>
            Mic MediaDevices: {capabilities.hasMediaDevices ? 'Supported' : 'Missing'}
          </span>
        </div>
        {!capabilities.hasRecognition && (
          <p className="alert fail">
            Chrome SpeechRecognition is missing in this browser. Please open in Google Chrome.
          </p>
        )}
        {capabilities.hasSynthesis && !categorizedVoices.hasHindiVoice && voices.length > 0 && (
          <p className="alert warn">
            No Hindi (hi-IN) voice found on this device. Hindi/Hinglish playback may sound accented
            unless a Hindi voice is installed in Windows/Chrome.
          </p>
        )}
        {errorBanner && <p className="alert fail">{errorBanner}</p>}
      </section>

      <section className="diag-card">
        <h2>2. Voices, Speed &amp; Long Reply (TTS)</h2>
        <div className="controls-grid">
          <label>
            Voice ({voices.length} found — {categorizedVoices.indianEnglish.length} en-IN,{' '}
            {categorizedVoices.hindi.length} hi-IN)
            <select
              value={selectedVoiceName}
              onChange={(e) => {
                isManualVoiceSelectionRef.current = true;
                setSelectedVoiceName(e.target.value);
              }}
            >
              {voices.map((v) => (
                <option key={`${v.name}-${v.lang}`} value={v.name}>
                  {v.name} ({v.lang}){v.localService ? ' [local]' : ' [remote]'}
                </option>
              ))}
            </select>
          </label>
          <div>
            <span>Speed: {speed.toFixed(1)}x</span>
            <div className="btn-row">
              {[0.7, 1.0, 1.3].map((rate) => (
                <button
                  key={rate}
                  type="button"
                  className={speed === rate ? 'btn active' : 'btn'}
                  onClick={() => setSpeed(rate)}
                >
                  {rate.toFixed(1)}x
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="btn-row">
          <button
            type="button"
            className="btn primary"
            onClick={() => speakText('English', SAMPLE_ENGLISH)}
          >
            Speak English
          </button>
          <button
            type="button"
            className="btn primary"
            onClick={() => speakText('Hindi', SAMPLE_HINDI)}
          >
            Speak Hindi
          </button>
          <button
            type="button"
            className="btn primary"
            onClick={() => speakText('Hinglish', SAMPLE_HINGLISH)}
          >
            Speak Hinglish
          </button>
          <button
            type="button"
            className="btn primary"
            onClick={() => speakText('Long 30s+ reply', SAMPLE_LONG_REPLY)}
          >
            Speak 30s+ Long Reply
          </button>
          <button
            type="button"
            className="btn"
            disabled={!isSpeaking}
            onClick={() => stopSpeaking('TTS stopped manually.')}
          >
            Stop Speaking
          </button>
        </div>

        <p className="metrics-line">
          <strong>TTS Status:</strong> {isSpeaking ? 'Speaking' : 'Idle'} |{' '}
          <strong>Start delay:</strong>{' '}
          {ttsStartDelayMs !== null ? `${ttsStartDelayMs} ms` : '—'} |{' '}
          <strong>Total duration:</strong> {ttsTotalMs !== null ? `${ttsTotalMs} ms` : '—'}
          {ttsProgress ? ` | ${ttsProgress}` : ''}
        </p>
      </section>

      <section className="diag-card">
        <h2>3. Mic Recognition, Echo &amp; Spoken Digits (STT)</h2>
        <div className="btn-row">
          <label className="inline-label">
            STT Language:
            <select
              value={sttLang}
              onChange={(e) => handleLangChange(e.target.value as 'en-IN' | 'hi-IN' | 'en-US')}
            >
              <option value="en-IN">en-IN (English / Hinglish)</option>
              <option value="hi-IN">hi-IN (Hindi)</option>
              <option value="en-US">en-US (English US)</option>
            </select>
          </label>
          {!isListening ? (
            <button
              type="button"
              className="btn primary"
              disabled={!capabilities.hasRecognition}
              onClick={() => {
                void startMicTest();
              }}
            >
              Start Mic Test
            </button>
          ) : (
            <button type="button" className="btn danger" onClick={stopMicTest}>
              Stop Mic Test
            </button>
          )}
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={bargeInEnabled}
              onChange={(e) => setBargeInEnabled(e.target.checked)}
            />
            Stop Aria TTS if recognition hears speech (Barge-in test)
          </label>
        </div>

        <div className="rms-box">
          <div className="rms-labels">
            <span>
              <strong>Mic RMS (separate stream):</strong> {(rmsLevel * 100).toFixed(1)}%
            </span>
            <span>
              <strong>Peak:</strong> {(peakRms * 100).toFixed(1)}%
            </span>
          </div>
          <div className="rms-track">
            <div
              className="rms-fill"
              style={{ width: `${Math.min(100, Math.round(rmsLevel * 300))}%` }}
            />
          </div>
          <p className="muted small">
            Note: The RMS bar uses a separate audio stream. Check the transcripts below for{' '}
            <code>[DURING ARIA TTS]</code> tags to see whether Chrome SpeechRecognition itself hears
            Aria over speakers.
          </p>
        </div>

        <div className="phrases-box">
          <strong>Spoken digit test phrases (check raw transcript output below):</strong>
          <ul>
            {DIGIT_TEST_PHRASES.map((phrase) => (
              <li key={phrase}>{phrase}</li>
            ))}
          </ul>
        </div>

        {interimText && (
          <p className="interim-box">
            <strong>Interim raw:</strong> {interimText}{' '}
            {interimWhileAriaSpoke && <span className="tag-echo">[DURING ARIA TTS]</span>}
          </p>
        )}

        <div className="columns-two">
          <div>
            <h3>Raw Final Transcripts ({transcripts.length})</h3>
            <ul className="log-list">
              {transcripts.map((entry) => (
                <li key={entry.id}>
                  <span className="mono">[{entry.timestamp}]</span>{' '}
                  <span className="mono">({entry.lang})</span>{' '}
                  {entry.duringAriaTts && <span className="tag-echo">[DURING ARIA TTS]</span>}{' '}
                  <code>{entry.rawTranscript}</code>
                  {entry.confidence !== null && (
                    <span className="muted"> (conf {entry.confidence.toFixed(2)})</span>
                  )}
                  {entry.delayMs !== null && (
                    <span className="muted"> ({entry.delayMs} ms)</span>
                  )}
                </li>
              ))}
            </ul>
          </div>

          <div>
            <h3>Event &amp; Auto-Restart Log ({logs.length})</h3>
            <ul className="log-list">
              {logs.map((entry) => (
                <li key={entry.id}>
                  <span className="mono">[{entry.timestamp}]</span> {entry.message}
                </li>
              ))}
            </ul>
          </div>
        </div>
      </section>
    </div>
  );
}
