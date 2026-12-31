import {
  ALLOWED_REPLY_LENGTHS,
  ALLOWED_VOICE_LANGUAGES,
  ALLOWED_VOICE_TONES,
  MAX_CUSTOM_INSTRUCTIONS_CHARS,
  MAX_SPEECH_SPEED,
  MIN_SPEECH_SPEED,
  type VoiceSettings,
} from '../settings/voiceSettings.ts';
import {
  checkVoiceLanguageMismatch,
  getApprovedFemaleVoices,
  getHindiVoiceNotice,
  type VoiceOptionLike,
} from '../speech/voiceSelector.ts';

export interface ControlPanelProps {
  settings: VoiceSettings;
  storageWarning: string | null;
  callActive: boolean;
  voices: readonly VoiceOptionLike[];
  previewDisabled?: boolean;
  previewNotice?: string | null;
  onChange: (next: VoiceSettings) => void;
  onPreviewVoice: (voice: VoiceOptionLike) => void;
  onReset: () => void;
}

function formatVoiceShortName(name: string): string {
  return name
    .replace(/^Microsoft\s+/i, 'Microsoft ')
    .replace(/\s*-\s*English\s*\([^)]+\)/i, '')
    .replace(/\s*\([^)]+\)/g, '')
    .trim();
}

export function ControlPanel({
  settings,
  storageWarning,
  callActive,
  voices,
  previewDisabled = false,
  previewNotice = null,
  onChange,
  onPreviewVoice,
  onReset,
}: ControlPanelProps) {
  const approvedVoices = getApprovedFemaleVoices(voices);
  const hindiVoiceNotice = getHindiVoiceNotice(voices);
  const manualVoiceObj = settings.preferredVoiceName
    ? approvedVoices.find((v) => v.name.toLowerCase() === settings.preferredVoiceName.toLowerCase())
    : null;
  const voiceMismatchNotice = checkVoiceLanguageMismatch(manualVoiceObj, settings.language);

  return (
    <section className="diag-card control-column" aria-label="Voice Control Panel">
      <div className="panel-header-row">
        <div>
          <h2>Voice Control Panel</h2>
          <p className="muted small">
            {callActive
              ? 'Speed, tone & length update from next reply.'
              : 'Persists automatically across reloads.'}
          </p>
        </div>
        <button type="button" className="btn btn-sm" onClick={onReset}>
          Reset to defaults
        </button>
      </div>

      {storageWarning && <p className="alert warn">{storageWarning}</p>}

      <div className="control-stack">
        <div className="control-section">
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
          <div className="slider-scale" role="group" aria-label="Speed presets">
            {[
              { value: 0.7, label: '0.7x' },
              { value: 1.1, label: '1.1x' },
              { value: 1.3, label: '1.3x' },
            ].map((preset) => (
              <button
                key={preset.value}
                type="button"
                className={
                  settings.speed === preset.value ? 'scale-preset active' : 'scale-preset'
                }
                onClick={() => onChange({ ...settings, speed: preset.value })}
              >
                {preset.label}
              </button>
            ))}
          </div>
        </div>

        <div className="control-section">
          <div className="control-label-row">
            <span>
              <strong>Tone</strong>
            </span>
            <span className="badge ok">Live mid-call</span>
          </div>
          <div className="segmented-track" role="group" aria-label="Aria tone">
            {ALLOWED_VOICE_TONES.map((tone) => (
              <button
                key={tone}
                type="button"
                className={settings.tone === tone ? 'seg-btn active' : 'seg-btn'}
                onClick={() => onChange({ ...settings, tone })}
              >
                {tone}
              </button>
            ))}
          </div>
        </div>

        <div className="control-section">
          <div className="control-label-row">
            <span>
              <strong>Reply length</strong>
            </span>
            <span className="badge ok">Live mid-call</span>
          </div>
          <div className="length-cards" role="group" aria-label="Reply length">
            {ALLOWED_REPLY_LENGTHS.map((len) => (
              <button
                key={len}
                type="button"
                className={settings.replyLength === len ? 'length-card active' : 'length-card'}
                onClick={() => onChange({ ...settings, replyLength: len })}
              >
                <strong>{len}</strong>
                <span>{len === 'Short' ? '1–2 sentences' : '3–5 sentences'}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="control-section">
          <div className="control-label-row">
            <span>
              <strong>Language</strong>
            </span>
            <span className="badge warn">Applies from next call</span>
          </div>
          <div className="segmented-track" role="group" aria-label="Language">
            {ALLOWED_VOICE_LANGUAGES.map((lang) => (
              <button
                key={lang}
                type="button"
                className={settings.language === lang ? 'seg-btn active' : 'seg-btn'}
                onClick={() => onChange({ ...settings, language: lang })}
              >
                {lang}
              </button>
            ))}
          </div>
          <p className="muted small control-hint">
            Starts in <code>hi-IN</code> for Hindi/Hinglish; <code>en-IN</code> for
            English/Auto-detect.
          </p>
        </div>

        <div className="control-section">
          <div className="control-label-row">
            <span>
              <strong>Voice ({approvedVoices.length} female)</strong>
            </span>
            <span className="badge ok">Live next reply</span>
          </div>
          {approvedVoices.length === 0 ? (
            <p className="alert warn">No approved female voices detected in this browser yet.</p>
          ) : (
            <>
              <button
                type="button"
                className={!settings.preferredVoiceName ? 'voice-auto-bar active' : 'voice-auto-bar'}
                onClick={() => onChange({ ...settings, preferredVoiceName: '' })}
              >
                <span>Auto (Google हिन्दी / EN)</span>
                {!settings.preferredVoiceName && <span aria-hidden="true">✓</span>}
              </button>
              <div className="voice-chips-grid">
                {approvedVoices.map((voice) => {
                  const isSelected = voice.name === settings.preferredVoiceName;
                  return (
                    <div
                      key={`${voice.name}-${voice.lang}`}
                      className={isSelected ? 'voice-chip-row active' : 'voice-chip-row'}
                    >
                      <button
                        type="button"
                        className="voice-chip-select"
                        title={`${voice.name} (${voice.lang})`}
                        onClick={() => onChange({ ...settings, preferredVoiceName: voice.name })}
                      >
                        {formatVoiceShortName(voice.name)}
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={previewDisabled}
                        onClick={() => onPreviewVoice(voice)}
                      >
                        Preview
                      </button>
                    </div>
                  );
                })}
              </div>
            </>
          )}
          {voiceMismatchNotice && <p className="alert warn">{voiceMismatchNotice}</p>}
          {hindiVoiceNotice && <p className="muted small control-hint">{hindiVoiceNotice}</p>}
          {previewNotice && <p className="alert warn">{previewNotice}</p>}
        </div>

        <div className="control-section">
          <div className="control-label-row">
            <label htmlFor="custom-instructions-input">
              <strong>Custom instructions</strong>
            </label>
            <span className="muted small">
              {settings.customInstructions.length}/{MAX_CUSTOM_INSTRUCTIONS_CHARS}
            </span>
          </div>
          <textarea
            id="custom-instructions-input"
            rows={2}
            maxLength={MAX_CUSTOM_INSTRUCTIONS_CHARS}
            placeholder="e.g. Offer 10% off orders above ₹999."
            value={settings.customInstructions}
            onChange={(ev) => onChange({ ...settings, customInstructions: ev.target.value })}
          />
          <p className="muted small control-hint">
            Policy always wins (cannot override order or return rules).
          </p>
        </div>
      </div>
    </section>
  );
}
