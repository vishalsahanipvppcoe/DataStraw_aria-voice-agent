/**
 * Transcript-level barge-in and post-speech tail-echo filtering for Chrome Web Speech API.
 *
 * Core idea: strip words Aria is currently saying from what the microphone heard,
 * then treat any stop word or 3+ remaining fresh words as an intentional interruption.
 */

export const POST_TTS_ECHO_WINDOW_MS = 900;
export const POST_TTS_ECHO_OVERLAP_RATIO = 0.7;

const BARGE_IN_STOP_WORDS = new Set([
  'stop',
  'wait',
  'ruko',
  'bas',
  'रुको',
  'रुकिए',
  'बस',
]);

export function tokenizeBargeInWords(text: string): string[] {
  return text.toLowerCase().replace(/<[^>]*>/g, ' ').match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
}

/**
 * Removes words present in Aria's current full reply (`reply`) from `heard`,
 * returning the interrupting customer phrase starting at the first fresh word,
 * or `null` if heard speech is only echo/noise.
 */
export function interruption(heard: string, reply: string): string | null {
  const stop = BARGE_IN_STOP_WORDS;
  const words = (s: string): string[] =>
    s.toLowerCase().replace(/<[^>]*>/g, ' ').match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  const said = new Set(words(reply));
  const all = words(heard);
  const fresh = all.filter((w) => !said.has(w));
  const hit = fresh.some((w) => stop.has(w)) || fresh.length >= 3;
  return hit ? all.slice(all.findIndex((w) => !said.has(w))).join(' ') : null;
}

function normalizeTailStem(word: string): string {
  if (word.length <= 4) {
    return word;
  }
  return word
    .replace(/([bcdfgjklmnpqrstvwxz])\1(?:ed|ing)$/u, '$1')
    .replace(/(?:ed|ing|es|s)$/u, '');
}

/**
 * Short post-speech echo guard after Aria finishes speaking normally.
 * Drops multi-word trailing echo fragments of Aria's just-finished reply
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
  const ariaStems = new Set(ariaTokens.map(normalizeTailStem));

  let matchedCount = 0;
  for (const token of tokens) {
    if (ariaSet.has(token) || ariaStems.has(normalizeTailStem(token))) {
      matchedCount += 1;
    }
  }
  const novelCount = tokens.length - matchedCount;
  const matchedRatio = matchedCount / tokens.length;
  return matchedRatio >= POST_TTS_ECHO_OVERLAP_RATIO && novelCount <= 1;
}
