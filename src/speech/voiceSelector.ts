import {
  detectLanguageFromUtterance,
  type SupportedReplyLanguage,
  type VoiceLanguageSetting,
} from '../../shared/localizedReplies.ts';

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

export function isKnownMaleVoiceName(name: string): boolean {
  return /\b(?:male|ravi|david|mark|george|hemant|prabhat|rishi|daniel|alex|fred|paul|tom)\b/i.test(
    name,
  );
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

export function getApprovedHindiFemaleVoices<T extends VoiceOptionLike>(
  voices: readonly T[],
): T[] {
  return voices.filter(
    (voice) =>
      voice.lang.toLowerCase().startsWith('hi') &&
      APPROVED_HINDI_FEMALE_VOICES.some((allowed) => matchesVoiceName(voice.name, allowed)),
  );
}

export function getHindiVoiceNotice<T extends VoiceOptionLike>(voices: readonly T[]): string | null {
  const hindiVoices = getApprovedHindiFemaleVoices(voices);
  if (hindiVoices.length === 0) {
    return 'No approved Hindi female voice (such as Google हिन्दी) is installed; Hindi audio playback will be skipped instead of using an incompatible English voice.';
  }
  if (hindiVoices.length === 1) {
    return `Only 1 approved Hindi female voice found (${hindiVoices[0].name}); Hindi replies automatically route to it.`;
  }
  return null;
}

export function buildVoicePreviewText(voice: VoiceOptionLike): string {
  if (voice.lang.toLowerCase().startsWith('hi')) {
    return 'नमस्ते! मैं औरा स्किनकेयर से आर्या हूँ। बताइए, मैं आपकी क्या मदद कर सकती हूँ?';
  }
  return "Hello! I'm Aria from Aura Skincare support. How can I help you today?";
}

function findPreferredHindiVoice<T extends VoiceOptionLike>(voices: readonly T[]): T | null {
  for (const allowed of APPROVED_HINDI_FEMALE_VOICES) {
    const match = voices.find(
      (v) => v.lang.toLowerCase().startsWith('hi') && matchesVoiceName(v.name, allowed),
    );
    if (match) {
      return match;
    }
  }
  return null;
}

function findDefaultEnglishVoice<T extends VoiceOptionLike>(voices: readonly T[]): T | null {
  // Prefer a non-Hindi English female voice first for English replies
  for (const allowed of APPROVED_ENGLISH_FEMALE_VOICES) {
    const match = voices.find(
      (v) => !v.lang.toLowerCase().startsWith('hi') && matchesVoiceName(v.name, allowed),
    );
    if (match) {
      return match;
    }
  }
  for (const allowed of APPROVED_ENGLISH_FEMALE_VOICES) {
    const match = voices.find((v) => matchesVoiceName(v.name, allowed));
    if (match) {
      return match;
    }
  }
  return null;
}

function resolveVoiceTargetLanguage(
  text: string,
  languageSetting?: VoiceLanguageSetting,
): SupportedReplyLanguage {
  if (containsDevanagari(text)) {
    return 'Hindi';
  }
  const detected = detectLanguageFromUtterance(text);
  if (detected === 'Hinglish') {
    return 'Hinglish';
  }
  if (languageSetting === 'Hinglish') {
    return 'Hinglish';
  }
  return 'English';
}

export function checkVoiceLanguageMismatch(
  voice: VoiceOptionLike | null | undefined,
  languageSetting: VoiceLanguageSetting,
): string | null {
  if (!voice) {
    return null;
  }
  const isHindiVoice = voice.lang.toLowerCase().startsWith('hi');
  if (languageSetting === 'Hindi' && !isHindiVoice) {
    return `Selected voice (${voice.name}) is not a Hindi voice; Devanagari Hindi replies will use Google हिन्दी instead.`;
  }
  if (languageSetting === 'Hinglish' && !isHindiVoice) {
    return `Selected voice (${voice.name}) is an English voice; Google हिन्दी is recommended for natural Hinglish.`;
  }
  if (languageSetting === 'English' && isHindiVoice) {
    return `Selected voice (${voice.name}) is a Hindi voice; an English female voice may sound clearer for English replies.`;
  }
  return null;
}

/**
 * Selects an approved female voice suitable for the text:
 * - Default (no manual voice): Google हिन्दी for Hindi & Hinglish; English female voice for English.
 * - Manual selection: honored with a mismatch warning when needed, except Devanagari Hindi text
 *   always blocks English-only voices like Microsoft Heera.
 */
export function selectFemaleVoiceForText<T extends VoiceOptionLike>(
  text: string,
  voices: readonly T[],
  preferredVoiceName?: string,
  languageSetting?: VoiceLanguageSetting,
): VoiceSelectionResult<T> {
  const isHindiText = containsDevanagari(text);
  const targetLang = resolveVoiceTargetLanguage(text, languageSetting);
  const trimmedPref = preferredVoiceName?.trim() ?? '';

  if (isHindiText) {
    if (trimmedPref) {
      const preferredHindi = getApprovedHindiFemaleVoices(voices).find((v) =>
        matchesVoiceName(v.name, trimmedPref),
      );
      if (preferredHindi) {
        return { voice: preferredHindi, canSpeak: true, isHindiText: true, warning: null };
      }
    }
    const hindiVoice = findPreferredHindiVoice(voices);
    if (hindiVoice) {
      const mismatchWarn = trimmedPref
        ? `Manual voice "${trimmedPref}" cannot speak Devanagari Hindi cleanly; using ${hindiVoice.name} for this reply.`
        : null;
      return { voice: hindiVoice, canSpeak: true, isHindiText: true, warning: mismatchWarn };
    }
    return {
      voice: null,
      canSpeak: false,
      isHindiText: true,
      warning:
        'No approved Hindi female voice (such as Google हिन्दी) is available on this device, so Hindi text was not sent to an incompatible English voice.',
    };
  }

  if (trimmedPref) {
    const preferredApproved = getApprovedFemaleVoices(voices).find(
      (v) => v.name.toLowerCase() === trimmedPref.toLowerCase(),
    );
    if (preferredApproved) {
      const isHindiVoice = preferredApproved.lang.toLowerCase().startsWith('hi');
      let warning: string | null = null;
      if (targetLang === 'Hinglish' && !isHindiVoice) {
        warning = `Manual voice "${preferredApproved.name}" is an English voice; Google हिन्दी usually sounds more natural for Hinglish.`;
      } else if (targetLang === 'English' && isHindiVoice) {
        warning = `Manual voice "${preferredApproved.name}" is a Hindi voice; an English female voice may sound clearer for English replies.`;
      }
      return { voice: preferredApproved, canSpeak: true, isHindiText: false, warning };
    }
  }

  if (targetLang === 'Hinglish') {
    const hindiDefault = findPreferredHindiVoice(voices);
    if (hindiDefault) {
      return { voice: hindiDefault, canSpeak: true, isHindiText: false, warning: null };
    }
  }

  const englishDefault = findDefaultEnglishVoice(voices);
  if (englishDefault) {
    return { voice: englishDefault, canSpeak: true, isHindiText: false, warning: null };
  }

  return {
    voice: null,
    canSpeak: false,
    isHindiText: false,
    warning:
      'No approved female voice is available on this browser. Voice playback skipped instead of using an unknown voice.',
  };
}

/**
 * Selects the default female voice for Speech Diagnostics using the same
 * Microsoft Heera / approved female English voice preference as Aria Call,
 * never selecting known male voices (e.g. Microsoft Ravi or Microsoft David)
 * when any female or non-male voice is available.
 */
export function findPreferredFemaleDiagnosticVoice<T extends VoiceOptionLike>(
  voices: readonly T[],
): T | null {
  if (voices.length === 0) {
    return null;
  }

  const approvedEnglish = findDefaultEnglishVoice(voices);
  if (approvedEnglish) {
    return approvedEnglish;
  }

  const approvedHindi = findPreferredHindiVoice(voices);
  if (approvedHindi) {
    return approvedHindi;
  }

  const nonMaleEnIn = voices.find(
    (v) => v.lang.toLowerCase().startsWith('en-in') && !isKnownMaleVoiceName(v.name),
  );
  if (nonMaleEnIn) {
    return nonMaleEnIn;
  }

  const nonMaleEn = voices.find(
    (v) => v.lang.toLowerCase().startsWith('en') && !isKnownMaleVoiceName(v.name),
  );
  if (nonMaleEn) {
    return nonMaleEn;
  }

  const anyNonMale = voices.find((v) => !isKnownMaleVoiceName(v.name));
  return anyNonMale ?? voices[0] ?? null;
}

/**
 * Resolves the selected voice name across asynchronous `voiceschanged` events:
 * keeps the user's manual selection whenever still present in `voices`, and
 * otherwise picks the preferred female default (upgrading cleanly if Heera
 * arrives on a later async `voiceschanged` batch).
 */
export function resolveDiagnosticsVoiceSelection<T extends VoiceOptionLike>(params: {
  voices: readonly T[];
  currentVoiceName: string;
  isManualSelection: boolean;
}): string {
  const { voices, currentVoiceName, isManualSelection } = params;
  if (voices.length === 0) {
    return currentVoiceName;
  }
  if (isManualSelection && currentVoiceName && voices.some((v) => v.name === currentVoiceName)) {
    return currentVoiceName;
  }
  return findPreferredFemaleDiagnosticVoice(voices)?.name ?? '';
}

export interface DiagnosticsSpeechVoicePlan<T extends VoiceOptionLike> {
  voice: T | null;
  canSpeak: boolean;
  note: string | null;
  warning: string | null;
}

/**
 * Resolves the TTS voice for a Speech Diagnostics utterance:
 * - Devanagari Hindi text always routes to an approved hi-* voice (e.g. Google हिन्दी)
 *   even when an English voice is selected in the dropdown, preventing silent audio.
 * - English / Hinglish / Long Reply preserve the user's selected voice for manual testing.
 */
export function selectDiagnosticsSpeechVoice<T extends VoiceOptionLike>(
  text: string,
  voices: readonly T[],
  selectedVoiceName: string,
): DiagnosticsSpeechVoicePlan<T> {
  const selectedVoice = voices.find((v) => v.name === selectedVoiceName) ?? null;

  if (containsDevanagari(text)) {
    if (selectedVoice && selectedVoice.lang.toLowerCase().startsWith('hi')) {
      return { voice: selectedVoice, canSpeak: true, note: null, warning: null };
    }
    const hindiVoice =
      getApprovedHindiFemaleVoices(voices)[0] ??
      voices.find((v) => v.lang.toLowerCase().startsWith('hi') && !isKnownMaleVoiceName(v.name)) ??
      voices.find((v) => v.lang.toLowerCase().startsWith('hi')) ??
      null;

    if (hindiVoice) {
      const note = selectedVoice
        ? `Selected voice "${selectedVoice.name}" cannot speak Devanagari Hindi; routed to "${hindiVoice.name}".`
        : null;
      return { voice: hindiVoice, canSpeak: true, note, warning: null };
    }
    return {
      voice: null,
      canSpeak: false,
      note: null,
      warning:
        'No Hindi (hi-IN) voice is available on this browser, so Devanagari Hindi playback was skipped instead of failing silently.',
    };
  }

  return { voice: selectedVoice, canSpeak: true, note: null, warning: null };
}
