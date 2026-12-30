import { useCallback, useEffect, useRef, useState } from 'react';
import './App.css';
import { CallPanel } from './components/CallPanel.tsx';
import { ControlPanel } from './components/ControlPanel.tsx';
import { SpeechDiagnostics } from './components/SpeechDiagnostics.tsx';
import {
  loadVoiceSettings,
  resetVoiceSettings,
  saveVoiceSettings,
  type VoiceSettings,
} from './settings/voiceSettings.ts';
import type { VoiceOptionLike } from './speech/voiceSelector.ts';

type AppTab = 'call' | 'diagnostics';

export function App() {
  const [activeTab, setActiveTab] = useState<AppTab>('call');
  const [settingsState, setSettingsState] = useState(() => loadVoiceSettings());
  const [callActive, setCallActive] = useState(false);
  const [turnBusy, setTurnBusy] = useState(false);
  const [previewNotice, setPreviewNotice] = useState<string | null>(null);
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
  const previewRunnerRef = useRef<((voice: VoiceOptionLike) => void) | null>(null);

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

  return (
    <div className="app-container">
      <nav className="top-nav" aria-label="Workspace Views">
        <div className="brand-title">
          <strong>Aura Skincare</strong> — Aria Voice Agent
        </div>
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
            className={activeTab === 'diagnostics' ? 'btn active' : 'btn'}
            onClick={() => setActiveTab('diagnostics')}
          >
            Speech Diagnostics
          </button>
        </div>
      </nav>

      {activeTab === 'call' ? (
        <div className="workspace-stack">
          <CallPanel
            voiceSettings={settingsState.settings}
            voices={voices}
            onCallActiveChange={setCallActive}
            onTurnBusyChange={setTurnBusy}
            registerPreviewRunner={registerPreviewRunner}
          />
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
        </div>
      ) : (
        <SpeechDiagnostics />
      )}
    </div>
  );
}

export default App;
