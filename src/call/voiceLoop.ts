import { decideAutoRestart, mapSpeechError, splitIntoSentences } from '../speech/speechUtils.ts';
import {
  interruption,
  isPostTtsNoiseOrSingleEchoToken,
  isPostTtsTailEcho,
  isPureStopCommand,
  matchSpeakingInterruption,
  POST_TTS_ECHO_WINDOW_MS,
  tokenizeBargeInWords,
} from '../speech/bargeInFilter.ts';
import type { HumanHandoffRecord } from '../../shared/orderTools.ts';
import {
  DEFAULT_VOICE_SETTINGS,
  type VoiceSettings,
} from '../settings/voiceSettings.ts';
import {
  getCallLimitGoodbyeText,
  getConnectionErrorSpeech,
  getGreetingText,
  getSilenceCheckInText,
  getSilenceGoodbyeText,
  resolveReplyLanguage,
  type SupportedReplyLanguage,
  type VoiceLanguageSetting,
} from '../../shared/localizedReplies.ts';

export function resolveInitialSttLang(language: VoiceLanguageSetting): 'en-IN' | 'hi-IN' {
  return language === 'Hindi' || language === 'Hinglish' ? 'hi-IN' : 'en-IN';
}

export const FIXED_GREETING_TEXT =
  "Hello! I'm Aria from Aura Skincare support. How can I help you today?";

export const FIXED_ERROR_SPEECH =
  'Sorry, I hit a connection issue. Please say that again.';

export const BROWSER_CHAT_TIMEOUT_MS = 10500;
export const MAX_CLIENT_HISTORY_TURNS = 10;
export const POST_TTS_RESUME_DELAY_MS = 300;
// Tunable pause-settle wait (ms): lowers reply latency while combining brief mid-sentence pauses.
export const UTTERANCE_SETTLE_MS = 500;
export const UTTERANCE_MAX_WAIT_MS = 6000;
export const STALLED_INTERIM_MS = 2500;
export const SILENCE_CHECKIN_MS = 10000;
export const SILENCE_HANGUP_MS = 10000;
export const SILENCE_RESTART_CAP = 15;
export const MAX_CALL_TURNS = 20;
export const MAX_CALL_DURATION_MS = 10 * 60 * 1000;
export const DEFAULT_STT_LANG = 'en-IN';

const GOODBYE_TRIGGER_WORDS = new Set(['bye', 'goodbye', 'अलविदा', 'बाय']);

const ORPHANED_INTERIM_FILLERS = new Set([
  'uh',
  'um',
  'ah',
  'eh',
  'oh',
  'hmm',
  'hm',
  'mm',
  'er',
  'a',
]);

function normalizeInterimKey(text: string): string {
  return text.trim().replace(/\s+/g, ' ').toLowerCase();
}

function stripWordEdgePunctuation(word: string): string {
  return word.replace(/^[^\p{L}\p{M}\p{N}]+|[^\p{L}\p{M}\p{N}]+$/gu, '').toLowerCase();
}

/**
 * Strips boundary overlap when Chrome repeats finalized prefix words at the
 * start of a trailing or restarted interim transcript (e.g. "Mera order" +
 * "Mera order kaha hai" -> "kaha hai").
 */
export function extractTrailingOverlapResidual(existingText: string, candidateText: string): string {
  const cleanCandidate = candidateText.trim().replace(/\s+/g, ' ');
  if (!cleanCandidate) {
    return '';
  }
  const cleanExisting = existingText.trim().replace(/\s+/g, ' ');
  if (!cleanExisting) {
    return cleanCandidate;
  }

  const existingWords = cleanExisting.split(' ');
  const candidateWords = cleanCandidate.split(' ');
  const existingNorm = existingWords.map(stripWordEdgePunctuation);
  const candidateNorm = candidateWords.map(stripWordEdgePunctuation);

  const maxOverlap = Math.min(existingWords.length, candidateWords.length);
  for (let overlapLen = maxOverlap; overlapLen >= 1; overlapLen -= 1) {
    const startIdx = existingWords.length - overlapLen;
    let matches = true;
    for (let i = 0; i < overlapLen; i += 1) {
      const a = existingNorm[startIdx + i];
      const b = candidateNorm[i];
      if (!a || !b || a !== b) {
        matches = false;
        break;
      }
    }
    if (matches) {
      return candidateWords.slice(overlapLen).join(' ').trim();
    }
  }

  return cleanCandidate;
}

/**
 * Validates whether a non-overlapping trailing interim continuation should extend
 * an already-finalized prefix of the same customer utterance.
 */
function shouldPromoteTrailingResidual(residual: string): boolean {
  const tokens = tokenizeBargeInWords(residual);
  if (tokens.length === 0) {
    return false;
  }
  if (isPureStopCommand(residual) || /\d/.test(residual)) {
    return true;
  }
  if (tokens.length === 1 && ['yes', 'no', 'haan', 'हाँ', 'नहीं'].includes(tokens[0])) {
    return true;
  }
  const substantive = tokens.filter((w) => !ORPHANED_INTERIM_FILLERS.has(w));
  return substantive.length >= 1 && (tokens.length >= 2 || substantive.join('').length >= 3);
}

/**
 * Only promotes an unfinalized interim transcript after Chrome stops/stalls if it is clearly
 * a complete utterance (>= 3 substantive words, >= 12 chars), an explicit stop/yes/no cue, or
 * 3-4 digits — never lone fillers or ambiguous 2-word fragments like "Mera order".
 */
function shouldPromoteOrphanedInterim(text: string): boolean {
  const tokens = tokenizeBargeInWords(text);
  if (tokens.length === 0) {
    return false;
  }
  if (isPureStopCommand(text)) {
    return true;
  }
  if (
    tokens.length === 1 &&
    (['yes', 'no', 'haan', 'हाँ', 'नहीं'].includes(tokens[0]) || /^\d{3,4}$/.test(tokens[0]))
  ) {
    return true;
  }
  const substantive = tokens.filter((w) => !ORPHANED_INTERIM_FILLERS.has(w));
  const nonSpaceChars = substantive.join('').length;
  return tokens.length >= 3 && substantive.length >= 3 && nonSpaceChars >= 12;
}
const GOODBYE_CONTINUATION_WORDS = new Set([
  'wait',
  'ruko',
  'hold',
  'order',
  'cancel',
  'return',
  'damage',
  'damaged',
  'shipping',
  'cod',
  'human',
  'agent',
  'what',
  'where',
  'when',
  'how',
  'why',
  'kya',
  'kab',
  'kahan',
  'kaise',
]);

/**
 * Matches concise closing phrases ("bye", "thanks, goodbye", "अच्छा बाय") while
 * ignoring questions or utterances that still mention orders, waiting, or policy topics.
 */
export function isExplicitCustomerGoodbye(text: string): boolean {
  if (!text || /[?？]/.test(text)) {
    return false;
  }
  const tokens = tokenizeBargeInWords(text);
  if (tokens.length === 0 || tokens.length > 8) {
    return false;
  }
  return (
    tokens.some((token) => GOODBYE_TRIGGER_WORDS.has(token)) &&
    !tokens.some((token) => GOODBYE_CONTINUATION_WORDS.has(token))
  );
}

export interface ChatTurnPayload {
  role: 'user' | 'model';
  text: string;
}

export interface ChatApiSuccess {
  ok: true;
  reply: string;
  model: string;
  fallbackUsed: boolean;
  serverLatencyMs: number;
  modelCalls?: number;
  toolsUsed?: string[];
  verifiedOrderId?: string | null;
  cancelledOrderId?: string | null;
  pendingCancelOrderId?: string | null;
  handoff?: HumanHandoffRecord | null;
  detectedLanguage?: SupportedReplyLanguage;
  sessionToken?: string | null;
}

export interface CallServerEvent {
  timestamp: string;
  ok: boolean;
  verifiedOrderId: string | null;
  cancelledOrderId: string | null;
  pendingCancelOrderId?: string | null;
  toolsUsed: string[];
  handoff: HumanHandoffRecord | null;
  detectedLanguage: SupportedReplyLanguage | null;
  error: string | null;
}

export interface CallRecordSnapshotSource {
  callSessionId?: string;
  startedAtIso: string;
  endedAtIso: string;
  transcript: ConversationMessage[];
  serverEvents: CallServerEvent[];
  verifiedOrderId: string | null;
  cancelledOrderId: string | null;
  toolsUsed: string[];
  handoff: HumanHandoffRecord | null;
  language: SupportedReplyLanguage;
  voiceSettings: VoiceSettings;
  endedBySilence?: boolean;
  channel?: 'voice' | 'typed' | 'voice_and_typed';
}

export interface ChatApiFailure {
  ok: false;
  error: string;
  cancelled?: boolean;
}

export type ChatApiOutcome = ChatApiSuccess | ChatApiFailure;

export function capConversationHistory(
  turns: readonly ChatTurnPayload[],
  maxTurns = MAX_CLIENT_HISTORY_TURNS,
): ChatTurnPayload[] {
  if (maxTurns <= 0) {
    return [];
  }
  return turns
    .slice(-maxTurns)
    .map((turn) => ({ role: turn.role, text: turn.text.trim() }))
    .filter((turn) => turn.text.length > 0);
}

export async function requestChatReply(params: {
  message: string;
  history: readonly ChatTurnPayload[];
  callSessionId?: string;
  sessionToken?: string | null;
  locallyCancelledOrderIds?: readonly string[];
  voiceSettings?: Partial<VoiceSettings>;
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<ChatApiOutcome> {
  const fetchImpl = params.fetchImpl ?? globalThis.fetch;
  const timeoutMs = params.timeoutMs ?? BROWSER_CHAT_TIMEOUT_MS;
  const timeoutController = new AbortController();
  const onParentAbort = () => timeoutController.abort('caller_cancelled');

  if (params.signal) {
    if (params.signal.aborted) {
      return { ok: false, error: 'Call ended before request started.', cancelled: true };
    }
    params.signal.addEventListener('abort', onParentAbort, { once: true });
  }

  let timedOut = false;
  const timer = globalThis.setTimeout(() => {
    timedOut = true;
    timeoutController.abort('timeout');
  }, timeoutMs);

  try {
    const response = await fetchImpl('/api/chat', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        message: params.message,
        history: capConversationHistory(params.history, MAX_CLIENT_HISTORY_TURNS),
        ...(params.callSessionId ? { callSessionId: params.callSessionId } : {}),
        ...(params.sessionToken ? { sessionToken: params.sessionToken } : {}),
        ...(params.locallyCancelledOrderIds && params.locallyCancelledOrderIds.length > 0
          ? { locallyCancelledOrderIds: params.locallyCancelledOrderIds }
          : {}),
        ...(params.voiceSettings ? { voiceSettings: params.voiceSettings } : {}),
      }),
      signal: timeoutController.signal,
    });

    const contentType = response.headers.get('content-type') ?? '';
    if (!contentType.toLowerCase().includes('application/json')) {
      return {
        ok: false,
        error:
          'Server endpoint /api/chat did not return JSON (if running locally, use "npx vercel dev").',
      };
    }

    const data = (await response.json()) as Record<string, unknown>;
    if (response.ok && data.ok === true && typeof data.reply === 'string') {
      return {
        ok: true,
        reply: data.reply,
        model: typeof data.model === 'string' ? data.model : 'unknown',
        fallbackUsed: data.fallbackUsed === true,
        serverLatencyMs: typeof data.serverLatencyMs === 'number' ? data.serverLatencyMs : 0,
        modelCalls: typeof data.modelCalls === 'number' ? data.modelCalls : 1,
        toolsUsed: Array.isArray(data.toolsUsed)
          ? data.toolsUsed.filter((t): t is string => typeof t === 'string')
          : [],
        verifiedOrderId:
          typeof data.verifiedOrderId === 'string' ? data.verifiedOrderId : null,
        cancelledOrderId:
          typeof data.cancelledOrderId === 'string' ? data.cancelledOrderId : null,
        pendingCancelOrderId:
          typeof data.pendingCancelOrderId === 'string' ? data.pendingCancelOrderId : null,
        handoff:
          data.handoff && typeof data.handoff === 'object' && !Array.isArray(data.handoff)
            ? (data.handoff as HumanHandoffRecord)
            : null,
        detectedLanguage:
          data.detectedLanguage === 'English' ||
          data.detectedLanguage === 'Hindi' ||
          data.detectedLanguage === 'Hinglish'
            ? data.detectedLanguage
            : undefined,
        sessionToken: typeof data.sessionToken === 'string' ? data.sessionToken : null,
      };
    }

    return {
      ok: false,
      error:
        typeof data.error === 'string' && data.error.trim()
          ? data.error
          : "Aria couldn't complete that reply just now. Please try speaking again.",
    };
  } catch {
    if (params.signal?.aborted) {
      return { ok: false, error: 'Request cancelled because call ended.', cancelled: true };
    }
    if (timedOut) {
      return {
        ok: false,
        error: 'Aria took too long to respond. Please try speaking again.',
      };
    }
    return {
      ok: false,
      error: 'Network error reaching /api/chat. Check your internet connection and retry.',
    };
  } finally {
    globalThis.clearTimeout(timer);
    params.signal?.removeEventListener('abort', onParentAbort);
  }
}

export interface WatchdogSpeechChunk {
  text: string;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  onerror: ((errorCode: string) => void) | null;
}

export interface TtsDriver {
  speakChunk: (
    text: string,
    handlers: {
      onStart: () => void;
      onEnd: () => void;
      onError: (code: string) => void;
    },
  ) => void;
  cancel: () => void;
}

export const MAX_COALESCED_TTS_CHARS = 130;

/**
 * Joins adjacent short sentences up to `maxChars` so normal replies play in a single
 * continuous SpeechSynthesis utterance without audible inter-sentence pauses, while
 * long/Detailed replies stay chunked cleanly under Chrome's remote-TTS ~15s cutoff.
 */
export function coalesceSpeechChunks(
  sentences: readonly string[],
  maxChars = MAX_COALESCED_TTS_CHARS,
): string[] {
  const chunks: string[] = [];
  let current = '';

  for (const raw of sentences) {
    const sentence = raw.trim();
    if (!sentence) {
      continue;
    }
    if (!current) {
      current = sentence;
      continue;
    }
    if (current.length + 1 + sentence.length <= maxChars) {
      current = `${current} ${sentence}`;
    } else {
      chunks.push(current);
      current = sentence;
    }
  }

  if (current) {
    chunks.push(current);
  }
  return chunks;
}

export function computeWatchdogMs(chunkText: string, rate = 1.0): number {
  const safeRate = Math.max(0.5, rate);
  const maxBudgetMs = Math.round(45000 / safeRate);
  return Math.max(6000, Math.min(maxBudgetMs, Math.round((chunkText.length * 180) / safeRate) + 4500));
}

/**
 * Speaks text chunk-by-chunk (coalescing short sentences to minimize pauses) with a
 * per-chunk watchdog timer so stuck Chrome SpeechSynthesis callbacks never freeze Speaking.
 */
export function speakWithWatchdog(params: {
  text: string;
  rate?: number;
  driver: TtsDriver;
  watchdogMsOverride?: number;
  onFirstSound?: () => void;
  onComplete: (info: { watchdogTriggered: boolean; cancelled: boolean }) => void;
}): { cancel: () => void } {
  const chunks = coalesceSpeechChunks(splitIntoSentences(params.text));
  if (chunks.length === 0) {
    params.onComplete({ watchdogTriggered: false, cancelled: false });
    return { cancel: () => undefined };
  }

  let cancelled = false;
  let firstSoundReported = false;
  let watchdogTriggered = false;
  let activeTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  let finished = false;

  const clearWatchdog = () => {
    if (activeTimer !== null) {
      globalThis.clearTimeout(activeTimer);
      activeTimer = null;
    }
  };

  const finishOnce = (info: { watchdogTriggered: boolean; cancelled: boolean }) => {
    if (finished) {
      return;
    }
    finished = true;
    clearWatchdog();
    params.onComplete(info);
  };

  const playChunk = (index: number) => {
    if (cancelled || finished) {
      return;
    }
    if (index >= chunks.length) {
      finishOnce({ watchdogTriggered, cancelled: false });
      return;
    }

    const chunk = chunks[index];
    const watchdogMs =
      params.watchdogMsOverride ?? computeWatchdogMs(chunk, params.rate ?? 1.0);
    let settled = false;

    const advance = () => {
      if (settled || cancelled || finished) {
        return;
      }
      settled = true;
      clearWatchdog();
      playChunk(index + 1);
    };

    activeTimer = globalThis.setTimeout(() => {
      if (settled || cancelled || finished) {
        return;
      }
      settled = true;
      watchdogTriggered = true;
      params.driver.cancel();
      finishOnce({ watchdogTriggered: true, cancelled: false });
    }, watchdogMs);

    params.driver.speakChunk(chunk, {
      onStart: () => {
        if (cancelled || finished) {
          return;
        }
        if (!firstSoundReported) {
          firstSoundReported = true;
          params.onFirstSound?.();
        }
      },
      onEnd: advance,
      onError: () => {
        advance();
      },
    });
  };

  playChunk(0);

  return {
    cancel: () => {
      if (cancelled || finished) {
        return;
      }
      cancelled = true;
      clearWatchdog();
      params.driver.cancel();
      finishOnce({ watchdogTriggered: false, cancelled: true });
    },
  };
}

export interface RecognitionInstanceLike {
  start: () => void;
  stop: () => void;
  abort: () => void;
}

export interface RecognitionSupervisorCallbacks {
  createRecognition: (handlers: {
    onStart: () => void;
    onSpeechEnd: () => void;
    onFinalTranscript: (transcript: string, alternatives?: readonly string[]) => void;
    onInterimTranscript: (transcript: string, alternatives?: readonly string[]) => void;
    onError: (errorCode: string) => void;
    onEnd: () => void;
  }) => RecognitionInstanceLike | null;
  onListeningChange: (listening: boolean) => void;
  onSpeechEnd?: () => void;
  onFinalTranscript: (transcript: string, speechEndAt: number | null) => void;
  onInterimTranscript: (transcript: string) => void;
  onBargeIn?: (transcript: string) => void;
  onSpeechActivity?: () => void;
  onMicStatus: (statusMessage: string | null, isFatalError: boolean) => void;
  restartDelayMs?: number;
  maxRestarts?: number;
  settleMs?: number;
  maxWaitMs?: number;
  stalledInterimMs?: number;
  nowMs?: () => number;
}

/**
 * Keeps Chrome SpeechRecognition alive across the full call.
 * Intentional pauses during Aria's TTS do NOT count against the unexpected-restart cap,
 * and successful recognized speech resets the unexpected-restart counter to 0.
 * Buffers multi-chunk final segments across brief mid-sentence pauses (UTTERANCE_SETTLE_MS)
 * and keeps timestamps scoped strictly to the active utterance.
 */
export class RecognitionSupervisor {
  private readonly callbacks: RecognitionSupervisorCallbacks;
  private callActive = false;
  private pausedForTts = false;
  private thinking = false;
  private speakingForBargeIn = false;
  private activeAriaUtterance = '';
  private bargeInSourceReply = '';
  private bargeInSeedText = '';
  private postTtsEchoGuardText = '';
  private postTtsEchoUntilMs = 0;
  private stopArtifactWindowUntilMs = 0;
  private bargeInHandler: ((transcript: string) => void) | null = null;
  private speechActivityHandler: ((confirmedFinal: boolean) => void) | null = null;
  private instance: RecognitionInstanceLike | null = null;
  private consecutiveRestarts = 0;
  private lastErrorCode: string | null = null;
  private restartTimer: ReturnType<typeof globalThis.setTimeout> | null = null;

  private pendingFinalParts: string[] = [];
  private lastInterimNormalized = '';
  private lastPromotedInterimKey = '';
  private lastPromotedResidualKey = '';
  private promotedOverlapPending = false;
  private lastSpeechActivityAt: number | null = null;
  private utteranceStartedAt: number | null = null;
  private settleTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  private maxWaitTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  private stalledInterimTimer: ReturnType<typeof globalThis.setTimeout> | null = null;

  constructor(callbacks: RecognitionSupervisorCallbacks) {
    this.callbacks = callbacks;
  }

  private now(): number {
    return (this.callbacks.nowMs ?? (() => performance.now()))();
  }

  setBargeInHandler(handler: ((transcript: string) => void) | null) {
    this.bargeInHandler = handler;
  }

  setSpeechActivityHandler(handler: ((confirmedFinal: boolean) => void) | null) {
    this.speechActivityHandler = handler;
  }

  getRestartCount(): number {
    return this.consecutiveRestarts;
  }

  isPausedForTts(): boolean {
    return this.pausedForTts;
  }

  isSpeakingForBargeIn(): boolean {
    return this.speakingForBargeIn;
  }

  isRecognitionRunning(): boolean {
    return this.instance !== null && !this.pausedForTts;
  }

  startCallListening(options?: { startPaused?: boolean }) {
    this.callActive = true;
    this.pausedForTts = options?.startPaused === true;
    this.thinking = false;
    this.speakingForBargeIn = false;
    this.activeAriaUtterance = '';
    this.bargeInSourceReply = '';
    this.bargeInSeedText = '';
    this.postTtsEchoGuardText = '';
    this.postTtsEchoUntilMs = 0;
    this.stopArtifactWindowUntilMs = 0;
    this.consecutiveRestarts = 0;
    this.lastErrorCode = null;
    this.lastPromotedInterimKey = '';
    this.lastPromotedResidualKey = '';
    this.promotedOverlapPending = false;
    this.clearUtteranceBuffer();
    this.callbacks.onMicStatus(null, false);
    if (!this.pausedForTts) {
      this.launch();
    }
  }

  /**
   * Ignores mic transcripts while /api/chat is in flight without stopping or
   * restarting the active SpeechRecognition instance.
   */
  setThinking(thinking: boolean) {
    if (!this.callActive) {
      return;
    }
    this.thinking = thinking;
    if (thinking) {
      this.speakingForBargeIn = false;
      this.activeAriaUtterance = '';
      this.bargeInSourceReply = '';
      this.bargeInSeedText = '';
      this.lastPromotedInterimKey = '';
      this.lastPromotedResidualKey = '';
      this.promotedOverlapPending = false;
      this.clearUtteranceBuffer();
    }
  }

  /**
   * Keeps the continuous Chrome SpeechRecognition active while Aria speaks so
   * words added beyond Aria's current reply trigger immediate barge-in.
   */
  beginSpeaking(ariaText: string) {
    if (!this.callActive) {
      return;
    }
    this.pausedForTts = false;
    this.thinking = false;
    this.speakingForBargeIn = true;
    this.activeAriaUtterance = ariaText;
    this.bargeInSourceReply = '';
    this.bargeInSeedText = '';
    this.postTtsEchoGuardText = '';
    this.postTtsEchoUntilMs = 0;
    this.stopArtifactWindowUntilMs = 0;
    this.lastErrorCode = null;
    this.clearRestartTimer();
    this.clearUtteranceBuffer();
    if (!this.instance) {
      this.launch();
    }
  }

  /**
   * Transitions smoothly from Aria's TTS playback back to normal listening
   * while briefly dropping multi-word trailing speaker echo.
   */
  finishSpeakingNormally(ariaText: string) {
    if (!this.callActive) {
      return;
    }
    this.thinking = false;
    this.speakingForBargeIn = false;
    this.activeAriaUtterance = '';
    this.bargeInSourceReply = '';
    this.bargeInSeedText = '';
    this.postTtsEchoGuardText = ariaText;
    this.postTtsEchoUntilMs = this.now() + POST_TTS_ECHO_WINDOW_MS;
    this.clearUtteranceBuffer();
  }

  pauseForTts() {
    if (!this.callActive) {
      return;
    }
    this.pausedForTts = true;
    this.thinking = false;
    this.speakingForBargeIn = false;
    this.activeAriaUtterance = '';
    this.bargeInSourceReply = '';
    this.bargeInSeedText = '';
    this.postTtsEchoGuardText = '';
    this.postTtsEchoUntilMs = 0;
    this.stopArtifactWindowUntilMs = 0;
    this.lastPromotedInterimKey = '';
    this.lastPromotedResidualKey = '';
    this.promotedOverlapPending = false;
    this.clearRestartTimer();
    this.clearUtteranceBuffer();
    const current = this.instance;
    this.instance = null;
    if (current) {
      try {
        current.stop();
      } catch {
        // Ignore stop errors if already ended
      }
    }
    this.callbacks.onListeningChange(false);
  }

  resumeAfterTts() {
    if (!this.callActive) {
      return;
    }
    this.pausedForTts = false;
    this.thinking = false;
    this.speakingForBargeIn = false;
    this.activeAriaUtterance = '';
    this.bargeInSourceReply = '';
    this.bargeInSeedText = '';
    this.lastErrorCode = null;
    this.clearUtteranceBuffer();
    if (!this.instance) {
      this.launch();
    }
  }

  /**
   * Restarts active mic listening cleanly after a mid-call STT language toggle
   * without counting against consecutive auto-restarts or wiping the post-TTS echo guard.
   */
  switchRecognitionLanguage() {
    if (!this.callActive || this.pausedForTts) {
      return;
    }
    const wasSpeaking = this.speakingForBargeIn;
    const ariaText = this.activeAriaUtterance;
    const savedEchoText = this.postTtsEchoGuardText;
    const savedEchoUntil = this.postTtsEchoUntilMs;
    this.pauseForTts();
    if (wasSpeaking) {
      this.beginSpeaking(ariaText);
    } else {
      this.postTtsEchoGuardText = savedEchoText;
      this.postTtsEchoUntilMs = savedEchoUntil;
      this.resumeAfterTts();
    }
  }

  stopAll() {
    this.callActive = false;
    this.pausedForTts = false;
    this.thinking = false;
    this.speakingForBargeIn = false;
    this.activeAriaUtterance = '';
    this.bargeInSourceReply = '';
    this.bargeInSeedText = '';
    this.postTtsEchoGuardText = '';
    this.postTtsEchoUntilMs = 0;
    this.stopArtifactWindowUntilMs = 0;
    this.lastPromotedInterimKey = '';
    this.lastPromotedResidualKey = '';
    this.promotedOverlapPending = false;
    this.clearRestartTimer();
    this.clearUtteranceBuffer();
    const current = this.instance;
    this.instance = null;
    if (current) {
      try {
        current.abort();
      } catch {
        // Ignore abort errors
      }
    }
    this.callbacks.onListeningChange(false);
  }

  private clearRestartTimer() {
    if (this.restartTimer !== null) {
      globalThis.clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
  }

  private clearUtteranceTimers() {
    if (this.settleTimer !== null) {
      globalThis.clearTimeout(this.settleTimer);
      this.settleTimer = null;
    }
    if (this.maxWaitTimer !== null) {
      globalThis.clearTimeout(this.maxWaitTimer);
      this.maxWaitTimer = null;
    }
    if (this.stalledInterimTimer !== null) {
      globalThis.clearTimeout(this.stalledInterimTimer);
      this.stalledInterimTimer = null;
    }
  }

  private clearUtteranceBuffer() {
    this.clearUtteranceTimers();
    this.pendingFinalParts = [];
    this.lastInterimNormalized = '';
    this.lastSpeechActivityAt = null;
    this.utteranceStartedAt = null;
    this.callbacks.onInterimTranscript('');
  }

  private scheduleStalledInterimTimer() {
    if (this.stalledInterimTimer !== null) {
      globalThis.clearTimeout(this.stalledInterimTimer);
    }
    const stalledMs = this.callbacks.stalledInterimMs ?? STALLED_INTERIM_MS;
    if (stalledMs <= 0) {
      return;
    }
    this.stalledInterimTimer = globalThis.setTimeout(() => {
      this.stalledInterimTimer = null;
      this.resolveOrphanedInterim();
    }, stalledMs);
  }

  /**
   * Resolves an unfinalized interim transcript after recognition closes or stalls:
   * promotes only clear multi-word/command interims (deduplicated across restarts)
   * and discards incomplete fragments/noise while always clearing stale UI text.
   */
  private resolveOrphanedInterim() {
    if (
      !this.callActive ||
      this.pausedForTts ||
      this.thinking ||
      this.speakingForBargeIn ||
      this.pendingFinalParts.length > 0 ||
      !this.lastInterimNormalized
    ) {
      return;
    }

    const candidate = this.lastInterimNormalized;
    const candidateKey = normalizeInterimKey(candidate);
    this.lastInterimNormalized = '';
    this.callbacks.onInterimTranscript('');

    if (
      candidateKey !== this.lastPromotedInterimKey &&
      shouldPromoteOrphanedInterim(candidate)
    ) {
      this.lastPromotedInterimKey = candidateKey;
      this.lastPromotedResidualKey = candidateKey;
      this.promotedOverlapPending = true;
      this.pendingFinalParts.push(candidate);
      this.ensureMaxWaitTimer();
      this.scheduleSettleTimer();
      return;
    }

    this.lastSpeechActivityAt = null;
    this.utteranceStartedAt = null;
  }

  private getTrailingInterimResidual(candidate: string): string {
    if (this.pendingFinalParts.length === 0) {
      return candidate.trim();
    }
    return extractTrailingOverlapResidual(this.pendingFinalParts.join(' '), candidate);
  }

  private isEchoCandidate(text: string): boolean {
    return (
      this.now() <= this.postTtsEchoUntilMs &&
      (isPostTtsTailEcho(text, this.postTtsEchoGuardText) ||
        isPostTtsNoiseOrSingleEchoToken(text, this.postTtsEchoGuardText))
    );
  }

  private hasMeaningfulTrailingInterim(): boolean {
    if (this.pendingFinalParts.length === 0 || !this.lastInterimNormalized) {
      return false;
    }
    const residual = this.getTrailingInterimResidual(this.lastInterimNormalized);
    return (
      Boolean(residual) &&
      !this.isEchoCandidate(residual) &&
      shouldPromoteTrailingResidual(residual)
    );
  }

  /**
   * Preserves meaningful unfinalized trailing words when Chrome closes recognition
   * right after an earlier partial `isFinal` chunk, removing any overlapping prefix.
   */
  private resolveTrailingInterimOnEnd(): boolean {
    if (
      !this.callActive ||
      this.pausedForTts ||
      this.thinking ||
      this.speakingForBargeIn ||
      this.pendingFinalParts.length === 0 ||
      !this.lastInterimNormalized
    ) {
      return false;
    }

    const candidate = this.lastInterimNormalized;
    const candidateKey = normalizeInterimKey(candidate);
    const residual = this.getTrailingInterimResidual(candidate);
    const residualKey = normalizeInterimKey(residual);
    this.lastInterimNormalized = '';
    this.callbacks.onInterimTranscript('');

    if (
      !residual ||
      this.isEchoCandidate(residual) ||
      (this.lastPromotedInterimKey &&
        (candidateKey === this.lastPromotedInterimKey ||
          residualKey === this.lastPromotedInterimKey ||
          residualKey === this.lastPromotedResidualKey)) ||
      !shouldPromoteTrailingResidual(residual)
    ) {
      return false;
    }

    this.lastPromotedInterimKey = candidateKey;
    this.lastPromotedResidualKey = residualKey;
    this.promotedOverlapPending = true;
    this.pendingFinalParts.push(residual);
    this.ensureMaxWaitTimer();
    this.scheduleSettleTimer();
    return true;
  }

  private scheduleSettleTimer() {
    if (this.settleTimer !== null) {
      globalThis.clearTimeout(this.settleTimer);
    }
    const baseSettleMs = this.callbacks.settleMs ?? UTTERANCE_SETTLE_MS;
    const maxWaitMs = this.callbacks.maxWaitMs ?? UTTERANCE_MAX_WAIT_MS;
    // Keep 500 ms settle for complete finals; hold slightly longer only when active
    // non-filler interim speech is still trailing behind a partial final chunk.
    const settleMs = this.hasMeaningfulTrailingInterim()
      ? Math.min(
          maxWaitMs,
          Math.max(baseSettleMs, Math.min(Math.round(baseSettleMs * 1.6), baseSettleMs + 400)),
        )
      : baseSettleMs;
    this.settleTimer = globalThis.setTimeout(() => {
      this.settleTimer = null;
      this.flushBufferedUtterance({ mergeTrailingInterim: true });
    }, settleMs);
  }

  private ensureMaxWaitTimer() {
    if (this.maxWaitTimer !== null) {
      return;
    }
    const maxWaitMs = this.callbacks.maxWaitMs ?? UTTERANCE_MAX_WAIT_MS;
    this.maxWaitTimer = globalThis.setTimeout(() => {
      this.maxWaitTimer = null;
      this.flushBufferedUtterance({ mergeTrailingInterim: false });
    }, maxWaitMs);
  }

  private flushBufferedUtterance(options?: { mergeTrailingInterim?: boolean }) {
    this.clearUtteranceTimers();
    if (!this.callActive || this.pausedForTts) {
      this.pendingFinalParts = [];
      this.lastInterimNormalized = '';
      this.lastSpeechActivityAt = null;
      this.utteranceStartedAt = null;
      this.callbacks.onInterimTranscript('');
      return;
    }

    if (
      options?.mergeTrailingInterim &&
      this.pendingFinalParts.length > 0 &&
      this.lastInterimNormalized
    ) {
      const candidate = this.lastInterimNormalized;
      const residual = this.getTrailingInterimResidual(candidate);
      if (
        residual &&
        !this.isEchoCandidate(residual) &&
        shouldPromoteTrailingResidual(residual)
      ) {
        this.lastPromotedInterimKey = normalizeInterimKey(candidate);
        this.lastPromotedResidualKey = normalizeInterimKey(residual);
        this.promotedOverlapPending = true;
        this.pendingFinalParts.push(residual);
      }
    }

    const combined = this.pendingFinalParts.join(' ').replace(/\s+/g, ' ').trim();
    const endAt = this.lastSpeechActivityAt;
    this.pendingFinalParts = [];
    this.lastInterimNormalized = '';
    this.lastSpeechActivityAt = null;
    this.utteranceStartedAt = null;
    this.callbacks.onInterimTranscript('');

    if (!combined) {
      return;
    }

    this.callbacks.onFinalTranscript(combined, endAt);
  }

  private launch() {
    if (!this.callActive || this.pausedForTts) {
      return;
    }

    let created: RecognitionInstanceLike | null = null;
    created = this.callbacks.createRecognition({
      onStart: () => {
        if (this.instance !== created || !this.callActive || this.pausedForTts) {
          return;
        }
        this.lastErrorCode = null;
        // Clear stale timestamps only if no utterance is currently buffered across a restart.
        if (this.pendingFinalParts.length === 0 && !this.lastInterimNormalized) {
          this.lastSpeechActivityAt = null;
          this.utteranceStartedAt = null;
        }
        this.callbacks.onListeningChange(true);
      },
      onSpeechEnd: () => {
        if (this.instance !== created || !this.callActive || this.pausedForTts || this.thinking) {
          return;
        }
        // Ignore speech/sound end events if no speech occurred or settle window already started.
        if (this.utteranceStartedAt === null || this.pendingFinalParts.length > 0) {
          return;
        }
        const t = this.now();
        if (this.lastSpeechActivityAt === null || t >= this.lastSpeechActivityAt) {
          this.lastSpeechActivityAt = t;
        }
        this.callbacks.onSpeechEnd?.();
      },
      onInterimTranscript: (transcript, alternatives) => {
        if (this.instance !== created || !this.callActive || this.pausedForTts || this.thinking) {
          return;
        }
        const trimmed = transcript.trim();
        let displayText = transcript;
        if (this.speakingForBargeIn) {
          const cutText = matchSpeakingInterruption(trimmed, alternatives, this.activeAriaUtterance);
          if (cutText === null) {
            return;
          }
          const matchedViaAlt = interruption(trimmed, this.activeAriaUtterance) === null;
          this.bargeInSourceReply = this.activeAriaUtterance;
          this.bargeInSeedText = matchedViaAlt ? '' : cutText;
          this.stopArtifactWindowUntilMs = matchedViaAlt ? this.now() + 1200 : 0;
          this.speakingForBargeIn = false;
          this.activeAriaUtterance = '';
          this.postTtsEchoGuardText = '';
          this.postTtsEchoUntilMs = 0;
          displayText = cutText;
          (this.bargeInHandler ?? this.callbacks.onBargeIn)?.(cutText);
        } else if (
          trimmed &&
          this.now() <= this.postTtsEchoUntilMs &&
          (isPostTtsTailEcho(trimmed, this.postTtsEchoGuardText) ||
            isPostTtsNoiseOrSingleEchoToken(trimmed, this.postTtsEchoGuardText))
        ) {
          return;
        }

        const normalizedDisplay = displayText.trim();
        if (!normalizedDisplay) {
          this.lastInterimNormalized = '';
          if (this.stalledInterimTimer !== null) {
            globalThis.clearTimeout(this.stalledInterimTimer);
            this.stalledInterimTimer = null;
          }
          this.callbacks.onInterimTranscript(displayText);
          return;
        }

        if (normalizedDisplay !== this.lastInterimNormalized) {
          const normalizedKey = normalizeInterimKey(normalizedDisplay);
          if (
            this.lastPromotedInterimKey &&
            (normalizedKey === this.lastPromotedInterimKey ||
              normalizedKey === this.lastPromotedResidualKey)
          ) {
            return;
          }
          const t = this.now();
          this.lastInterimNormalized = normalizedDisplay;
          this.utteranceStartedAt ??= t;
          this.lastSpeechActivityAt = t;
          if (this.speechActivityHandler) {
            this.speechActivityHandler(false);
          } else {
            this.callbacks.onSpeechActivity?.();
          }
          if (this.pendingFinalParts.length > 0) {
            if (this.hasMeaningfulTrailingInterim()) {
              this.scheduleSettleTimer();
            }
          } else {
            this.scheduleStalledInterimTimer();
          }
        }
        this.callbacks.onInterimTranscript(displayText);
      },
      onFinalTranscript: (transcript, alternatives) => {
        if (this.instance !== created || !this.callActive || this.pausedForTts || this.thinking) {
          return;
        }
        const trimmed = transcript.trim();
        if (!trimmed && !(this.speakingForBargeIn && alternatives?.length)) {
          return;
        }
        let finalSegment = trimmed;
        if (this.speakingForBargeIn) {
          const cutText = matchSpeakingInterruption(trimmed, alternatives, this.activeAriaUtterance);
          if (cutText === null) {
            return;
          }
          const matchedViaAlt = interruption(trimmed, this.activeAriaUtterance) === null;
          this.bargeInSourceReply = '';
          this.bargeInSeedText = '';
          this.stopArtifactWindowUntilMs = matchedViaAlt ? this.now() + 1200 : 0;
          this.speakingForBargeIn = false;
          this.activeAriaUtterance = '';
          this.postTtsEchoGuardText = '';
          this.postTtsEchoUntilMs = 0;
          finalSegment = cutText;
          (this.bargeInHandler ?? this.callbacks.onBargeIn)?.(cutText);
        } else {
          if (this.bargeInSourceReply) {
            const sourceReply = this.bargeInSourceReply;
            const stripped = interruption(trimmed, sourceReply);
            this.bargeInSourceReply = '';
            this.bargeInSeedText = '';
            if (
              stripped === null &&
              (isPostTtsTailEcho(trimmed, sourceReply) ||
                isPostTtsNoiseOrSingleEchoToken(trimmed, sourceReply))
            ) {
              return;
            }
            finalSegment = stripped ?? trimmed;
          }
          if (this.now() <= this.stopArtifactWindowUntilMs) {
            // Drop residual 1-word top-1 garbled artifact (e.g. "top") when an alternative matched
            // a stop word during Speaking, while keeping digits, yes/no/haan, or multi-word speech.
            const residualTokens = tokenizeBargeInWords(finalSegment);
            const isLoneArtifact =
              residualTokens.length <= 1 &&
              !/\d/.test(finalSegment) &&
              !['yes', 'no', 'haan'].includes(residualTokens[0] ?? '');
            if (isPureStopCommand(finalSegment) || isLoneArtifact) {
              return;
            }
            this.stopArtifactWindowUntilMs = 0;
          } else if (this.now() <= this.postTtsEchoUntilMs) {
            if (
              isPostTtsTailEcho(trimmed, this.postTtsEchoGuardText) ||
              isPostTtsNoiseOrSingleEchoToken(trimmed, this.postTtsEchoGuardText)
            ) {
              return;
            }
            const acceptedTokens = tokenizeBargeInWords(finalSegment);
            if (
              acceptedTokens.length >= 2 ||
              /\d/.test(finalSegment) ||
              ['yes', 'no', 'haan', 'हाँ', 'नहीं'].includes(acceptedTokens[0] ?? '')
            ) {
              this.postTtsEchoUntilMs = 0;
              this.postTtsEchoGuardText = '';
            }
          }
        }

        if (this.stalledInterimTimer !== null) {
          globalThis.clearTimeout(this.stalledInterimTimer);
          this.stalledInterimTimer = null;
        }
        const finalKey = normalizeInterimKey(finalSegment);
        if (
          this.lastPromotedInterimKey &&
          (finalKey === this.lastPromotedInterimKey || finalKey === this.lastPromotedResidualKey)
        ) {
          this.lastPromotedInterimKey = '';
          this.lastPromotedResidualKey = '';
          this.promotedOverlapPending = false;
          this.lastInterimNormalized = '';
          this.callbacks.onInterimTranscript('');
          return;
        }

        let segmentToAppend = finalSegment;
        if (this.promotedOverlapPending && this.pendingFinalParts.length > 0) {
          segmentToAppend = extractTrailingOverlapResidual(
            this.pendingFinalParts.join(' '),
            finalSegment,
          );
          if (!segmentToAppend) {
            this.lastPromotedInterimKey = '';
            this.lastPromotedResidualKey = '';
            this.promotedOverlapPending = false;
            this.lastInterimNormalized = '';
            this.callbacks.onInterimTranscript('');
            return;
          }
        }
        this.lastPromotedInterimKey = '';
        this.lastPromotedResidualKey = '';
        this.promotedOverlapPending = false;

        const t = this.now();
        this.consecutiveRestarts = 0;
        this.lastErrorCode = null;
        this.callbacks.onMicStatus(null, false);
        if (this.speechActivityHandler) {
          this.speechActivityHandler(true);
        } else {
          this.callbacks.onSpeechActivity?.();
        }

        this.utteranceStartedAt ??= t;
        // Keep earlier changed-interim timestamp if present so we don't under-report post-speech STT delay.
        if (this.lastSpeechActivityAt === null || !this.lastInterimNormalized) {
          this.lastSpeechActivityAt = t;
        }
        this.lastInterimNormalized = '';
        this.pendingFinalParts.push(segmentToAppend);
        this.ensureMaxWaitTimer();
        this.scheduleSettleTimer();
      },
      onError: (errorCode) => {
        if (this.instance !== created) {
          return;
        }
        this.lastErrorCode = errorCode;
        if (
          errorCode === 'not-allowed' ||
          errorCode === 'service-not-allowed' ||
          errorCode === 'audio-capture' ||
          errorCode === 'language-not-supported'
        ) {
          this.callActive = false;
          this.instance = null;
          this.clearUtteranceBuffer();
          this.callbacks.onListeningChange(false);
          this.callbacks.onMicStatus(mapSpeechError(errorCode), true);
        }
      },
      onEnd: () => {
        if (this.instance !== created) {
          return;
        }
        this.instance = null;
        this.callbacks.onListeningChange(false);

        if (!this.callActive) {
          this.clearUtteranceBuffer();
          return;
        }

        // Intentional pause while Aria plays a preview or toggles mic must never consume restart attempts.
        if (this.pausedForTts) {
          return;
        }

        // Preserve interrupted words if Chrome closes recognition before emitting isFinal.
        if (this.pendingFinalParts.length === 0 && this.bargeInSeedText) {
          this.pendingFinalParts.push(this.bargeInSeedText);
          this.bargeInSeedText = '';
          this.bargeInSourceReply = '';
          this.lastInterimNormalized = '';
          this.callbacks.onInterimTranscript('');
          this.ensureMaxWaitTimer();
          this.scheduleSettleTimer();
        } else if (this.pendingFinalParts.length === 0 && this.lastInterimNormalized) {
          this.resolveOrphanedInterim();
        } else if (this.pendingFinalParts.length > 0 && this.lastInterimNormalized) {
          this.resolveTrailingInterimOnEnd();
        }

        // Clear timestamps if idle so no stale timestamp survives into a future turn.
        // Preserve pendingFinalParts and settle/maxWait timers across restarts mid-utterance.
        if (this.pendingFinalParts.length === 0 && !this.lastInterimNormalized) {
          this.lastSpeechActivityAt = null;
          this.utteranceStartedAt = null;
        }

        // Silence/aborted restarts while Aria is speaking for barge-in or thinking must not
        // exhaust the fatal restart limit across a multi-turn call.
        if (
          (this.speakingForBargeIn || this.thinking) &&
          (!this.lastErrorCode ||
            this.lastErrorCode === 'no-speech' ||
            this.lastErrorCode === 'aborted')
        ) {
          this.clearRestartTimer();
          this.restartTimer = globalThis.setTimeout(() => {
            if (this.callActive && !this.pausedForTts && !this.instance) {
              this.launch();
            }
          }, this.callbacks.restartDelayMs ?? 200);
          return;
        }

        const effectiveMaxRestarts =
          this.callbacks.maxRestarts ??
          (this.lastErrorCode === 'no-speech' ? SILENCE_RESTART_CAP : undefined);

        const decision = decideAutoRestart({
          userActive: true,
          lastErrorCode: this.lastErrorCode,
          consecutiveRestarts: this.consecutiveRestarts,
          maxRestarts: effectiveMaxRestarts,
        });

        if (decision.shouldRestart) {
          this.consecutiveRestarts = decision.nextCount;
          this.clearRestartTimer();
          this.restartTimer = globalThis.setTimeout(() => {
            if (this.callActive && !this.pausedForTts && !this.instance) {
              this.launch();
            }
          }, this.callbacks.restartDelayMs ?? 200);
        } else {
          this.callActive = false;
          this.clearUtteranceBuffer();
          const msg =
            this.lastErrorCode && this.lastErrorCode !== 'no-speech'
              ? mapSpeechError(this.lastErrorCode)
              : 'Microphone recognition paused after silence limit. Click End Call and Start Call to resume.';
          this.callbacks.onMicStatus(msg, true);
        }
      },
    });

    if (!created) {
      this.callActive = false;
      this.callbacks.onMicStatus(
        'Browser speech recognition is unavailable. Please use Google Chrome.',
        true,
      );
      return;
    }

    this.instance = created;
    try {
      created.start();
    } catch {
      this.instance = null;
      this.callbacks.onMicStatus('Could not start microphone recognition.', true);
    }
  }
}

export interface ConversationMessage {
  id: number;
  speaker: 'customer' | 'aria';
  kind?: 'greeting' | 'reply' | 'error';
  text: string;
  timestamp: string;
  model?: string;
  serverLatencyMs?: number;
  totalLatencyMs?: number;
}

export interface VoiceConversationCallbacks {
  supervisor: RecognitionSupervisor;
  getTtsDriverForText: (
    text: string,
    detectedLanguage?: SupportedReplyLanguage,
  ) => {
    driver: TtsDriver | null;
    rate: number;
    warning: string | null;
  };
  fetchImpl?: typeof fetch;
  chatTimeoutMs?: number;
  resumeDelayMs?: number;
  silenceCheckInMs?: number;
  silenceHangupMs?: number;
  maxTurnsPerCall?: number;
  maxCallDurationMs?: number;
  onAutoEndCall?: () => void;
  nowMs?: () => number;
  onStatusChange: (status: 'Listening' | 'Thinking' | 'Speaking' | 'Resuming mic' | 'Idle') => void;
  onMessagesChange: (messages: ConversationMessage[]) => void;
  onError: (error: string | null) => void;
  onWarning: (warning: string | null) => void;
  onLatencyUpdate: (info: {
    model: string;
    serverLatencyMs: number;
    totalLatencyMs: number;
    modelCalls?: number;
  }) => void;
  onSessionMetaChange?: (meta: {
    verifiedOrderId: string | null;
    toolsUsed: string[];
    handoff: HumanHandoffRecord | null;
  }) => void;
  getLocallyCancelledOrderIds?: () => string[];
  onOrderCancelled?: (orderId: string) => void;
  getVoiceSettings?: () => VoiceSettings;
  onAutoDetectLanguageChange?: (language: SupportedReplyLanguage) => void;
}

/**
 * Coordinates one full voice call: fixed greeting, turn history (<=10),
 * browser timeout, TTS watchdog, latency measurement, barge-in, and clean End Call abort.
 */
export class VoiceConversationController {
  private readonly cb: VoiceConversationCallbacks;
  private active = false;
  private voiceEnabled = true;
  private usedVoiceChannel = false;
  private usedTypedChannel = false;
  private generation = 0;
  private nextMsgId = 1;
  private history: ChatTurnPayload[] = [];
  private messages: ConversationMessage[] = [];
  private inFlightAbort: AbortController | null = null;
  private activeTts: { cancel: () => void } | null = null;
  private activePreviewTts: { cancel: () => void } | null = null;
  private previewing = false;
  private resumeTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  private silenceTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  private callDurationTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  private silenceCheckInSent = false;
  private autoEndingCall = false;
  private autoEndNotified = false;
  private endedBySilence = false;
  private customerTurnsInCall = 0;
  private callDurationExceeded = false;
  private processingTurn = false;
  private callSessionId = '';
  private sessionToken: string | null = null;
  private verifiedOrderId: string | null = null;
  private cancelledOrderId: string | null = null;
  private toolsUsedInCall: string[] = [];
  private handoff: HumanHandoffRecord | null = null;
  private serverEvents: CallServerEvent[] = [];
  private startedAtIso = '';
  private detectedLanguage: SupportedReplyLanguage = 'English';

  constructor(cb: VoiceConversationCallbacks) {
    this.cb = cb;
    this.cb.supervisor.setBargeInHandler(() => {
      this.handleBargeIn();
    });
    this.cb.supervisor.setSpeechActivityHandler((confirmedFinal) => {
      this.handleCustomerSpeechActivity(confirmedFinal);
    });
  }

  private clearSilenceTimer() {
    if (this.silenceTimer !== null) {
      globalThis.clearTimeout(this.silenceTimer);
      this.silenceTimer = null;
    }
  }

  private armSilenceTimerIfListening() {
    this.clearSilenceTimer();
    if (
      !this.active ||
      !this.voiceEnabled ||
      this.processingTurn ||
      this.activeTts !== null ||
      this.previewing ||
      this.autoEndingCall
    ) {
      return;
    }

    const myGen = this.generation;
    const delayMs = this.silenceCheckInSent
      ? (this.cb.silenceHangupMs ?? SILENCE_HANGUP_MS)
      : (this.cb.silenceCheckInMs ?? SILENCE_CHECKIN_MS);

    this.silenceTimer = globalThis.setTimeout(() => {
      this.silenceTimer = null;
      this.handleSilenceTimeout(myGen);
    }, delayMs);
  }

  private clearCallDurationTimer() {
    if (this.callDurationTimer !== null) {
      globalThis.clearTimeout(this.callDurationTimer);
      this.callDurationTimer = null;
    }
  }

  private armCallDurationTimer(myGen: number) {
    this.clearCallDurationTimer();
    const maxDurationMs = this.cb.maxCallDurationMs ?? MAX_CALL_DURATION_MS;
    if (!this.active || !this.voiceEnabled || maxDurationMs <= 0) {
      return;
    }
    this.callDurationTimer = globalThis.setTimeout(() => {
      this.callDurationTimer = null;
      if (!this.active || this.generation !== myGen || this.autoEndingCall) {
        return;
      }
      this.callDurationExceeded = true;
      if (!this.processingTurn && this.activeTts === null && !this.previewing) {
        this.triggerCallLimitEnd(myGen);
      }
    }, maxDurationMs);
  }

  private triggerCallLimitEnd(myGen: number) {
    if (!this.active || this.generation !== myGen || this.autoEndingCall) {
      return;
    }
    const liveSettings = this.cb.getVoiceSettings?.() ?? DEFAULT_VOICE_SETTINGS;
    const promptLanguage =
      liveSettings.language !== 'Auto-detect' ? liveSettings.language : this.detectedLanguage;
    this.autoEndingCall = true;
    this.clearSilenceTimer();
    const wrapUpText = getCallLimitGoodbyeText(promptLanguage);
    this.addMessage('aria', wrapUpText, { kind: 'reply' });
    this.history = capConversationHistory(
      [...this.history, { role: 'model', text: wrapUpText }],
      MAX_CLIENT_HISTORY_TURNS,
    );
    this.speakReply(myGen, wrapUpText, null, null, { endCallOnComplete: true });
  }

  private handleCustomerSpeechActivity(confirmedFinal = true) {
    if (!this.active || !this.voiceEnabled || this.autoEndingCall) {
      return;
    }
    if (confirmedFinal) {
      this.silenceCheckInSent = false;
      this.endedBySilence = false;
    }
    if (!this.processingTurn && !this.activeTts && !this.previewing) {
      this.armSilenceTimerIfListening();
    } else {
      this.clearSilenceTimer();
    }
  }

  private notifyAutoEndOnce(myGen: number) {
    if (this.autoEndNotified || !this.active || this.generation !== myGen) {
      return;
    }
    this.autoEndNotified = true;
    this.clearSilenceTimer();
    if (this.cb.onAutoEndCall) {
      this.cb.onAutoEndCall();
    } else {
      this.endSession();
    }
  }

  private handleSilenceTimeout(myGen: number) {
    if (
      !this.active ||
      this.generation !== myGen ||
      !this.voiceEnabled ||
      this.processingTurn ||
      this.activeTts !== null ||
      this.previewing ||
      this.autoEndingCall
    ) {
      return;
    }

    const liveSettings = this.cb.getVoiceSettings?.() ?? DEFAULT_VOICE_SETTINGS;
    const promptLanguage =
      liveSettings.language !== 'Auto-detect' ? liveSettings.language : this.detectedLanguage;

    if (!this.silenceCheckInSent) {
      this.silenceCheckInSent = true;
      const checkInText = getSilenceCheckInText(promptLanguage);
      this.addMessage('aria', checkInText, { kind: 'reply' });
      this.history = capConversationHistory(
        [...this.history, { role: 'model', text: checkInText }],
        MAX_CLIENT_HISTORY_TURNS,
      );
      this.speakReply(myGen, checkInText, null, null);
      return;
    }

    this.autoEndingCall = true;
    this.endedBySilence = true;
    const goodbyeText = getSilenceGoodbyeText(promptLanguage);
    this.addMessage('aria', goodbyeText, { kind: 'reply' });
    this.history = capConversationHistory(
      [...this.history, { role: 'model', text: goodbyeText }],
      MAX_CLIENT_HISTORY_TURNS,
    );
    this.speakReply(myGen, goodbyeText, null, null, { endCallOnComplete: true });
  }

  /**
   * Stops Aria's current TTS output immediately when genuine user speech interrupts
   * and puts the call back into Listening while preserving the customer's words.
   */
  handleBargeIn() {
    if (!this.active) {
      return;
    }
    this.processingTurn = false;
    this.autoEndingCall = false;
    this.silenceCheckInSent = false;
    this.endedBySilence = false;
    if (this.resumeTimer !== null) {
      globalThis.clearTimeout(this.resumeTimer);
      this.resumeTimer = null;
    }
    if (this.activeTts) {
      this.activeTts.cancel();
      this.activeTts = null;
    }
    this.cb.onStatusChange('Listening');
    this.armSilenceTimerIfListening();
  }

  isActive(): boolean {
    return this.active;
  }

  isVoiceEnabled(): boolean {
    return this.active && this.voiceEnabled;
  }

  isTextSessionActive(): boolean {
    return this.active && !this.voiceEnabled;
  }

  /**
   * Sends a customer message typed in the chat box. Works both during an active
   * voice call (shares history/tokens and speaks Aria's reply) and before a voice
   * call starts (starts a silent text session without acquiring the microphone).
   */
  async sendTypedMessage(text: string): Promise<boolean> {
    const trimmed = text.trim();
    const isSpeakingWithTts = this.active && this.voiceEnabled && this.activeTts !== null;
    if (!trimmed || this.previewing || this.inFlightAbort !== null) {
      return false;
    }
    if (this.processingTurn && !isSpeakingWithTts) {
      return false;
    }

    if (!this.active) {
      this.startSession({ voiceEnabled: false });
    } else if (isSpeakingWithTts) {
      this.handleBargeIn();
    }

    this.usedTypedChannel = true;
    await this.handleFinalTranscript(trimmed, null);
    return true;
  }

  /**
   * Plays a voice preview safely: if a call is active, pauses SpeechRecognition
   * before playing and resumes listening only after TTS finishes so the mic cannot
   * pick up preview audio. Returns false if Aria is currently handling a turn.
   */
  playVoicePreview(text: string, driver: TtsDriver, rate: number): boolean {
    if (this.active && this.processingTurn) {
      return false;
    }

    if (this.activePreviewTts) {
      this.activePreviewTts.cancel();
      this.activePreviewTts = null;
    }

    const myGen = this.generation;
    const wasVoiceCallActive = this.active && this.voiceEnabled;
    this.clearSilenceTimer();
    if (wasVoiceCallActive) {
      this.cb.supervisor.pauseForTts();
      this.cb.onStatusChange('Speaking');
    }

    this.previewing = true;
    let completed = false;
    let previewHandle: { cancel: () => void } | null = null;

    previewHandle = speakWithWatchdog({
      text,
      rate,
      driver,
      onComplete: ({ cancelled }) => {
        completed = true;
        this.previewing = false;
        if (previewHandle && this.activePreviewTts === previewHandle) {
          this.activePreviewTts = null;
        }
        if (
          wasVoiceCallActive &&
          !cancelled &&
          this.active &&
          this.generation === myGen &&
          !this.processingTurn
        ) {
          this.scheduleResume(myGen);
        }
      },
    });

    if (!completed) {
      this.activePreviewTts = previewHandle;
    }
    return true;
  }

  stopVoicePreview() {
    if (this.activePreviewTts) {
      this.activePreviewTts.cancel();
      this.activePreviewTts = null;
    }
    this.previewing = false;
  }

  getSessionToken(): string | null {
    return this.sessionToken;
  }

  getHandoff(): HumanHandoffRecord | null {
    return this.handoff;
  }

  /**
   * Exports server-derived facts, transcript, and language/settings snapshot for structured call records.
   */
  exportCallSnapshot(): CallRecordSnapshotSource {
    const liveSettings = this.cb.getVoiceSettings?.() ?? DEFAULT_VOICE_SETTINGS;
    return {
      callSessionId: this.callSessionId,
      startedAtIso: this.startedAtIso || new Date().toISOString(),
      endedAtIso: new Date().toISOString(),
      transcript: [...this.messages],
      serverEvents: [...this.serverEvents],
      verifiedOrderId: this.verifiedOrderId,
      cancelledOrderId: this.cancelledOrderId,
      toolsUsed: [...this.toolsUsedInCall],
      handoff: this.handoff,
      language: this.detectedLanguage,
      voiceSettings: liveSettings,
      endedBySilence: this.endedBySilence,
      channel: this.usedVoiceChannel
        ? this.usedTypedChannel
          ? 'voice_and_typed'
          : 'voice'
        : 'typed',
    };
  }

  /**
   * Discards the current session token and verified-order metadata (e.g. on Reset demo data).
   */
  clearSessionToken() {
    this.sessionToken = null;
    this.verifiedOrderId = null;
    this.toolsUsedInCall = [];
    this.handoff = null;
    this.cb.onSessionMetaChange?.({ verifiedOrderId: null, toolsUsed: [], handoff: null });
  }

  startSession(options?: { voiceEnabled?: boolean }) {
    this.endSession();
    this.active = true;
    this.voiceEnabled = options?.voiceEnabled !== false;
    this.usedVoiceChannel = this.voiceEnabled;
    this.usedTypedChannel = !this.voiceEnabled;
    this.generation += 1;
    const myGen = this.generation;
    this.history = [];
    this.messages = [];
    this.processingTurn = false;
    this.silenceCheckInSent = false;
    this.autoEndingCall = false;
    this.autoEndNotified = false;
    this.endedBySilence = false;
    this.customerTurnsInCall = 0;
    this.callDurationExceeded = false;
    this.clearSilenceTimer();
    this.clearCallDurationTimer();
    this.callSessionId =
      globalThis.crypto?.randomUUID?.() ??
      `call-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    this.sessionToken = null;
    this.verifiedOrderId = null;
    this.cancelledOrderId = null;
    this.toolsUsedInCall = [];
    this.handoff = null;
    this.serverEvents = [];
    this.startedAtIso = new Date().toISOString();
    this.cb.onError(null);
    this.cb.onWarning(null);
    this.cb.onMessagesChange([]);
    this.cb.onSessionMetaChange?.({ verifiedOrderId: null, toolsUsed: [], handoff: null });

    const startSettings = this.cb.getVoiceSettings?.() ?? DEFAULT_VOICE_SETTINGS;
    this.detectedLanguage =
      startSettings.language === 'Auto-detect' ? 'English' : startSettings.language;
    const greetingText = getGreetingText(startSettings.language);
    this.addMessage('aria', greetingText, { kind: 'greeting' });
    this.history.push({ role: 'model', text: greetingText });

    if (!this.voiceEnabled) {
      this.cb.onStatusChange('Idle');
      return;
    }

    // Arm supervisor paused while fixed greeting speaks, then resume listening cleanly.
    this.armCallDurationTimer(myGen);
    this.cb.supervisor.startCallListening({ startPaused: true });
    this.speakReply(myGen, greetingText, null, null);
  }

  async handleFinalTranscript(transcript: string, speechEndAt: number | null) {
    const trimmed = transcript.trim();
    if (!this.active || !trimmed || this.previewing || this.inFlightAbort !== null) {
      return;
    }

    // Stop-only utterances ("stop", "wait", "ruko", "बस", "रुको", repeats) only cancel
    // speech and resume Listening cleanly without calling Gemini or altering sessionToken.
    if (isPureStopCommand(trimmed)) {
      if (this.activeTts) {
        this.activeTts.cancel();
        this.activeTts = null;
      }
      this.processingTurn = false;
      this.silenceCheckInSent = false;
      if (this.voiceEnabled) {
        this.cb.supervisor.setThinking(false);
        if (this.cb.supervisor.isSpeakingForBargeIn()) {
          this.cb.supervisor.finishSpeakingNormally('');
        }
        this.cb.onStatusChange('Listening');
        this.armSilenceTimerIfListening();
      } else {
        this.cb.onStatusChange('Idle');
      }
      return;
    }

    if (this.processingTurn) {
      return;
    }

    const myGen = this.generation;
    const maxTurns = this.cb.maxTurnsPerCall ?? MAX_CALL_TURNS;
    if (this.customerTurnsInCall >= maxTurns || this.callDurationExceeded) {
      this.addMessage('customer', trimmed);
      this.triggerCallLimitEnd(myGen);
      return;
    }
    this.customerTurnsInCall += 1;
    const nowFn = this.cb.nowMs ?? (() => performance.now());
    const lastWordsAt = speechEndAt ?? nowFn();

    this.processingTurn = true;
    this.silenceCheckInSent = false;
    this.clearSilenceTimer();
    this.cb.onError(null);
    if (this.voiceEnabled) {
      this.cb.supervisor.setThinking(true);
    }
    this.cb.onStatusChange('Thinking');

    const recentHistory = capConversationHistory(this.history, MAX_CLIENT_HISTORY_TURNS);
    this.addMessage('customer', trimmed);

    const abortController = new AbortController();
    this.inFlightAbort = abortController;

    let outcome: ChatApiOutcome;
    const liveSettings = this.cb.getVoiceSettings?.() ?? DEFAULT_VOICE_SETTINGS;
    try {
      outcome = await requestChatReply({
        message: trimmed,
        history: recentHistory,
        callSessionId: this.callSessionId,
        sessionToken: this.sessionToken,
        locallyCancelledOrderIds: this.cb.getLocallyCancelledOrderIds?.() ?? [],
        voiceSettings: {
          tone: liveSettings.tone,
          replyLength: liveSettings.replyLength,
          language: liveSettings.language,
          customInstructions: liveSettings.customInstructions,
        },
        signal: abortController.signal,
        timeoutMs: this.cb.chatTimeoutMs,
        fetchImpl: this.cb.fetchImpl,
      });
    } catch {
      outcome = {
        ok: false,
        error: "Aria couldn't complete that reply just now. Please try speaking again.",
      };
    } finally {
      if (this.inFlightAbort === abortController) {
        this.inFlightAbort = null;
      }
    }

    if (!this.active || this.generation !== myGen) {
      this.processingTurn = false;
      return;
    }

    if (!outcome.ok) {
      this.processingTurn = false;
      if (!outcome.cancelled) {
        const errorLang = resolveReplyLanguage({
          setting: liveSettings.language,
          utterance: trimmed,
          lastDetectedLanguage: this.detectedLanguage,
        });
        this.detectedLanguage = errorLang;
        this.serverEvents.push({
          timestamp: new Date().toISOString(),
          ok: false,
          verifiedOrderId: this.verifiedOrderId,
          cancelledOrderId: this.cancelledOrderId,
          toolsUsed: [],
          handoff: null,
          detectedLanguage: errorLang,
          error: outcome.error,
        });
        this.addMessage('aria', outcome.error, { kind: 'error' });
        this.cb.onError(outcome.error);
        this.speakReply(myGen, getConnectionErrorSpeech(errorLang), null, null);
        return;
      }
      if (!this.voiceEnabled) {
        this.cb.onStatusChange('Idle');
        return;
      }
      if (this.cb.supervisor.isRecognitionRunning()) {
        this.cb.supervisor.setThinking(false);
        this.cb.onStatusChange('Listening');
        this.armSilenceTimerIfListening();
      } else {
        this.scheduleResume(myGen);
      }
      return;
    }

    if (outcome.sessionToken) {
      this.sessionToken = outcome.sessionToken;
    }
    if (outcome.verifiedOrderId !== undefined) {
      this.verifiedOrderId = outcome.verifiedOrderId;
    }
    if (outcome.toolsUsed && outcome.toolsUsed.length > 0) {
      const mergedTools = new Set([...this.toolsUsedInCall, ...outcome.toolsUsed]);
      this.toolsUsedInCall = [...mergedTools];
    }
    if (outcome.cancelledOrderId) {
      this.cancelledOrderId = outcome.cancelledOrderId;
      this.cb.onOrderCancelled?.(outcome.cancelledOrderId);
    }
    if (outcome.handoff) {
      this.handoff = outcome.handoff;
    }
    if (outcome.detectedLanguage) {
      this.detectedLanguage = outcome.detectedLanguage;
    } else {
      this.detectedLanguage = resolveReplyLanguage({
        setting: liveSettings.language,
        utterance: trimmed,
        lastDetectedLanguage: this.detectedLanguage,
      });
    }
    this.serverEvents.push({
      timestamp: new Date().toISOString(),
      ok: true,
      verifiedOrderId: outcome.verifiedOrderId ?? null,
      cancelledOrderId: outcome.cancelledOrderId ?? null,
      pendingCancelOrderId: outcome.pendingCancelOrderId ?? null,
      toolsUsed: outcome.toolsUsed ?? [],
      handoff: outcome.handoff ?? null,
      detectedLanguage: outcome.detectedLanguage ?? this.detectedLanguage,
      error: null,
    });
    this.cb.onSessionMetaChange?.({
      verifiedOrderId: this.verifiedOrderId,
      toolsUsed: this.toolsUsedInCall,
      handoff: this.handoff,
    });

    this.history = capConversationHistory(
      [
        ...recentHistory,
        { role: 'user', text: trimmed },
        { role: 'model', text: outcome.reply },
      ],
      MAX_CLIENT_HISTORY_TURNS,
    );

    const shouldCloseAfterGoodbye =
      this.voiceEnabled &&
      !outcome.pendingCancelOrderId &&
      isExplicitCustomerGoodbye(trimmed);

    if (shouldCloseAfterGoodbye) {
      this.autoEndingCall = true;
      this.clearSilenceTimer();
    }

    this.speakReply(
      myGen,
      outcome.reply,
      lastWordsAt,
      {
        model: outcome.model,
        serverLatencyMs: outcome.serverLatencyMs,
        modelCalls: outcome.modelCalls,
      },
      shouldCloseAfterGoodbye ? { endCallOnComplete: true } : undefined,
    );
  }

  endSession() {
    this.active = false;
    this.generation += 1;
    this.processingTurn = false;
    this.silenceCheckInSent = false;
    this.autoEndingCall = false;
    this.clearSilenceTimer();
    this.clearCallDurationTimer();
    this.sessionToken = null;
    this.callSessionId = '';
    this.verifiedOrderId = null;
    this.toolsUsedInCall = [];
    this.cb.onSessionMetaChange?.({
      verifiedOrderId: null,
      toolsUsed: [],
      handoff: this.handoff,
    });

    if (this.resumeTimer !== null) {
      globalThis.clearTimeout(this.resumeTimer);
      this.resumeTimer = null;
    }

    if (this.inFlightAbort) {
      this.inFlightAbort.abort('call_ended');
      this.inFlightAbort = null;
    }

    if (this.activeTts) {
      this.activeTts.cancel();
      this.activeTts = null;
    }

    this.stopVoicePreview();

    this.cb.supervisor.stopAll();
    this.cb.onStatusChange('Idle');
  }

  private addMessage(
    speaker: 'customer' | 'aria',
    text: string,
    meta?: {
      kind?: 'greeting' | 'reply' | 'error';
      model?: string;
      serverLatencyMs?: number;
      totalLatencyMs?: number;
    },
  ) {
    const entry: ConversationMessage = {
      id: this.nextMsgId++,
      speaker,
      ...(meta?.kind ? { kind: meta.kind } : {}),
      text,
      timestamp: new Date().toLocaleTimeString('en-IN', { hour12: false }),
      model: meta?.model,
      serverLatencyMs: meta?.serverLatencyMs,
      totalLatencyMs: meta?.totalLatencyMs,
    };
    this.messages = [...this.messages, entry];
    this.cb.onMessagesChange(this.messages);
  }

  private updateMessageLatency(msgId: number, totalLatencyMs: number) {
    this.messages = this.messages.map((m) =>
      m.id === msgId ? { ...m, totalLatencyMs } : m,
    );
    this.cb.onMessagesChange(this.messages);
  }

  private speakReply(
    myGen: number,
    text: string,
    lastWordsAt: number | null,
    serverMeta: { model: string; serverLatencyMs: number; modelCalls?: number } | null,
    options?: { endCallOnComplete?: boolean },
  ) {
    if (!this.active || this.generation !== myGen) {
      this.processingTurn = false;
      return;
    }

    this.clearSilenceTimer();
    const nowFn = this.cb.nowMs ?? (() => performance.now());
    const ttsPlan = this.cb.getTtsDriverForText(text, this.detectedLanguage);

    if (ttsPlan.warning) {
      this.cb.onWarning(ttsPlan.warning);
    } else {
      this.cb.onWarning(null);
    }

    const msgId = this.nextMsgId;
    if (serverMeta) {
      this.addMessage('aria', text, {
        kind: 'reply',
        model: serverMeta.model,
        serverLatencyMs: serverMeta.serverLatencyMs,
      });
    }

    if (!this.voiceEnabled) {
      this.processingTurn = false;
      if (serverMeta) {
        this.updateMessageLatency(msgId, serverMeta.serverLatencyMs);
        this.cb.onLatencyUpdate({
          model: serverMeta.model,
          serverLatencyMs: serverMeta.serverLatencyMs,
          totalLatencyMs: serverMeta.serverLatencyMs,
          modelCalls: serverMeta.modelCalls,
        });
      }
      if (options?.endCallOnComplete) {
        this.notifyAutoEndOnce(myGen);
        return;
      }
      this.cb.onStatusChange('Idle');
      return;
    }

    if (!ttsPlan.driver) {
      this.cb.supervisor.setThinking(false);
      this.processingTurn = false;
      if (options?.endCallOnComplete) {
        this.notifyAutoEndOnce(myGen);
      } else {
        this.scheduleResume(myGen);
      }
      return;
    }

    this.cb.supervisor.beginSpeaking(text);
    this.cb.onStatusChange('Speaking');

    let completed = false;
    let ttsHandle: { cancel: () => void } | null = null;
    ttsHandle = speakWithWatchdog({
      text,
      rate: ttsPlan.rate,
      driver: ttsPlan.driver,
      onFirstSound: () => {
        if (!this.active || this.generation !== myGen) {
          return;
        }
        if (lastWordsAt !== null && serverMeta) {
          const totalLatencyMs = Math.max(0, Math.round(nowFn() - lastWordsAt));
          this.updateMessageLatency(msgId, totalLatencyMs);
          this.cb.onLatencyUpdate({
            model: serverMeta.model,
            serverLatencyMs: serverMeta.serverLatencyMs,
            totalLatencyMs,
            modelCalls: serverMeta.modelCalls,
          });
        }
      },
      onComplete: ({ watchdogTriggered, cancelled }) => {
        completed = true;
        if (ttsHandle && this.activeTts === ttsHandle) {
          this.activeTts = null;
        }
        if (cancelled || !this.active || this.generation !== myGen) {
          this.processingTurn = false;
          return;
        }
        if (watchdogTriggered) {
          this.cb.onWarning(
            'Speech synthesis took too long without finishing; microphone listening resumed.',
          );
        }
        this.cb.supervisor.finishSpeakingNormally(text);
        this.processingTurn = false;
        if (options?.endCallOnComplete) {
          this.notifyAutoEndOnce(myGen);
          return;
        }
        if (this.callDurationExceeded && !this.autoEndingCall) {
          this.triggerCallLimitEnd(myGen);
          return;
        }
        if (this.cb.supervisor.isRecognitionRunning()) {
          this.cb.onStatusChange('Listening');
          const liveLang = (this.cb.getVoiceSettings?.() ?? DEFAULT_VOICE_SETTINGS).language;
          if (liveLang === 'Auto-detect') {
            this.cb.onAutoDetectLanguageChange?.(this.detectedLanguage);
          }
          this.armSilenceTimerIfListening();
        } else {
          this.scheduleResume(myGen);
        }
      },
    });

    if (!completed) {
      this.activeTts = ttsHandle;
    }
  }

  private scheduleResume(myGen: number) {
    if (this.resumeTimer !== null) {
      globalThis.clearTimeout(this.resumeTimer);
    }
    const delay = this.cb.resumeDelayMs ?? POST_TTS_RESUME_DELAY_MS;
    this.cb.onStatusChange('Resuming mic');
    this.resumeTimer = globalThis.setTimeout(() => {
      this.resumeTimer = null;
      if (!this.active || this.generation !== myGen) {
        return;
      }
      this.cb.supervisor.resumeAfterTts();
      if (this.cb.supervisor.isRecognitionRunning()) {
        this.cb.onStatusChange('Listening');
      }
      this.armSilenceTimerIfListening();
    }, delay);
  }
}
