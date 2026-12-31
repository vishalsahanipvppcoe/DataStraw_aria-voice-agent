import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  CallStartCoordinator,
  fetchStatusHealth,
  type CallSessionSnapshot,
  type ParsedStatusResult,
} from '../call/callState.ts';
import {
  RecognitionSupervisor,
  resolveInitialSttLang,
  UTTERANCE_SETTLE_MS,
  VoiceConversationController,
  type ConversationMessage,
  type TtsDriver,
} from '../call/voiceLoop.ts';
import { getSpeechRecognitionConstructor } from '../speech/speechTypes.ts';
import { detectSpeechCapabilities } from '../speech/speechUtils.ts';
import {
  buildVoicePreviewText,
  getApprovedFemaleVoices,
  selectFemaleVoiceForText,
  type VoiceOptionLike,
} from '../speech/voiceSelector.ts';
import {
  loadDemoOrders,
  resetDemoOrders,
  saveDemoOrderStatus,
} from '../orders/orderStore.ts';
import type { AuraOrder } from '../../shared/orders.ts';
import type { HumanHandoffRecord } from '../../shared/orderTools.ts';
import { clampSpeechSpeed, type VoiceSettings } from '../settings/voiceSettings.ts';
import {
  loadCallRecords,
  saveCallRecord,
  type StructuredCallRecord,
} from '../records/callStorage.ts';
import {
  buildFailedStartCallRecord,
  buildStructuredCallRecord,
} from '../records/callRecordBuilder.ts';
import { CallRecordDetailCard } from './CallHistoryPanel.tsx';

export interface CallPanelProps {
  voiceSettings: VoiceSettings;
  voices: readonly SpeechSynthesisVoice[];
  onCallActiveChange?: (active: boolean) => void;
  onTurnBusyChange?: (busy: boolean) => void;
  registerPreviewRunner?: (fn: ((voice: VoiceOptionLike) => void) | null) => void;
  onCallRecordsChange?: (records: StructuredCallRecord[], storageWarning: string | null) => void;
  middlePanel?: ReactNode;
}

function getOrderStatusBadgeClass(status: AuraOrder['status']): string {
  switch (status) {
    case 'Processing':
      return 'badge processing';
    case 'Cancelled':
      return 'badge fail';
    case 'Delivered':
      return 'badge ok';
    case 'Shipped':
      return 'badge info';
    default:
      return 'badge warn';
  }
}

export function CallPanel({
  voiceSettings,
  voices,
  onCallActiveChange,
  onTurnBusyChange,
  registerPreviewRunner,
  onCallRecordsChange,
  middlePanel,
}: CallPanelProps) {
  const [coordinator] = useState(() => new CallStartCoordinator());
  const voiceSettingsRef = useRef<VoiceSettings>(voiceSettings);
  useEffect(() => {
    voiceSettingsRef.current = voiceSettings;
  }, [voiceSettings]);

  const activeUtterancesRef = useRef<Set<SpeechSynthesisUtterance>>(new Set());

  const speakUtteranceSafely = useCallback(
    (
      chunkText: string,
      voice: SpeechSynthesisVoice,
      rate: number,
      handlers: {
        onStart: () => void;
        onEnd: () => void;
        onError: (code: string) => void;
      },
    ) => {
      const utterance = new SpeechSynthesisUtterance(chunkText);
      utterance.voice = voice;
      utterance.lang = voice.lang;
      utterance.rate = clampSpeechSpeed(rate);
      activeUtterancesRef.current.add(utterance);
      const release = () => {
        activeUtterancesRef.current.delete(utterance);
      };
      utterance.onstart = () => handlers.onStart();
      utterance.onend = () => {
        release();
        handlers.onEnd();
      };
      utterance.onerror = (ev) => {
        release();
        handlers.onError(ev.error);
      };
      window.speechSynthesis.speak(utterance);
    },
    [],
  );

  const voicesRef = useRef<readonly SpeechSynthesisVoice[]>(voices);
  useEffect(() => {
    voicesRef.current = voices;
  }, [voices]);

  const activeSttLangRef = useRef<'en-IN' | 'hi-IN'>('en-IN');
  const [activeSttLang, setActiveSttLang] = useState<'en-IN' | 'hi-IN'>('en-IN');
  const supervisorRef = useRef<RecognitionSupervisor | null>(null);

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

  const hasSpeechSupport =
    capabilities.hasRecognition && capabilities.hasSynthesis && capabilities.hasMediaDevices;

  const [snapshot, setSnapshot] = useState<CallSessionSnapshot>({
    phase: 'idle',
    checkingStep: null,
    statusHealth: null,
    errorMessage: null,
  });
  const [serverProbe, setServerProbe] = useState<{
    checking: boolean;
    result: ParsedStatusResult | null;
  }>({ checking: true, result: null });

  const [turnStatus, setTurnStatus] = useState<
    'Idle' | 'Listening' | 'Thinking' | 'Speaking' | 'Resuming mic'
  >('Idle');
  const [interimText, setInterimText] = useState('');
  const [messages, setMessages] = useState<ConversationMessage[]>([]);
  const [chatError, setChatError] = useState<string | null>(null);
  const [voiceWarning, setVoiceWarning] = useState<string | null>(null);
  const [micWarning, setMicWarning] = useState<string | null>(null);
  const [lastLatency, setLastLatency] = useState<{
    model: string;
    serverLatencyMs: number;
    totalLatencyMs: number;
    modelCalls?: number;
  } | null>(null);
  const [sessionMeta, setSessionMeta] = useState<{
    verifiedOrderId: string | null;
    toolsUsed: string[];
    handoff: HumanHandoffRecord | null;
  }>({ verifiedOrderId: null, toolsUsed: [], handoff: null });
  const [handoffCard, setHandoffCard] = useState<HumanHandoffRecord | null>(null);
  const [lastCallRecord, setLastCallRecord] = useState<StructuredCallRecord | null>(null);
  const [orderState, setOrderState] = useState(() => loadDemoOrders());
  const [draftText, setDraftText] = useState('');
  const [textSessionActive, setTextSessionActive] = useState(false);

  const controllerRef = useRef<VoiceConversationController | null>(null);
  const autoEndRef = useRef<() => void>(() => undefined);
  const savedCallSessionKeysRef = useRef<Set<string>>(new Set());

  const persistActiveCallOnce = useCallback(() => {
    const controller = controllerRef.current;
    if (!controller?.isActive()) {
      return;
    }
    const source = controller.exportCallSnapshot();
    const sessionKey = source.callSessionId || source.startedAtIso;
    if (savedCallSessionKeysRef.current.has(sessionKey)) {
      return;
    }
    savedCallSessionKeysRef.current.add(sessionKey);
    const existing = loadCallRecords().records;
    const record = buildStructuredCallRecord({ existingRecords: existing, source });
    const saved = saveCallRecord(record);
    setLastCallRecord(record);
    onCallRecordsChange?.(saved.records, saved.storageWarning);
  }, [onCallRecordsChange]);

  const approvedFemaleVoices = useMemo(() => getApprovedFemaleVoices(voices), [voices]);

  useEffect(() => {
    const supervisor = new RecognitionSupervisor({
      createRecognition: (handlers) => {
        const Ctor = getSpeechRecognitionConstructor();
        if (!Ctor) {
          return null;
        }
        const rec = new Ctor();
        rec.lang = activeSttLangRef.current;
        rec.continuous = true;
        rec.interimResults = true;
        rec.maxAlternatives = 3;

        rec.onstart = () => handlers.onStart();
        rec.onspeechend = () => handlers.onSpeechEnd();
        rec.onsoundend = () => handlers.onSpeechEnd();
        rec.onresult = (event) => {
          const interimChunks: string[] = [];
          const newFinalChunks: string[] = [];
          const interimAlternatives: string[] = [];
          const finalAlternatives: string[] = [];

          for (let i = 0; i < event.results.length; i++) {
            const result = event.results[i];
            const primary = result?.[0];
            if (!result || !primary) {
              continue;
            }
            if (result.isFinal) {
              if (i >= event.resultIndex) {
                newFinalChunks.push(primary.transcript);
                for (let altIdx = 1; altIdx < Math.min(result.length, 3); altIdx += 1) {
                  const alt = result[altIdx];
                  if (alt?.transcript) {
                    finalAlternatives.push(alt.transcript);
                  }
                }
              }
            } else {
              interimChunks.push(primary.transcript);
              for (let altIdx = 1; altIdx < Math.min(result.length, 3); altIdx += 1) {
                const alt = result[altIdx];
                if (alt?.transcript) {
                  interimAlternatives.push(alt.transcript);
                }
              }
            }
          }
          if (newFinalChunks.length > 0 || finalAlternatives.length > 0) {
            handlers.onFinalTranscript(newFinalChunks.join(' '), finalAlternatives);
          }
          handlers.onInterimTranscript(interimChunks.join(' ').trim(), interimAlternatives);
        };
        rec.onerror = (event) => handlers.onError(event.error);
        rec.onend = () => handlers.onEnd();
        return rec;
      },
      onListeningChange: (listening) => {
        if (!controllerRef.current?.isActive()) {
          return;
        }
        if (listening) {
          setTurnStatus((current) =>
            current === 'Idle' || current === 'Resuming mic' || current === 'Listening'
              ? 'Listening'
              : current,
          );
        } else {
          setTurnStatus((current) => (current === 'Listening' ? 'Resuming mic' : current));
        }
      },
      onInterimTranscript: (text) => {
        setInterimText(text);
      },
      onFinalTranscript: (transcript, speechEndAt) => {
        setInterimText('');
        void controllerRef.current?.handleFinalTranscript(transcript, speechEndAt);
      },
      onMicStatus: (msg, isFatal) => {
        setMicWarning(msg);
        if (isFatal) {
          setTurnStatus('Idle');
        }
      },
    });

    const controller = new VoiceConversationController({
      supervisor,
      getTtsDriverForText: (text) => {
        const currentVoices =
          voicesRef.current.length > 0
            ? voicesRef.current
            : capabilities.hasSynthesis
              ? window.speechSynthesis.getVoices()
              : [];

        const selection = selectFemaleVoiceForText(
          text,
          currentVoices,
          voiceSettingsRef.current.preferredVoiceName,
          voiceSettingsRef.current.language,
        );
        if (!selection.canSpeak || !selection.voice) {
          return {
            driver: null,
            rate: 1.0,
            warning: selection.warning,
          };
        }

        const chosenVoice = selection.voice;
        const activeRate = clampSpeechSpeed(voiceSettingsRef.current.speed);
        let cancelledPriorQueue = false;
        const driver: TtsDriver = {
          speakChunk: (chunkText, handlers) => {
            if (!cancelledPriorQueue) {
              activeUtterancesRef.current.clear();
              window.speechSynthesis.cancel();
              cancelledPriorQueue = true;
            }
            speakUtteranceSafely(chunkText, chosenVoice, activeRate, handlers);
          },
          cancel: () => {
            activeUtterancesRef.current.clear();
            window.speechSynthesis.cancel();
          },
        };

        return {
          driver,
          rate: activeRate,
          warning: selection.warning,
        };
      },
      onStatusChange: (status) => {
        setTurnStatus(status);
      },
      onMessagesChange: (next) => {
        setMessages(next);
      },
      onError: (err) => {
        setChatError(err);
      },
      onWarning: (warn) => {
        setVoiceWarning(warn);
      },
      onLatencyUpdate: (info) => {
        setLastLatency(info);
      },
      onSessionMetaChange: (meta) => {
        setSessionMeta(meta);
        if (meta.handoff) {
          setHandoffCard(meta.handoff);
        }
      },
      getLocallyCancelledOrderIds: () =>
        loadDemoOrders().orders.filter((o) => o.status === 'Cancelled').map((o) => o.orderId),
      onOrderCancelled: (orderId) => {
        const saved = saveDemoOrderStatus(orderId, 'Cancelled');
        setOrderState({ orders: saved.orders, storageWarning: saved.storageWarning });
      },
      getVoiceSettings: () => voiceSettingsRef.current,
      onAutoDetectLanguageChange: (detectedLang) => {
        const nextMicLang: 'en-IN' | 'hi-IN' =
          detectedLang === 'Hindi' || detectedLang === 'Hinglish' ? 'hi-IN' : 'en-IN';
        if (activeSttLangRef.current !== nextMicLang) {
          activeSttLangRef.current = nextMicLang;
          setActiveSttLang(nextMicLang);
          supervisorRef.current?.switchRecognitionLanguage();
        }
      },
      onAutoEndCall: () => {
        autoEndRef.current();
      },
    });

    supervisorRef.current = supervisor;
    controllerRef.current = controller;

    return () => {
      persistActiveCallOnce();
      controller.endSession();
      controllerRef.current = null;
      supervisorRef.current = null;
    };
  }, [capabilities.hasSynthesis, persistActiveCallOnce, speakUtteranceSafely]);

  useEffect(() => {
    const handlePageHide = () => {
      persistActiveCallOnce();
    };
    window.addEventListener('pagehide', handlePageHide);
    return () => {
      window.removeEventListener('pagehide', handlePageHide);
    };
  }, [persistActiveCallOnce]);

  const runServerCheck = useCallback(async () => {
    setServerProbe((prev) => ({ checking: true, result: prev.result }));
    const result = await fetchStatusHealth();
    setServerProbe({ checking: false, result });
  }, []);

  useEffect(() => {
    const statusAbort = new AbortController();
    void fetchStatusHealth(statusAbort.signal).then((result) => {
      if (!statusAbort.signal.aborted) {
        setServerProbe({ checking: false, result });
      }
    });

    return () => {
      statusAbort.abort();
      coordinator.endCall();
      controllerRef.current?.endSession();
      if ('speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
    };
  }, [coordinator]);

  const handleStartCall = useCallback(() => {
    const existingController = controllerRef.current;
    if (existingController?.isActive() && existingController.isTextSessionActive()) {
      persistActiveCallOnce();
      existingController.endSession();
    }

    setTextSessionActive(false);
    setChatError(null);
    setVoiceWarning(null);
    setMicWarning(null);
    setInterimText('');
    setLastLatency(null);
    setHandoffCard(null);

    void coordinator
      .startCall({
        hasSpeechSupport,
        checkStatus: async (signal) => {
          const result = await fetchStatusHealth(signal);
          if (!signal.aborted) {
            setServerProbe({ checking: false, result });
          }
          return result;
        },
        requestMicPermission: async () => {
          const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
          return {
            release: () => {
              for (const track of stream.getTracks()) {
                track.stop();
              }
            },
          };
        },
        onStateChange: (next) => {
          setSnapshot(next);
        },
      })
      .then((outcome) => {
        if (outcome.started) {
          const initialLang = resolveInitialSttLang(voiceSettingsRef.current.language);
          activeSttLangRef.current = initialLang;
          setActiveSttLang(initialLang);
          controllerRef.current?.startSession();
          return;
        }
        if (
          outcome.reason === 'unsupported_browser' ||
          outcome.reason === 'status_failed' ||
          outcome.reason === 'mic_failed'
        ) {
          const latestSnapshot = coordinator.getSnapshot();
          const existing = loadCallRecords().records;
          const failedRecord = buildFailedStartCallRecord({
            existingRecords: existing,
            errorMessage: latestSnapshot.errorMessage ?? 'Call could not connect.',
            voiceSettings: voiceSettingsRef.current,
          });
          const saved = saveCallRecord(failedRecord);
          setLastCallRecord(failedRecord);
          onCallRecordsChange?.(saved.records, saved.storageWarning);
        }
      });
  }, [coordinator, hasSpeechSupport, onCallRecordsChange, persistActiveCallOnce]);

  const handleEndCall = useCallback(() => {
    persistActiveCallOnce();
    controllerRef.current?.endSession();
    setTextSessionActive(false);
    setInterimText('');
    coordinator.endCall((next) => {
      setSnapshot(next);
    });
  }, [coordinator, persistActiveCallOnce]);

  useEffect(() => {
    autoEndRef.current = handleEndCall;
  }, [handleEndCall]);

  const handleSendTypedMessage = useCallback(() => {
    const trimmed = draftText.trim();
    const controller = controllerRef.current;
    if (!trimmed || !controller || turnStatus === 'Thinking') {
      return;
    }
    setDraftText('');
    setChatError(null);
    if (!controller.isActive()) {
      setTextSessionActive(true);
    }
    void controller.sendTypedMessage(trimmed);
  }, [draftText, turnStatus]);

  const handleToggleMicLang = useCallback(() => {
    const nextLang: 'en-IN' | 'hi-IN' =
      activeSttLangRef.current === 'hi-IN' ? 'en-IN' : 'hi-IN';
    activeSttLangRef.current = nextLang;
    setActiveSttLang(nextLang);
    supervisorRef.current?.switchRecognitionLanguage();
  }, []);

  const handleResetDemoData = useCallback(() => {
    const reset = resetDemoOrders();
    setOrderState({ orders: reset.orders, storageWarning: reset.storageWarning });
    setHandoffCard(null);
    controllerRef.current?.clearSessionToken();
  }, []);

  useEffect(() => {
    if (!registerPreviewRunner) {
      return;
    }
    registerPreviewRunner((voiceOption) => {
      if (!capabilities.hasSynthesis || !controllerRef.current) {
        return;
      }
      const matched =
        voicesRef.current.find(
          (v) => v.name === voiceOption.name && v.lang === voiceOption.lang,
        ) ?? null;
      if (!matched) {
        return;
      }
      const previewText = buildVoicePreviewText(matched);
      const previewRate = clampSpeechSpeed(voiceSettingsRef.current.speed);
      const driver: TtsDriver = {
        speakChunk: (chunkText, handlers) => {
          activeUtterancesRef.current.clear();
          window.speechSynthesis.cancel();
          speakUtteranceSafely(chunkText, matched, previewRate, handlers);
        },
        cancel: () => {
          activeUtterancesRef.current.clear();
          window.speechSynthesis.cancel();
        },
      };
      controllerRef.current.playVoicePreview(previewText, driver, previewRate);
    });
    return () => {
      registerPreviewRunner(null);
    };
  }, [capabilities.hasSynthesis, registerPreviewRunner, speakUtteranceSafely]);

  const isChecking = snapshot.phase === 'checking';
  const isActive = snapshot.phase === 'active';
  const isSessionOpen = isActive || textSessionActive;

  useEffect(() => {
    onCallActiveChange?.(isActive || isChecking);
  }, [isActive, isChecking, onCallActiveChange]);

  useEffect(() => {
    onTurnBusyChange?.(
      (isActive || textSessionActive) && (turnStatus === 'Thinking' || turnStatus === 'Speaking'),
    );
  }, [isActive, textSessionActive, turnStatus, onTurnBusyChange]);

  const statusBadgeText = serverProbe.checking
    ? 'Checking server...'
    : serverProbe.result?.ok
      ? `Server Ready (${serverProbe.result.status?.primaryModel ?? 'Gemini'})`
      : 'Server Unavailable';

  const callStatusLabel = (() => {
    switch (snapshot.phase) {
      case 'idle':
        return 'Ready to call';
      case 'checking':
        return snapshot.checkingStep ?? 'Connecting...';
      case 'active':
        return turnStatus;
      case 'ended':
        return 'Call Ended';
      case 'error':
        return 'Call Failed';
    }
  })();

  return (
    <>
      <section className="diag-card call-column" aria-label="Aria Voice Support">
        <div className="call-header-top">
          <h2>Aria — Aura Skincare Voice Support</h2>
          <p className="muted">
            Click Start Call and speak naturally. Language mic mode ({voiceSettings.language} →{' '}
            {resolveInitialSttLang(voiceSettings.language)}) starts per call (use Mic toggle to
            flip EN/HI mid-call); barge-in lets you interrupt Aria while filtering brief noise and
            speaker echo.
          </p>
        </div>

        <div className="server-status-group">
          <span
            className={
              serverProbe.checking
                ? 'badge warn'
                : serverProbe.result?.ok
                  ? 'badge ok'
                  : 'badge fail'
            }
          >
            {statusBadgeText}
          </span>
          <button
            type="button"
            className="btn btn-sm"
            disabled={serverProbe.checking || isChecking || isActive}
            onClick={() => {
              void runServerCheck();
            }}
          >
            Recheck Server
          </button>
        </div>

        <div className="call-controls-row">
          <button
            type="button"
            className="btn primary"
            disabled={isChecking || isActive}
            onClick={handleStartCall}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
              <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
              <line x1="12" x2="12" y1="19" y2="22" />
            </svg>
            {isChecking ? 'Starting Call...' : 'Start Call'}
          </button>
          <button
            type="button"
            className="btn danger"
            disabled={!isChecking && !isSessionOpen}
            onClick={handleEndCall}
          >
            {isActive || isChecking ? 'End Call' : textSessionActive ? 'End Chat' : 'End Call'}
          </button>
          <button
            type="button"
            className="btn"
            disabled={!isActive}
            onClick={handleToggleMicLang}
            title="Switch browser speech recognition between English/Hinglish (en-IN) and Hindi (hi-IN) mid-call"
          >
            Mic: {activeSttLang === 'hi-IN' ? 'Hindi (hi-IN)' : 'EN / Hinglish (en-IN)'}
          </button>
        </div>

        <div className="call-status-bar">
          <span>
            <strong>Status:</strong> {callStatusLabel}
          </span>
          <span aria-hidden="true">•</span>
          <span>Female voices available: {approvedFemaleVoices.length}</span>
        </div>

        {(sessionMeta.verifiedOrderId || sessionMeta.toolsUsed.length > 0) && (
          <p className="metrics-line">
            <strong>Verified order:</strong> {sessionMeta.verifiedOrderId ?? 'None'}
            {' | '}
            <strong>Tools used:</strong>{' '}
            {sessionMeta.toolsUsed.length > 0 ? sessionMeta.toolsUsed.join(', ') : 'None'}
          </p>
        )}

        {!hasSpeechSupport && (
          <p className="alert fail">
            Chrome SpeechRecognition, SpeechSynthesis, and Microphone access are required. Please
            open this app in Google Chrome.
          </p>
        )}

        {voices.length > 0 && approvedFemaleVoices.length === 0 && (
          <p className="alert warn">
            No approved female voice was found on this browser. Audio playback will be skipped
            instead of using an unapproved voice.
          </p>
        )}

        {serverProbe.result && !serverProbe.result.ok && snapshot.phase !== 'error' && (
          <p className="alert fail">{serverProbe.result.error}</p>
        )}

        {snapshot.errorMessage && <p className="alert fail">{snapshot.errorMessage}</p>}
        {chatError && <p className="alert fail">{chatError}</p>}
        {voiceWarning && <p className="alert warn">{voiceWarning}</p>}
        {micWarning && <p className="alert warn">{micWarning}</p>}

        {interimText && (
          <p className="interim-box">
            <strong>Listening:</strong> {interimText}
          </p>
        )}

        {handoffCard && (
          <div className="handoff-card">
            <div className="handoff-header">
              <strong>Simulated Human Handoff</strong>
              <span className={handoffCard.verified ? 'badge ok' : 'badge warn'}>
                {handoffCard.verified ? 'Verified Caller' : 'Unverified Caller'}
              </span>
            </div>
            <p className="small">
              <strong>Customer:</strong> {handoffCard.customerName} |{' '}
              <strong>Order:</strong> {handoffCard.orderId ?? 'None'}
            </p>
            <p className="small">
              <strong>Reason:</strong> {handoffCard.reasonLabel}{' '}
              <span className="mono">({handoffCard.reasonCode})</span>
            </p>
            <p className="small">
              <strong>Summary:</strong> {handoffCard.summary}
            </p>
          </div>
        )}

        <div className="transcript-section">
          <div className="conversation-header-row">
            <div>
              <span className="eyebrow">Voice and text session</span>
              <h3>Conversation ({messages.length})</h3>
            </div>
            <span className="badge ok">
              {isActive
                ? 'Voice + text active'
                : textSessionActive
                  ? 'Text chat active'
                  : 'Text chat ready'}
            </span>
          </div>

          <div className="conversation-box">
            {messages.length === 0 ? (
              <div className="conversation-empty">
                <span className="conversation-empty-icon" aria-hidden="true">
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
                    <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
                    <line x1="12" x2="12" y1="19" y2="22" />
                  </svg>
                </span>
                <p className="conversation-empty-title">No messages yet.</p>
                <p className="muted small">
                  Click Start Call to speak with Aria, or type a message below.
                </p>
              </div>
            ) : (
              <ul className="log-list">
                {messages.map((msg) => (
                  <li
                    key={msg.id}
                    className={
                      msg.kind === 'error'
                        ? 'msg-error'
                        : msg.speaker === 'customer'
                          ? 'msg-customer'
                          : undefined
                    }
                  >
                    <span className="mono">[{msg.timestamp}]</span>{' '}
                    <strong>
                      {msg.speaker === 'aria'
                        ? msg.kind === 'error'
                          ? 'Aria (Error)'
                          : 'Aria'
                        : 'Customer'}
                      :
                    </strong>{' '}
                    {msg.text}
                    {msg.model && (
                      <span className="muted small">
                        {' '}
                        — {msg.model}
                        {msg.totalLatencyMs !== undefined
                          ? ` (~${msg.totalLatencyMs} ms approx. total`
                          : ''}
                        {msg.serverLatencyMs !== undefined
                          ? `, ${msg.serverLatencyMs} ms server)`
                          : msg.totalLatencyMs !== undefined
                            ? ')'
                            : ''}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            )}

            <div className="chat-composer">
              <textarea
                aria-label="Write a message to Aria"
                rows={2}
                placeholder="Write a message to Aria..."
                value={draftText}
                onChange={(ev) => setDraftText(ev.target.value)}
                onKeyDown={(ev) => {
                  if (
                    ev.key === 'Enter' &&
                    !ev.shiftKey &&
                    !ev.nativeEvent.isComposing
                  ) {
                    ev.preventDefault();
                    handleSendTypedMessage();
                  }
                }}
              />
              <div className="chat-composer-footer">
                <span className="muted small">
                  For order help, Aria may ask for your order ID and phone digits.
                </span>
                <button
                  type="button"
                  className="btn primary btn-sm"
                  disabled={!draftText.trim() || turnStatus === 'Thinking'}
                  onClick={handleSendTypedMessage}
                >
                  {turnStatus === 'Thinking' ? 'Sending...' : 'Send message'}
                </button>
              </div>
            </div>

            <div className="latency-footer">
              {lastLatency ? (
                <>
                  <strong>Last reply (approx.):</strong> ~{lastLatency.totalLatencyMs} ms (includes{' '}
                  {UTTERANCE_SETTLE_MS} ms pause wait) | <strong>Server:</strong>{' '}
                  {lastLatency.serverLatencyMs} ms ({lastLatency.modelCalls ?? 1} call
                  {(lastLatency.modelCalls ?? 1) > 1 ? 's' : ''}) |{' '}
                  <code>{lastLatency.model}</code>
                </>
              ) : (
                <span>Live Response Latency: -- ms</span>
              )}
            </div>
          </div>
        </div>
      </section>

      {middlePanel}

      <section className="diag-card orders-column" aria-label="Demo Orders">
        <div className="panel-header-row">
          <div>
            <h2>Demo Orders ({orderState.orders.length})</h2>
            <p className="muted small">Cancellations update immediately across calls.</p>
          </div>
          <button type="button" className="btn btn-sm" onClick={handleResetDemoData}>
            Reset demo data
          </button>
        </div>

        {orderState.storageWarning && <p className="alert warn">{orderState.storageWarning}</p>}

        <div className="orders-grid">
          {orderState.orders.map((order) => (
            <div key={order.orderId} className="order-row-card">
              <div className="order-row-top">
                <strong>{order.orderId}</strong>
                <div className="order-badges-right">
                  <span className={getOrderStatusBadgeClass(order.status)}>{order.status}</span>
                  {order.status === 'Processing' && (
                    <span className="cancellable-hint">Cancellable</span>
                  )}
                </div>
              </div>
              <div className="small">
                {order.customerName} (digits: <code>{order.phoneLast4}</code>) • {order.item} (
                {order.valueFormatted}, {order.paymentMethod})
              </div>
              <div className="muted small">{order.deliveryEstimate}</div>
            </div>
          ))}
        </div>

        {lastCallRecord && !isSessionOpen && (
          <div className="orders-latest-record">
            <h3>Latest Call Record</h3>
            <CallRecordDetailCard record={lastCallRecord} />
          </div>
        )}
      </section>
    </>
  );
}
