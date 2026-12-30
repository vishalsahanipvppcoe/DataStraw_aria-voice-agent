import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CallStartCoordinator,
  fetchStatusHealth,
  type CallSessionSnapshot,
  type ParsedStatusResult,
} from '../call/callState.ts';
import { detectSpeechCapabilities } from '../speech/speechUtils.ts';

export function CallPanel() {
  const [coordinator] = useState(() => new CallStartCoordinator());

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

  const runServerCheck = useCallback(async () => {
    setServerProbe((prev) => ({ checking: true, result: prev.result }));
    const result = await fetchStatusHealth();
    setServerProbe({ checking: false, result });
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void fetchStatusHealth(controller.signal).then((result) => {
      if (!controller.signal.aborted) {
        setServerProbe({ checking: false, result });
      }
    });

    return () => {
      controller.abort();
      coordinator.endCall();
      if ('speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
    };
  }, [coordinator]);

  const handleStartCall = useCallback(() => {
    void coordinator.startCall({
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
    });
  }, [coordinator, hasSpeechSupport]);

  const handleEndCall = useCallback(() => {
    if ('speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
    coordinator.endCall((next) => {
      setSnapshot(next);
    });
  }, [coordinator]);

  const isChecking = snapshot.phase === 'checking';
  const isActive = snapshot.phase === 'active';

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
        return 'Call Active (Voice pipeline ready — two-way chat connects in Task 2.2)';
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
              Start a call to test server readiness and microphone access before talking with Aria.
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
              disabled={serverProbe.checking || isChecking}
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
          <span className="call-status-pill">
            <strong>Status:</strong> {callStatusLabel}
          </span>
        </div>

        {!hasSpeechSupport && (
          <p className="alert fail">
            Chrome SpeechRecognition, SpeechSynthesis, and Microphone access are required. Please
            open this app in Google Chrome.
          </p>
        )}

        {serverProbe.result && !serverProbe.result.ok && snapshot.phase !== 'error' && (
          <p className="alert fail">{serverProbe.result.error}</p>
        )}

        {snapshot.errorMessage && <p className="alert fail">{snapshot.errorMessage}</p>}

        {isActive && (
          <p className="alert ok">
            Microphone permission granted and server verified. Click End Call anytime to disconnect.
          </p>
        )}
      </div>
    </section>
  );
}
