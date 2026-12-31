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
            Adjust how Aria speaks. Speed and tone update live from her very next reply.
          </p>
        </div>
        <button type="button" className="btn btn-sm" onClick={onReset}>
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
          <div className="slider-scale muted small" role="group" aria-label="Speed presets">
            {[
              { value: 0.7, label: '0.7x (Slow)' },
              { value: 1.1, label: '1.1x (Default)' },
              { value: 1.3, label: '1.3x (Fast)' },
            ].map((preset) => (
              <button
                key={preset.value}
                type="button"
                className={settings.speed === preset.value ? 'btn btn-sm active' : 'btn btn-sm'}
                onClick={() => onChange({ ...settings, speed: preset.value })}
              >
                {preset.label}
              </button>
            ))}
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

        <div className="control-sub-stack">
          <div className="control-block">
            <div className="control-label-row">
              <span>
                <strong>Reply length:</strong> {settings.replyLength}
              </span>
              <span className="badge ok">Live mid-call</span>
            </div>
            <div className="tone-row" role="group" aria-label="Reply length">
              {ALLOWED_REPLY_LENGTHS.map((len) => (
                <button
                  key={len}
                  type="button"
                  className={settings.replyLength === len ? 'btn active' : 'btn'}
                  onClick={() => onChange({ ...settings, replyLength: len })}
                >
                  {len}
                </button>
              ))}
            </div>
            <p className="muted small">
              Short keeps replies to 1–2 sentences; Detailed gives 3–5 helpful sentences.
            </p>
          </div>

          <div className="control-block">
            <div className="control-label-row">
              <span>
                <strong>Language:</strong> {settings.language}
              </span>
              <span className="badge warn">Applies from next call</span>
            </div>
            <div className="tone-row" role="group" aria-label="Language">
              {ALLOWED_VOICE_LANGUAGES.map((lang) => (
                <button
                  key={lang}
                  type="button"
                  className={settings.language === lang ? 'btn active' : 'btn'}
                  onClick={() => onChange({ ...settings, language: lang })}
                >
                  {lang}
                </button>
              ))}
            </div>
            <p className="muted small">
              Mic starts in <code>hi-IN</code> for Hindi, or <code>en-IN</code> for English/Hinglish.{' '}
              <strong>Auto-detect does not reliably recognize spoken Hindi on en-IN</strong> — use
              the mid-call <strong>Mic</strong> toggle or select Hindi mode when speaking Devanagari
              Hindi.
            </p>
          </div>
        </div>

        <div className="control-block">
          <div className="control-label-row">
            <span>
              <strong>Voices ({approvedVoices.length} female):</strong>{' '}
              {settings.preferredVoiceName ? 'Manual' : 'Auto (Google हिन्दी / EN)'}
            </span>
            <span className="badge ok">Live next reply</span>
          </div>
          {approvedVoices.length === 0 ? (
            <p className="alert warn">No approved female voices detected in this browser yet.</p>
          ) : (
            <ul className="voice-list">
              <li className="voice-item-row">
                <button
                  type="button"
                  className={!settings.preferredVoiceName ? 'btn btn-sm active' : 'btn btn-sm'}
                  onClick={() => onChange({ ...settings, preferredVoiceName: '' })}
                >
                  {!settings.preferredVoiceName ? 'Selected' : 'Use'}
                </button>
                <span className="small voice-item-name">
                  Auto by language{' '}
                  <span className="muted">(Google हिन्दी for HI/Hinglish, EN female)</span>
                </span>
              </li>
              {approvedVoices.map((voice) => {
                const isSelected = voice.name === settings.preferredVoiceName;
                return (
                  <li key={`${voice.name}-${voice.lang}`} className="voice-item-row">
                    <button
                      type="button"
                      className={isSelected ? 'btn btn-sm active' : 'btn btn-sm'}
                      onClick={() => onChange({ ...settings, preferredVoiceName: voice.name })}
                    >
                      {isSelected ? 'Selected' : 'Use'}
                    </button>
                    <span className="small voice-item-name" title={`${voice.name} (${voice.lang})`}>
                      {voice.name} <span className="muted">({voice.lang})</span>
                    </span>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={previewDisabled}
                      onClick={() => onPreviewVoice(voice)}
                    >
                      Preview
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {voiceMismatchNotice && <p className="alert warn">{voiceMismatchNotice}</p>}
          {hindiVoiceNotice && <p className="muted small">{hindiVoiceNotice}</p>}
          {previewNotice && <p className="alert warn">{previewNotice}</p>}
        </div>

        <div className="control-block control-block-full">
          <div className="control-label-row">
            <label htmlFor="custom-instructions-input">
              <strong>Custom instructions:</strong>
            </label>
            <span className="badge ok">Live next reply</span>
          </div>
          <textarea
            id="custom-instructions-input"
            rows={3}
            maxLength={MAX_CUSTOM_INSTRUCTIONS_CHARS}
            placeholder="e.g. Tell customers about this week's offer, 10% off orders above ₹999."
            value={settings.customInstructions}
            onChange={(ev) => onChange({ ...settings, customInstructions: ev.target.value })}
          />
          <p className="muted small">
            Policy always wins ({settings.customInstructions.length}/{MAX_CUSTOM_INSTRUCTIONS_CHARS}{' '}
            chars): custom instructions can never override Aura Skincare policies or tool checks.
          </p>
        </div>
      </div>
    </section>
  );
}
