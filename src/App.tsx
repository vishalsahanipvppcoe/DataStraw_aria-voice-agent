import { useState } from 'react';
import './App.css';
import { CallPanel } from './components/CallPanel.tsx';
import { SpeechDiagnostics } from './components/SpeechDiagnostics.tsx';

type AppTab = 'call' | 'diagnostics';

export function App() {
  const [activeTab, setActiveTab] = useState<AppTab>('call');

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

      {activeTab === 'call' ? <CallPanel /> : <SpeechDiagnostics />}
    </div>
  );
}

export default App;
