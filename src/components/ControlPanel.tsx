import {
  ALLOWED_VOICE_TONES,
  MAX_SPEECH_SPEED,
  MIN_SPEECH_SPEED,
  type VoiceSettings,
} from '../settings/voiceSettings.ts';

export interface ControlPanelProps {
  settings: VoiceSettings;
  storageWarning: string | null;
  callActive: boolean;
  onChange: (next: VoiceSettings) => void;
  onReset: () => void;
}

export function ControlPanel({
  settings,
  storageWarning,
  callActive,
  onChange,
  onReset,
}: ControlPanelProps) {
  return (
    <section className="diag-card control-panel-card" aria-label="Voice Control Panel">
      <div className="orders-header-row">
        <div>
          <h2>Voice Control Panel</h2>
          <p className="muted small">
            Adjust how Aria speaks. Speed and tone update live from her very next reply.
          </p>
        </div>
        <button type="button" className="btn" onClick={onReset}>
          Reset to defaults
        </button>
      </div>

      {storageWarning && <p className="alert warn">{storageWarning}</p>}

      <div className="control-grid">
        <div className="control-block">
          <div className="control-label-row">
            <label htmlFor="speed-slider">
              <strong>Speed:</strong> {settings.speed.toFixed(1)}x
            </label>
            <span className="badge ok">Live mid-call</span>
          </div>
          <input
            id="speed-slider"
            type="range"
            min={MIN_SPEECH_SPEED}
            max={MAX_SPEECH_SPEED}
            step={0.1}
            value={settings.speed}
            onChange={(ev) => {
              onChange({ ...settings, speed: Number(ev.target.value) });
            }}
          />
          <div className="slider-scale muted small">
            <span>0.7x (Slow)</span>
            <span>1.1x (Default)</span>
            <span>1.3x (Fast)</span>
          </div>
        </div>

        <div className="control-block">
          <div className="control-label-row">
            <span>
              <strong>Tone:</strong> {settings.tone}
            </span>
            <span className="badge ok">Live mid-call</span>
          </div>
          <div className="tone-row" role="group" aria-label="Aria tone">
            {ALLOWED_VOICE_TONES.map((tone) => (
              <button
                key={tone}
                type="button"
                className={settings.tone === tone ? 'btn active' : 'btn'}
                onClick={() => onChange({ ...settings, tone })}
              >
                {tone}
              </button>
            ))}
          </div>
          <p className="muted small">
            {callActive
              ? 'Next reply from Aria will immediately use this speed and tone.'
              : 'Changes persist automatically across page reloads.'}
          </p>
        </div>
      </div>
    </section>
  );
}
