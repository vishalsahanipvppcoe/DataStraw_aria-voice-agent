import { useState } from 'react';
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

type AppTab = 'call' | 'diagnostics';

export function App() {
  const [activeTab, setActiveTab] = useState<AppTab>('call');
  const [settingsState, setSettingsState] = useState(() => loadVoiceSettings());
  const [callActive, setCallActive] = useState(false);

  const handleSettingsChange = (next: VoiceSettings) => {
    const saved = saveVoiceSettings(next);
    setSettingsState({ settings: saved.settings, storageWarning: saved.storageWarning });
  };

  const handleResetSettings = () => {
    const reset = resetVoiceSettings();
    setSettingsState({ settings: reset.settings, storageWarning: reset.storageWarning });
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
          <CallPanel voiceSettings={settingsState.settings} onCallActiveChange={setCallActive} />
          <ControlPanel
            settings={settingsState.settings}
            storageWarning={settingsState.storageWarning}
            callActive={callActive}
            onChange={handleSettingsChange}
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
