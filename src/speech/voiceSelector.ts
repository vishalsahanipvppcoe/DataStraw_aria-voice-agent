export interface VoiceOptionLike {
  name: string;
  lang: string;
  localService?: boolean;
  default?: boolean;
}

/**
 * Explicit allowlist of known female voice names.
 * Browsers do not expose reliable gender metadata on SpeechSynthesisVoice,
 * so we never guess gender or fall back to unapproved/male voices.
 */
export const APPROVED_HINDI_FEMALE_VOICES = [
  'Google हिन्दी',
  'Google हिंदी',
  'Microsoft Swara',
  'Microsoft Kalpana',
  'Lekha',
] as const;

export const APPROVED_ENGLISH_FEMALE_VOICES = [
  'Microsoft Heera',
  'Microsoft Neerja',
  'Veena',
  'Google हिन्दी',
  'Google हिंदी',
  'Google UK English Female',
  'Google US English',
  'Microsoft Zira',
  'Microsoft Aria',
  'Microsoft Jenny',
  'Samantha',
  'Karen',
  'Moira',
  'Tessa',
] as const;

export interface VoiceSelectionResult<T extends VoiceOptionLike> {
  voice: T | null;
  canSpeak: boolean;
  isHindiText: boolean;
  warning: string | null;
}

export function containsDevanagari(text: string): boolean {
  return /[\u0900-\u097F]/.test(text);
}

function isExplicitMaleName(name: string): boolean {
  return /\bmale\b/i.test(name);
}

function matchesVoiceName(voiceName: string, allowedName: string): boolean {
  if (isExplicitMaleName(voiceName)) {
    return false;
  }
  return voiceName.toLowerCase().includes(allowedName.toLowerCase());
}

export function getApprovedFemaleVoices<T extends VoiceOptionLike>(voices: readonly T[]): T[] {
  const allAllowed = [...APPROVED_ENGLISH_FEMALE_VOICES, ...APPROVED_HINDI_FEMALE_VOICES];
  return voices.filter((voice) =>
    allAllowed.some((allowed) => matchesVoiceName(voice.name, allowed)),
  );
}

/**
 * Selects an approved female voice suitable for the text.
 * Never sends Devanagari Hindi text to an English-only voice like Microsoft Heera,
 * and never silently falls back to an unapproved or male voice.
 */
export function selectFemaleVoiceForText<T extends VoiceOptionLike>(
  text: string,
  voices: readonly T[],
): VoiceSelectionResult<T> {
  const isHindiText = containsDevanagari(text);

  if (isHindiText) {
    for (const allowed of APPROVED_HINDI_FEMALE_VOICES) {
      const match = voices.find(
        (v) => v.lang.toLowerCase().startsWith('hi') && matchesVoiceName(v.name, allowed),
      );
      if (match) {
        return { voice: match, canSpeak: true, isHindiText: true, warning: null };
      }
    }
    return {
      voice: null,
      canSpeak: false,
      isHindiText: true,
      warning:
        'No approved Hindi female voice (such as Google हिन्दी) is available on this device, so Hindi text was not sent to an incompatible English voice.',
    };
  }

  for (const allowed of APPROVED_ENGLISH_FEMALE_VOICES) {
    const match = voices.find((v) => matchesVoiceName(v.name, allowed));
    if (match) {
      return { voice: match, canSpeak: true, isHindiText: false, warning: null };
    }
  }

  return {
    voice: null,
    canSpeak: false,
    isHindiText: false,
    warning:
      'No approved female voice is available on this browser. Voice playback skipped instead of using an unknown voice.',
  };
}
