/**
 * Transcript-level barge-in and post-speech tail-echo filtering for Chrome Web Speech API.
 *
 * Core idea: strip Aria's echoed phrases/leading echo using stem-normalized matching first,
 * then treat explicit interruption cues or >= 3 substantive residual words (with noise guards)
 * as an intentional interruption while preserving all following customer words.
 */

export const POST_TTS_ECHO_WINDOW_MS = 900;
export const POST_TTS_ECHO_OVERLAP_RATIO = 0.7;

const STOP_WORDS = new Set([
  'stop',
  'wait',
  'ruko',
  'bas',
  'रुको',
  'रुकिए',
  'बस',
]);

const PURE_STOP_WORDS = new Set([
  'stop',
  'wait',
  'ruko',
  'बस',
  'रुको',
]);

function isStopToken(word: string): boolean {
  return STOP_WORDS.has(word) || STOP_WORDS.has(normalizeEchoStem(word));
}

function isPureStopToken(word: string): boolean {
  return PURE_STOP_WORDS.has(word) || PURE_STOP_WORDS.has(normalizeEchoStem(word));
}

/**
 * Returns true when an utterance is composed strictly of stop words
 * ("stop", "stopped", "please stop", "wait", "ruko", "बस", "रुको", including repeats),
 * so TTS cancels and Listening resumes without calling Gemini or generating a reply.
 */
export function isPureStopCommand(text: string): boolean {
  const tokens = tokenizeBargeInWords(text);
  return (
    tokens.length > 0 &&
    tokens.some(isPureStopToken) &&
    tokens.every((w) => isPureStopToken(w) || w === 'please')
  );
}

const EXPLICIT_TWO_WORD_PHRASES = new Set([
  'please\0stop',
  'wait\0now',
  'hold\0on',
  'excuse\0me',
]);

const HESITATION_NOISE_WORDS = new Set([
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

export function tokenizeBargeInWords(text: string): string[] {
  return text.toLowerCase().replace(/<[^>]*>/g, ' ').match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
}

/**
 * Normalizes common English word endings so inflected echo forms like
 * "stopped" vs "stop" and "orders" vs "order" compare reliably.
 */
export function normalizeEchoStem(word: string): string {
  if (word.length <= 3) {
    return word;
  }
  const stemmed = word
    .replace(/([bcdfgjklmnpqrstvwxz])\1(?:ed|ing)$/u, '$1')
    .replace(/(?:ed|ing|es)$/u, '');
  if (stemmed.length >= 4 && !/(?:ss|is|us|as)$/u.test(stemmed)) {
    return stemmed.replace(/s$/u, '');
  }
  return stemmed;
}

function findEchoMask(heardTokens: readonly string[], ariaTokens: readonly string[]): boolean[] {
  const mask = heardTokens.map(() => false);
  if (heardTokens.length === 0 || ariaTokens.length === 0) {
    return mask;
  }

  const heardStems = heardTokens.map(normalizeEchoStem);
  const ariaStems = ariaTokens.map(normalizeEchoStem);
  const ariaStemSet = new Set(ariaStems);
  const ariaBigrams = new Set<string>();
  for (let i = 0; i < ariaStems.length - 1; i += 1) {
    ariaBigrams.add(`${ariaStems[i]}\0${ariaStems[i + 1]}`);
  }

  // Mark contiguous 2+ word sequences spoken by Aria anywhere in the transcript.
  for (let i = 0; i < heardStems.length - 1; i += 1) {
    if (ariaBigrams.has(`${heardStems[i]}\0${heardStems[i + 1]}`)) {
      mask[i] = true;
      mask[i + 1] = true;
    }
  }

  // Mark leading single echoed tokens before the customer's first fresh word.
  for (let i = 0; i < heardStems.length; i += 1) {
    if (ariaStemSet.has(heardStems[i])) {
      mask[i] = true;
    } else {
      break;
    }
  }

  return mask;
}

function hasExplicitTwoWordCue(tokens: readonly string[]): boolean {
  for (let i = 0; i < tokens.length - 1; i += 1) {
    if (EXPLICIT_TWO_WORD_PHRASES.has(`${tokens[i]}\0${tokens[i + 1]}`)) {
      return true;
    }
  }
  return false;
}

/**
 * Removes Aria's echoed words from `heard` while Aria is speaking (`reply` = full
 * current reply), returning the residual customer words in original order or `null`.
 */
export function interruption(heard: string, reply: string): string | null {
  const all = tokenizeBargeInWords(heard);
  if (all.length === 0) {
    return null;
  }

  const ariaTokens = tokenizeBargeInWords(reply);
  const echoMask = findEchoMask(all, ariaTokens);

  const firstFreshIdx = all.findIndex((_w, idx) => !echoMask[idx]);
  if (firstFreshIdx === -1) {
    return null;
  }

  // Collect residual customer words in order while dropping echoed phrases/leading echo.
  const residual: string[] = [];
  for (let i = 0; i < all.length; i += 1) {
    if (!echoMask[i]) {
      residual.push(all[i]);
    }
  }

  if (residual.length === 0) {
    return null;
  }

  const hasCue =
    residual.some(isStopToken) || hasExplicitTwoWordCue(residual);
  if (hasCue) {
    return residual.join(' ');
  }

  // Noise & false-positive safeguard for non-cue speech: ignore filler noise and require >= 3 substantive words.
  const substantive = residual.filter(
    (w) => !HESITATION_NOISE_WORDS.has(w) && w !== 'hello' && w !== 'aria',
  );
  const nonSpaceChars = substantive.join('').length;
  if (substantive.length >= 3 && nonSpaceChars >= 10) {
    return residual.join(' ');
  }

  return null;
}

/**
 * Evaluates top-1 transcript first while Aria is speaking; only checks alternatives
 * 2 and 3 (strictly during TTS playback) for explicit pure-stop matches so Chrome
 * misrecognitions like top-1 "top" + alt-2 "stop" still interrupt cleanly without
 * ever letting alternatives affect normal turns, verification, or confirmations.
 */
export function matchSpeakingInterruption(
  topTranscript: string,
  alternatives: readonly string[] | undefined,
  reply: string,
): string | null {
  const primaryMatch = interruption(topTranscript, reply);
  if (primaryMatch !== null) {
    return primaryMatch;
  }
  if (!alternatives || alternatives.length === 0) {
    return null;
  }
  for (const alt of alternatives.slice(0, 2)) {
    const altCut = interruption(alt, reply);
    if (altCut !== null && isPureStopCommand(altCut)) {
      return altCut;
    }
  }
  return null;
}

/**
 * Short post-speech echo guard after Aria finishes speaking normally.
 * Drops multi-word trailing echo fragments (including inflected forms & tags like </S>)
 * while never dropping "yes", "no", or digits.
 */
export function isPostTtsTailEcho(
  candidateTranscript: string,
  lastAriaUtterance: string,
): boolean {
  const tokens = tokenizeBargeInWords(candidateTranscript);
  if (tokens.length < 2) {
    return false;
  }
  if (tokens.some((t) => t === 'yes' || t === 'no' || /\d/.test(t))) {
    return false;
  }

  const ariaTokens = tokenizeBargeInWords(lastAriaUtterance);
  if (ariaTokens.length === 0) {
    return false;
  }
  const ariaSet = new Set(ariaTokens);
  const ariaStems = new Set(ariaTokens.map(normalizeEchoStem));

  let matchedCount = 0;
  for (const token of tokens) {
    if (ariaSet.has(token) || ariaStems.has(normalizeEchoStem(token))) {
      matchedCount += 1;
    }
  }
  const novelCount = tokens.length - matchedCount;
  const matchedRatio = matchedCount / tokens.length;
  return matchedRatio >= POST_TTS_ECHO_OVERLAP_RATIO && novelCount <= 1;
}
