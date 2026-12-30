import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CallStartCoordinator,
  fetchStatusHealth,
  type CallSessionSnapshot,
  type ParsedStatusResult,
} from '../call/callState.ts';
import {
  RecognitionSupervisor,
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
import type { VoiceSettings } from '../settings/voiceSettings.ts';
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
}

function getOrderStatusBadgeClass(status: AuraOrder['status']): string {
  switch (status) {
    case 'Processing':
      return 'badge warn';
    case 'Cancelled':
      return 'badge fail';
    case 'Delivered':
      return 'badge ok';
    default:
      return 'badge';
  }
}

export function CallPanel({
  voiceSettings,
  voices,
  onCallActiveChange,
  onTurnBusyChange,
  registerPreviewRunner,
  onCallRecordsChange,
}: CallPanelProps) {
  const [coordinator] = useState(() => new CallStartCoordinator());
  const voiceSettingsRef = useRef<VoiceSettings>(voiceSettings);
  useEffect(() => {
    voiceSettingsRef.current = voiceSettings;
  }, [voiceSettings]);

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

  const controllerRef = useRef<VoiceConversationController | null>(null);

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
        rec.maxAlternatives = 1;

        rec.onstart = () => handlers.onStart();
        rec.onspeechend = () => handlers.onSpeechEnd();
        rec.onsoundend = () => handlers.onSpeechEnd();
        rec.onresult = (event) => {
          const interimChunks: string[] = [];
          const newFinalChunks: string[] = [];
          for (let i = 0; i < event.results.length; i++) {
            const result = event.results[i];
            const alt = result?.[0];
            if (!result || !alt) {
              continue;
            }
            if (result.isFinal) {
              if (i >= event.resultIndex) {
                newFinalChunks.push(alt.transcript);
              }
            } else {
              interimChunks.push(alt.transcript);
            }
          }
          if (newFinalChunks.length > 0) {
            handlers.onFinalTranscript(newFinalChunks.join(' '));
          }
          handlers.onInterimTranscript(interimChunks.join(' ').trim());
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
        const activeRate = voiceSettingsRef.current.speed;
        let cancelledPriorQueue = false;
        const driver: TtsDriver = {
          speakChunk: (chunkText, handlers) => {
            if (!cancelledPriorQueue) {
              window.speechSynthesis.cancel();
              cancelledPriorQueue = true;
            }
            const utterance = new SpeechSynthesisUtterance(chunkText);
            utterance.voice = chosenVoice;
            utterance.lang = chosenVoice.lang;
            utterance.rate = voiceSettingsRef.current.speed;
            utterance.onstart = () => handlers.onStart();
            utterance.onend = () => handlers.onEnd();
            utterance.onerror = (ev) => handlers.onError(ev.error);
            window.speechSynthesis.speak(utterance);
          },
          cancel: () => {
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
    });

    supervisorRef.current = supervisor;
    controllerRef.current = controller;

    return () => {
      controller.endSession();
      controllerRef.current = null;
      supervisorRef.current = null;
    };
  }, [capabilities.hasSynthesis]);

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
          const initialLang: 'en-IN' | 'hi-IN' =
            voiceSettingsRef.current.language === 'Hindi' ? 'hi-IN' : 'en-IN';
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
  }, [coordinator, hasSpeechSupport, onCallRecordsChange]);

  const handleEndCall = useCallback(() => {
    const controller = controllerRef.current;
    if (controller?.isActive()) {
      const source = controller.exportCallSnapshot();
      const existing = loadCallRecords().records;
      const record = buildStructuredCallRecord({ existingRecords: existing, source });
      const saved = saveCallRecord(record);
      setLastCallRecord(record);
      onCallRecordsChange?.(saved.records, saved.storageWarning);
    }
    controller?.endSession();
    setInterimText('');
    coordinator.endCall((next) => {
      setSnapshot(next);
    });
  }, [coordinator, onCallRecordsChange]);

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
      const previewRate = voiceSettingsRef.current.speed;
      const driver: TtsDriver = {
        speakChunk: (chunkText, handlers) => {
          window.speechSynthesis.cancel();
          const utterance = new SpeechSynthesisUtterance(chunkText);
          utterance.voice = matched;
          utterance.lang = matched.lang;
          utterance.rate = voiceSettingsRef.current.speed;
          utterance.onstart = () => handlers.onStart();
          utterance.onend = () => handlers.onEnd();
          utterance.onerror = (ev) => handlers.onError(ev.error);
          window.speechSynthesis.speak(utterance);
        },
        cancel: () => {
          window.speechSynthesis.cancel();
        },
      };
      controllerRef.current.playVoicePreview(previewText, driver, previewRate);
    });
    return () => {
      registerPreviewRunner(null);
    };
  }, [capabilities.hasSynthesis, registerPreviewRunner]);

  const isChecking = snapshot.phase === 'checking';
  const isActive = snapshot.phase === 'active';

  useEffect(() => {
    onCallActiveChange?.(isActive || isChecking);
  }, [isActive, isChecking, onCallActiveChange]);

  useEffect(() => {
    onTurnBusyChange?.(isActive && (turnStatus === 'Thinking' || turnStatus === 'Speaking'));
  }, [isActive, turnStatus, onTurnBusyChange]);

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
    <section className="call-shell">
      <div className="diag-card">
        <div className="call-header-row">
          <div>
            <h2>Aria — Aura Skincare Voice Support</h2>
            <p className="muted">
              Click Start Call and speak naturally. Language mic mode ({voiceSettings.language} →{' '}
              {voiceSettings.language === 'Hindi' ? 'hi-IN' : 'en-IN'}) starts per call (use the
              Mic toggle to flip EN/HI mid-call); barge-in lets you interrupt Aria while filtering
              brief noise and speaker echo.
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
              className="btn"
              disabled={serverProbe.checking || isChecking || isActive}
              onClick={() => {
                void runServerCheck();
              }}
            >
              Recheck Server
            </button>
          </div>
        </div>

        <div className="call-controls-row">
          <button
            type="button"
            className="btn primary"
            disabled={isChecking || isActive}
            onClick={handleStartCall}
          >
            {isChecking ? 'Starting Call...' : 'Start Call'}
          </button>
          <button
            type="button"
            className="btn danger"
            disabled={!isChecking && !isActive}
            onClick={handleEndCall}
          >
            End Call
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
          <span className="call-status-pill">
            <strong>Status:</strong> {callStatusLabel}
          </span>
          <span className="muted small">
            Female voices available: {approvedFemaleVoices.length}
          </span>
        </div>

        {lastLatency && (
          <p className="metrics-line">
            <strong>Last reply (approx.):</strong> ~{lastLatency.totalLatencyMs} ms (last transcript
            event → first audio, includes {UTTERANCE_SETTLE_MS} ms pause wait)
            {' | '}
            <strong>Server:</strong> {lastLatency.serverLatencyMs} ms (
            {lastLatency.modelCalls ?? 1} model call{(lastLatency.modelCalls ?? 1) > 1 ? 's' : ''})
            {' | '}
            <strong>Model:</strong> <code>{lastLatency.model}</code>
          </p>
        )}

        {(sessionMeta.verifiedOrderId || sessionMeta.toolsUsed.length > 0) && (
          <p className="metrics-line">
            <strong>Verified order:</strong>{' '}
            {sessionMeta.verifiedOrderId ?? 'None'}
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
          <h3>Conversation ({messages.length})</h3>
          {messages.length === 0 ? (
            <p className="muted small">No messages yet. Click Start Call to begin.</p>
          ) : (
            <ul className="log-list">
              {messages.map((msg) => (
                <li key={msg.id} className={msg.kind === 'error' ? 'msg-error' : undefined}>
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
        </div>

        <div className="orders-section">
          <div className="orders-header-row">
            <div>
              <h3>Demo Orders ({orderState.orders.length})</h3>
              <p className="muted small">
                Cancellations update immediately and persist in this browser across calls.
              </p>
            </div>
            <button type="button" className="btn" onClick={handleResetDemoData}>
              Reset demo data
            </button>
          </div>

          {orderState.storageWarning && (
            <p className="alert warn">{orderState.storageWarning}</p>
          )}

          <div className="orders-grid">
            {orderState.orders.map((order) => (
              <div key={order.orderId} className="order-row-card">
                <div className="order-row-top">
                  <strong>{order.orderId}</strong>
                  <span className={getOrderStatusBadgeClass(order.status)}>{order.status}</span>
                </div>
                <div className="small">
                  {order.customerName} (digits: <code>{order.phoneLast4}</code>) — {order.item} (
                  {order.valueFormatted}, {order.paymentMethod})
                </div>
                <div className="muted small">{order.deliveryEstimate}</div>
              </div>
            ))}
          </div>
        </div>

        {lastCallRecord && !isActive && (
          <div className="orders-section">
            <h3>Latest Call Record</h3>
            <CallRecordDetailCard record={lastCallRecord} />
          </div>
        )}
      </div>
    </section>
  );
}
