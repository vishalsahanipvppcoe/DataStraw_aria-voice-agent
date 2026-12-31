import { useCallback, useEffect, useRef, useState } from 'react';
import './App.css';
import { fetchStatusHealth, type ParsedStatusResult } from './call/callState.ts';
import { CallPanel } from './components/CallPanel.tsx';
import { CallHistoryPanel } from './components/CallHistoryPanel.tsx';
import { ControlPanel } from './components/ControlPanel.tsx';
import { ManagerDashboard } from './components/ManagerDashboard.tsx';
import { SpeechDiagnostics } from './components/SpeechDiagnostics.tsx';
import {
  loadCallRecords,
  type StructuredCallRecord,
} from './records/callStorage.ts';
import {
  loadVoiceSettings,
  resetVoiceSettings,
  saveVoiceSettings,
  type VoiceSettings,
} from './settings/voiceSettings.ts';
import type { VoiceOptionLike } from './speech/voiceSelector.ts';

type AppTab = 'call' | 'history' | 'dashboard' | 'diagnostics';

export function App() {
  const [activeTab, setActiveTab] = useState<AppTab>('call');
  const [selectedHistoryCallId, setSelectedHistoryCallId] = useState<string | null>(null);
  const [settingsState, setSettingsState] = useState(() => loadVoiceSettings());
  const [callHistoryState, setCallHistoryState] = useState<{
    records: StructuredCallRecord[];
    storageWarning: string | null;
  }>(() => loadCallRecords());
  const [callActive, setCallActive] = useState(false);
  const [turnBusy, setTurnBusy] = useState(false);
  const [previewNotice, setPreviewNotice] = useState<string | null>(null);
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
  const [serverProbe, setServerProbe] = useState<{
    checking: boolean;
    result: ParsedStatusResult | null;
  }>({ checking: true, result: null });
  const previewRunnerRef = useRef<((voice: VoiceOptionLike) => void) | null>(null);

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
    };
  }, []);

  useEffect(() => {
    if (!('speechSynthesis' in window)) {
      return;
    }
    const updateVoices = () => {
      setVoices(window.speechSynthesis.getVoices());
    };
    updateVoices();
    window.speechSynthesis.addEventListener('voiceschanged', updateVoices);
    return () => {
      window.speechSynthesis.removeEventListener('voiceschanged', updateVoices);
    };
  }, []);

  const registerPreviewRunner = useCallback((fn: ((voice: VoiceOptionLike) => void) | null) => {
    previewRunnerRef.current = fn;
  }, []);

  const handleSettingsChange = (next: VoiceSettings) => {
    const saved = saveVoiceSettings(next);
    setSettingsState({ settings: saved.settings, storageWarning: saved.storageWarning });
  };

  const handleResetSettings = () => {
    const reset = resetVoiceSettings();
    setSettingsState({ settings: reset.settings, storageWarning: reset.storageWarning });
  };

  const handlePreviewVoice = (voice: VoiceOptionLike) => {
    if (turnBusy) {
      setPreviewNotice('Wait until Aria finishes her current reply before previewing a voice.');
      return;
    }
    setPreviewNotice(null);
    previewRunnerRef.current?.(voice);
  };

  const handleCallRecordsChange = useCallback(
    (records: StructuredCallRecord[], storageWarning: string | null) => {
      setCallHistoryState({ records, storageWarning });
    },
    [],
  );

  const handleOpenCallFromDashboard = useCallback((callId: string) => {
    setSelectedHistoryCallId(callId);
    setActiveTab('history');
  }, []);

  const handleServerProbeUpdate = useCallback((result: ParsedStatusResult) => {
    setServerProbe({ checking: false, result });
  }, []);

  return (
    <div className="app-container">
      <nav className="top-nav" aria-label="Workspace Views">
        <div className="brand-title">
          <span className="brand-mark" aria-hidden="true">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="M11 20A7 7 0 0 1 9.8 6.1C15.5 5 17 4.48 19 2c1 2 2 4.18 2 8 0 5.5-4.78 10-10 10Z" />
              <path d="M2 21c0-3 1.85-5.36 5.08-6C9.5 14.52 12 13 13 12" />
            </svg>
          </span>
          <strong>Aura Skincare</strong>
          <span className="brand-divider">|</span>
          <span className="brand-subtitle">Aria Voice Agent</span>
        </div>

        <div className="nav-right-group">
          <div className="nav-tabs">
            <button
              type="button"
              className={activeTab === 'call' ? 'btn active' : 'btn'}
              onClick={() => setActiveTab('call')}
            >
              Aria Call
            </button>
            <button
              type="button"
              className={activeTab === 'history' ? 'btn active' : 'btn'}
              onClick={() => setActiveTab('history')}
            >
              Call History ({callHistoryState.records.length})
            </button>
            <button
              type="button"
              className={activeTab === 'dashboard' ? 'btn active' : 'btn'}
              onClick={() => setActiveTab('dashboard')}
            >
              Manager Dashboard
            </button>
            <button
              type="button"
              className={activeTab === 'diagnostics' ? 'btn active' : 'btn'}
              onClick={() => setActiveTab('diagnostics')}
            >
              Speech Diagnostics
            </button>
          </div>

          <div className="nav-server-group">
            <span
              className={
                serverProbe.checking
                  ? 'server-dot-pill warn'
                  : serverProbe.result?.ok
                    ? 'server-dot-pill ok'
                    : 'server-dot-pill fail'
              }
              title={
                serverProbe.result && !serverProbe.result.ok
                  ? (serverProbe.result.error ?? 'Server unavailable')
                  : 'API and Gemini connectivity'
              }
            >
              <span className="status-dot" aria-hidden="true" />
              {serverProbe.checking
                ? 'Checking server'
                : serverProbe.result?.ok
                  ? 'Server Ready'
                  : 'Server Offline'}
            </span>
            <button
              type="button"
              className="btn-icon"
              aria-label="Recheck server"
              title="Recheck server"
              disabled={serverProbe.checking || callActive}
              onClick={() => {
                void runServerCheck();
              }}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" />
                <path d="M21 3v5h-5" />
              </svg>
            </button>
          </div>
        </div>
      </nav>

      {activeTab === 'call' ? (
        <div className="workspace-grid">
          <CallPanel
            voiceSettings={settingsState.settings}
            voices={voices}
            serverProbe={serverProbe}
            onServerProbeUpdate={handleServerProbeUpdate}
            onCallActiveChange={setCallActive}
            onTurnBusyChange={setTurnBusy}
            registerPreviewRunner={registerPreviewRunner}
            onCallRecordsChange={handleCallRecordsChange}
            middlePanel={
              <ControlPanel
                settings={settingsState.settings}
                storageWarning={settingsState.storageWarning}
                callActive={callActive}
                voices={voices}
                previewDisabled={turnBusy}
                previewNotice={previewNotice}
                onChange={handleSettingsChange}
                onPreviewVoice={handlePreviewVoice}
                onReset={handleResetSettings}
              />
            }
          />
        </div>
      ) : activeTab === 'history' ? (
        <CallHistoryPanel
          records={callHistoryState.records}
          storageWarning={callHistoryState.storageWarning}
          selectedCallId={selectedHistoryCallId}
          onSelectCallId={setSelectedHistoryCallId}
        />
      ) : activeTab === 'dashboard' ? (
        <ManagerDashboard
          records={callHistoryState.records}
          storageWarning={callHistoryState.storageWarning}
          onOpenCallRecord={handleOpenCallFromDashboard}
        />
      ) : (
        <SpeechDiagnostics />
      )}
    </div>
  );
}

export default App;
