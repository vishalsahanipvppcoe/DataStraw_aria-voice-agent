export type VoiceTone = 'Friendly' | 'Formal' | 'Empathetic';
export type VoiceLanguage = 'Auto-detect' | 'English' | 'Hindi' | 'Hinglish';
export type ReplyLength = 'Short' | 'Detailed';

export interface VoiceSettings {
  speed: number;
  tone: VoiceTone;
  preferredVoiceName: string;
  language: VoiceLanguage;
  replyLength: ReplyLength;
  customInstructions: string;
}

export interface StorageLike {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
}

export const VOICE_SETTINGS_STORAGE_KEY = 'aura_skincare_voice_settings_v1';
export const MIN_SPEECH_SPEED = 0.7;
export const MAX_SPEECH_SPEED = 1.3;
export const DEFAULT_SPEECH_SPEED = 1.1;
export const MAX_CUSTOM_INSTRUCTIONS_CHARS = 300;

export const ALLOWED_VOICE_TONES: readonly VoiceTone[] = ['Friendly', 'Formal', 'Empathetic'];
export const ALLOWED_VOICE_LANGUAGES: readonly VoiceLanguage[] = [
  'Auto-detect',
  'English',
  'Hindi',
  'Hinglish',
];
export const ALLOWED_REPLY_LENGTHS: readonly ReplyLength[] = ['Short', 'Detailed'];

export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  speed: DEFAULT_SPEECH_SPEED,
  tone: 'Friendly',
  preferredVoiceName: '',
  language: 'Auto-detect',
  replyLength: 'Short',
  customInstructions: '',
};

export interface LoadVoiceSettingsResult {
  settings: VoiceSettings;
  storageWarning: string | null;
}

export interface SaveVoiceSettingsResult {
  ok: boolean;
  settings: VoiceSettings;
  storageWarning: string | null;
}

export function clampSpeechSpeed(rawSpeed: unknown): number {
  if (typeof rawSpeed !== 'number' || !Number.isFinite(rawSpeed)) {
    return DEFAULT_SPEECH_SPEED;
  }
  const clamped = Math.min(MAX_SPEECH_SPEED, Math.max(MIN_SPEECH_SPEED, rawSpeed));
  return Math.round(clamped * 10) / 10;
}

export function normalizeVoiceSettings(raw: Partial<VoiceSettings> | null | undefined): VoiceSettings {
  const input = raw ?? {};
  const tone = ALLOWED_VOICE_TONES.includes(input.tone as VoiceTone)
    ? (input.tone as VoiceTone)
    : DEFAULT_VOICE_SETTINGS.tone;
  const language = ALLOWED_VOICE_LANGUAGES.includes(input.language as VoiceLanguage)
    ? (input.language as VoiceLanguage)
    : DEFAULT_VOICE_SETTINGS.language;
  const replyLength = ALLOWED_REPLY_LENGTHS.includes(input.replyLength as ReplyLength)
    ? (input.replyLength as ReplyLength)
    : DEFAULT_VOICE_SETTINGS.replyLength;
  const preferredVoiceName =
    typeof input.preferredVoiceName === 'string' ? input.preferredVoiceName.trim().slice(0, 120) : '';
  const customInstructions =
    typeof input.customInstructions === 'string'
      ? input.customInstructions.slice(0, MAX_CUSTOM_INSTRUCTIONS_CHARS)
      : '';

  return {
    speed: clampSpeechSpeed(input.speed),
    tone,
    preferredVoiceName,
    language,
    replyLength,
    customInstructions,
  };
}

function getBrowserStorage(provided?: StorageLike | null): StorageLike | null {
  if (provided !== undefined) {
    return provided;
  }
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis) {
      return globalThis.localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

export function loadVoiceSettings(storage?: StorageLike | null): LoadVoiceSettingsResult {
  const defaults = { ...DEFAULT_VOICE_SETTINGS };
  const store = getBrowserStorage(storage);

  if (!store) {
    return {
      settings: defaults,
      storageWarning: 'Browser localStorage is unavailable; using default voice settings.',
    };
  }

  let raw: string | null = null;
  try {
    raw = store.getItem(VOICE_SETTINGS_STORAGE_KEY);
  } catch {
    return {
      settings: defaults,
      storageWarning: 'Could not read saved voice settings; using defaults.',
    };
  }

  if (raw === null || raw.trim() === '') {
    return { settings: defaults, storageWarning: null };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      settings: defaults,
      storageWarning: 'Saved voice settings were invalid; restored defaults safely.',
    };
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return {
      settings: defaults,
      storageWarning: 'Saved voice settings had invalid format; restored defaults safely.',
    };
  }

  return {
    settings: normalizeVoiceSettings(parsed as Partial<VoiceSettings>),
    storageWarning: null,
  };
}

export function saveVoiceSettings(
  settings: VoiceSettings,
  storage?: StorageLike | null,
): SaveVoiceSettingsResult {
  const normalized = normalizeVoiceSettings(settings);
  const store = getBrowserStorage(storage);

  if (!store) {
    return {
      ok: false,
      settings: normalized,
      storageWarning: 'Browser localStorage is unavailable; settings apply in memory only.',
    };
  }

  try {
    store.setItem(VOICE_SETTINGS_STORAGE_KEY, JSON.stringify(normalized));
    return { ok: true, settings: normalized, storageWarning: null };
  } catch {
    return {
      ok: false,
      settings: normalized,
      storageWarning: 'Browser storage is full (quota exceeded); settings apply in memory only.',
    };
  }
}

export function resetVoiceSettings(storage?: StorageLike | null): SaveVoiceSettingsResult {
  const defaults = { ...DEFAULT_VOICE_SETTINGS };
  const store = getBrowserStorage(storage);

  if (!store) {
    return {
      ok: false,
      settings: defaults,
      storageWarning: 'Browser localStorage is unavailable; reset applied in memory.',
    };
  }

  try {
    store.removeItem(VOICE_SETTINGS_STORAGE_KEY);
    return { ok: true, settings: defaults, storageWarning: null };
  } catch {
    return {
      ok: false,
      settings: defaults,
      storageWarning: 'Could not clear saved voice settings; reset applied in memory.',
    };
  }
}
