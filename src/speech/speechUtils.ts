export interface VoiceSummary {
  name: string;
  lang: string;
  localService: boolean;
  default: boolean;
}

export interface CategorizedVoices {
  indianEnglish: VoiceSummary[];
  hindi: VoiceSummary[];
  otherEnglish: VoiceSummary[];
  other: VoiceSummary[];
  hasHindiVoice: boolean;
}

export interface SpeechCapabilities {
  hasRecognition: boolean;
  hasSynthesis: boolean;
  hasMediaDevices: boolean;
}

export interface AutoRestartDecision {
  shouldRestart: boolean;
  nextCount: number;
  reason: string;
}

const FATAL_RECOGNITION_ERRORS = new Set([
  'not-allowed',
  'service-not-allowed',
  'audio-capture',
  'language-not-supported',
]);

export const MAX_AUTO_RESTARTS = 5;

export function detectSpeechCapabilities(win: {
  SpeechRecognition?: unknown;
  webkitSpeechRecognition?: unknown;
  speechSynthesis?: unknown;
  navigator?: { mediaDevices?: { getUserMedia?: unknown } };
}): SpeechCapabilities {
  return {
    hasRecognition: Boolean(win.SpeechRecognition || win.webkitSpeechRecognition),
    hasSynthesis: Boolean(win.speechSynthesis),
    hasMediaDevices: Boolean(win.navigator?.mediaDevices?.getUserMedia),
  };
}

export function categorizeVoices(voices: readonly VoiceSummary[]): CategorizedVoices {
  const indianEnglish: VoiceSummary[] = [];
  const hindi: VoiceSummary[] = [];
  const otherEnglish: VoiceSummary[] = [];
  const other: VoiceSummary[] = [];

  for (const voice of voices) {
    const langLower = voice.lang.toLowerCase();
    if (langLower.startsWith('hi')) {
      hindi.push(voice);
    } else if (langLower === 'en-in' || langLower.startsWith('en-in-')) {
      indianEnglish.push(voice);
    } else if (langLower.startsWith('en')) {
      otherEnglish.push(voice);
    } else {
      other.push(voice);
    }
  }

  return {
    indianEnglish,
    hindi,
    otherEnglish,
    other,
    hasHindiVoice: hindi.length > 0,
  };
}

/**
 * Splits text into sentence chunks so Chrome SpeechSynthesis does not cut off long replies.
 */
export function splitIntoSentences(text: string): string[] {
  const normalized = text.trim().replace(/\s+/g, ' ');
  if (!normalized) {
    return [];
  }

  const rawChunks = normalized.match(/[^.!?।]+[.!?।]*/g) ?? [normalized];
  const sentences: string[] = [];

  for (const chunk of rawChunks) {
    const cleaned = chunk.trim();
    if (cleaned.length > 0) {
      sentences.push(cleaned);
    }
  }

  return sentences;
}

export function mapSpeechError(errorCode: string): string {
  switch (errorCode) {
    case 'not-allowed':
    case 'service-not-allowed':
      return 'Microphone permission blocked. Allow mic access in Chrome site settings and try again.';
    case 'audio-capture':
      return 'No working microphone found. Check your audio input device and try again.';
    case 'network':
      return 'Speech recognition network error. Chrome speech requires an active internet connection.';
    case 'no-speech':
      return 'No speech detected before recognition paused.';
    case 'aborted':
      return 'Speech recognition aborted.';
    case 'language-not-supported':
      return 'Selected recognition language is not supported by Chrome on this device.';
    default:
      return `Speech recognition error: ${errorCode}`;
  }
}

export function decideAutoRestart(params: {
  userActive: boolean;
  lastErrorCode: string | null;
  consecutiveRestarts: number;
  maxRestarts?: number;
}): AutoRestartDecision {
  const limit = params.maxRestarts ?? MAX_AUTO_RESTARTS;

  if (!params.userActive) {
    return {
      shouldRestart: false,
      nextCount: params.consecutiveRestarts,
      reason: 'Stopped by user.',
    };
  }

  if (params.lastErrorCode && FATAL_RECOGNITION_ERRORS.has(params.lastErrorCode)) {
    return {
      shouldRestart: false,
      nextCount: params.consecutiveRestarts,
      reason: `Fatal error (${params.lastErrorCode}); auto-restart halted.`,
    };
  }

  if (params.consecutiveRestarts >= limit) {
    return {
      shouldRestart: false,
      nextCount: params.consecutiveRestarts,
      reason: `Reached auto-restart limit (${limit}). Click Start Mic Test to resume.`,
    };
  }

  return {
    shouldRestart: true,
    nextCount: params.consecutiveRestarts + 1,
    reason: `Safe auto-restart ${params.consecutiveRestarts + 1}/${limit}.`,
  };
}
