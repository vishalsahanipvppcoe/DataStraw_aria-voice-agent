/**
 * Pure transcript-level barge-in, background-noise, and speaker-echo filtering
 * used while Aria is speaking (Chrome Web Speech API).
 *
 * Architectural note: Chrome's SpeechRecognition manages an internal black-box
 * microphone stream and does not accept MediaStream constraints (such as
 * getUserMedia echoCancellation). Filtering therefore operates on recognition
 * tokens, explicit cue words, and overlap against Aria's active utterance.
 */

export type BargeInMode = 'smart' | 'stop_words_only';

export const BARGE_IN_CUE_WORDS: ReadonlySet<string> = new Set([
  'stop',
  'wait',
  'ruko',
  'बस',
  'रुको',
]);

export const BARGE_IN_MIN_GENERAL_WORDS = 2;
export const BARGE_IN_MIN_GENERAL_CHARS = 6;
export const BARGE_IN_ECHO_OVERLAP_RATIO = 0.75;
export const BARGE_IN_BIGRAM_ECHO_RATIO = 0.6;
export const POST_TTS_ECHO_WINDOW_MS = 900;
export const POST_TTS_ECHO_OVERLAP_RATIO = 0.75;

export interface BargeInDecision {
  shouldInterrupt: boolean;
  reason:
    | 'empty'
    | 'echo_rejected'
    | 'noise_rejected'
    | 'stop_words_only_rejected'
    | 'cue_word'
    | 'multi_word_speech';
  matchedRatio: number;
  novelWordCount: number;
  wordCount: number;
}

/**
 * Splits a transcript into normalized lowercase word tokens while keeping
 * Devanagari combining marks and alphanumeric/hyphenated tokens (e.g. ord-101) intact.
 */
export function tokenizeBargeInWords(text: string): string[] {
  if (!text) {
    return [];
  }
  const tokens: string[] = [];
  for (const part of text.toLowerCase().trim().split(/\s+/)) {
    const cleaned = part.replace(/^[^\p{L}\p{N}\p{M}]+|[^\p{L}\p{N}\p{M}]+$/gu, '');
    if (cleaned.length > 0) {
      tokens.push(cleaned);
    }
  }
  return tokens;
}

function measureEchoOverlap(
  candidateTokens: readonly string[],
  ariaUtterance: string,
): { matchedCount: number; novelWordCount: number; matchedRatio: number } {
  if (candidateTokens.length === 0 || !ariaUtterance.trim()) {
    return {
      matchedCount: 0,
      novelWordCount: candidateTokens.length,
      matchedRatio: 0,
    };
  }
  const ariaWordSet = new Set(tokenizeBargeInWords(ariaUtterance));
  let matchedCount = 0;
  for (const token of candidateTokens) {
    if (ariaWordSet.has(token)) {
      matchedCount += 1;
    }
  }
  const novelWordCount = candidateTokens.length - matchedCount;
  const matchedRatio = matchedCount / candidateTokens.length;
  return { matchedCount, novelWordCount, matchedRatio };
}

function hasMatchingBigram(
  candidateTokens: readonly string[],
  ariaTokens: readonly string[],
): boolean {
  if (candidateTokens.length < 2 || ariaTokens.length < 2) {
    return false;
  }
  const ariaBigrams = new Set<string>();
  for (let i = 0; i < ariaTokens.length - 1; i++) {
    ariaBigrams.add(`${ariaTokens[i]}\0${ariaTokens[i + 1]}`);
  }
  for (let i = 0; i < candidateTokens.length - 1; i++) {
    if (ariaBigrams.has(`${candidateTokens[i]}\0${candidateTokens[i + 1]}`)) {
      return true;
    }
  }
  return false;
}

/**
 * Detects whether a transcript captured while Aria speaks is likely speaker echo
 * of Aria's active utterance rather than new customer speech.
 * Allows genuine customer speech even if it shares common words or introduces new digits/order IDs.
 */
export function isLikelyAriaEcho(
  candidateTranscript: string,
  activeAriaUtterance: string,
): { isEcho: boolean; matchedRatio: number; novelWordCount: number; wordCount: number } {
  const tokens = tokenizeBargeInWords(candidateTranscript);
  const { novelWordCount, matchedRatio } = measureEchoOverlap(tokens, activeAriaUtterance);
  if (tokens.length === 0) {
    return { isEcho: false, matchedRatio: 0, novelWordCount: 0, wordCount: 0 };
  }
  if (tokens.length === 1) {
    return {
      isEcho: novelWordCount === 0,
      matchedRatio,
      novelWordCount,
      wordCount: 1,
    };
  }
  const ariaTokens = tokenizeBargeInWords(activeAriaUtterance);
  const ariaWordSet = new Set(ariaTokens);
  const hasNovelNumericToken = tokens.some((t) => /\d/.test(t) && !ariaWordSet.has(t));
  if (hasNovelNumericToken) {
    return { isEcho: false, matchedRatio, novelWordCount, wordCount: tokens.length };
  }

  const isEcho =
    (matchedRatio >= BARGE_IN_ECHO_OVERLAP_RATIO && novelWordCount <= 1) ||
    (matchedRatio >= BARGE_IN_BIGRAM_ECHO_RATIO &&
      novelWordCount <= 1 &&
      hasMatchingBigram(tokens, ariaTokens));
  return { isEcho, matchedRatio, novelWordCount, wordCount: tokens.length };
}

/**
 * Drops multi-word speaker tail echoes arriving shortly after Aria finishes speaking,
 * while never blocking 1-word customer replies (such as "Yes", "No", or "1177").
 */
export function isPostTtsTailEcho(
  candidateTranscript: string,
  lastAriaUtterance: string,
): boolean {
  const tokens = tokenizeBargeInWords(candidateTranscript);
  if (tokens.length < 2) {
    return false;
  }
  const { novelWordCount, matchedRatio } = measureEchoOverlap(tokens, lastAriaUtterance);
  return matchedRatio >= POST_TTS_ECHO_OVERLAP_RATIO && novelWordCount <= 1;
}

/**
 * Evaluates whether a recognized transcript during Aria's TTS playback should
 * interrupt Aria and preserve the customer's words for the next turn.
 */
export function evaluateBargeInCandidate(
  candidateTranscript: string,
  activeAriaUtterance: string,
  mode: BargeInMode = 'smart',
): BargeInDecision {
  const tokens = tokenizeBargeInWords(candidateTranscript);
  const echo = isLikelyAriaEcho(candidateTranscript, activeAriaUtterance);

  if (tokens.length === 0) {
    return {
      shouldInterrupt: false,
      reason: 'empty',
      matchedRatio: 0,
      novelWordCount: 0,
      wordCount: 0,
    };
  }

  // Cue words undergo the echo check too ("hello" and "aria" are excluded from cues).
  if (echo.isEcho) {
    return {
      shouldInterrupt: false,
      reason: 'echo_rejected',
      matchedRatio: echo.matchedRatio,
      novelWordCount: echo.novelWordCount,
      wordCount: tokens.length,
    };
  }

  if (tokens.some((token) => BARGE_IN_CUE_WORDS.has(token))) {
    return {
      shouldInterrupt: true,
      reason: 'cue_word',
      matchedRatio: echo.matchedRatio,
      novelWordCount: echo.novelWordCount,
      wordCount: tokens.length,
    };
  }

  if (mode === 'stop_words_only') {
    return {
      shouldInterrupt: false,
      reason: 'stop_words_only_rejected',
      matchedRatio: echo.matchedRatio,
      novelWordCount: echo.novelWordCount,
      wordCount: tokens.length,
    };
  }

  const nonSpaceChars = tokens.join('').length;
  if (tokens.length >= BARGE_IN_MIN_GENERAL_WORDS && nonSpaceChars >= BARGE_IN_MIN_GENERAL_CHARS) {
    return {
      shouldInterrupt: true,
      reason: 'multi_word_speech',
      matchedRatio: echo.matchedRatio,
      novelWordCount: echo.novelWordCount,
      wordCount: tokens.length,
    };
  }

  return {
    shouldInterrupt: false,
    reason: 'noise_rejected',
    matchedRatio: echo.matchedRatio,
    novelWordCount: echo.novelWordCount,
    wordCount: tokens.length,
  };
}
