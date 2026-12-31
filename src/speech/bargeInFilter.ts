/**
 * Transcript-level barge-in and post-speech tail-echo filtering for Chrome Web Speech API.
 *
 * Core idea: strip Aria's echoed phrases/leading echo using stem-normalized matching first,
 * then treat explicit interruption cues or >= 3 substantive residual words (with noise guards)
 * as an intentional interruption while preserving all following customer words.
 */

export const POST_TTS_ECHO_WINDOW_MS = 4000;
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

const CUSTOMER_DOMAIN_INTENT_WORDS = new Set([
  'order',
  'ord',
  'cancel',
  'return',
  'refund',
  'damage',
  'damaged',
  'broken',
  'shipping',
  'delivery',
  'tracking',
  'track',
  'cod',
  'human',
  'agent',
  'discount',
  'offer',
  'price',
  'product',
  'serum',
  'sunscreen',
  'cream',
  'toner',
  'wash',
  'check',
  'status',
]);

const CUSTOMER_INTENT_OR_QUESTION_WORDS = new Set([
  ...CUSTOMER_DOMAIN_INTENT_WORDS,
  'what',
  'where',
  'when',
  'why',
  'how',
  'which',
  'can',
  'could',
  'please',
  'kya',
  'kab',
  'kahan',
  'kaise',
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

const DEVANAGARI_CHAR_RE = /[\u0900-\u097F]/u;

const DEVANAGARI_CONSONANT_ASCII: Record<string, string> = {
  क: 'k', ख: 'k', ग: 'g', घ: 'g', ङ: 'n',
  च: 'c', छ: 'c', ज: 'j', झ: 'j', ञ: 'n',
  ट: 't', ठ: 't', ड: 'd', ढ: 'd', ण: 'n',
  त: 't', थ: 't', द: 'd', ध: 'd', न: 'n',
  प: 'p', फ: 'p', ब: 'b', भ: 'b', म: 'm',
  य: 'y', र: 'r', ल: 'l', व: 'v',
  श: 's', ष: 's', स: 's', ह: 'h',
};

const DEVANAGARI_VOWEL_ASCII: Record<string, string> = {
  अ: 'a', आ: 'a', ऑ: 'o', इ: 'i', ई: 'i', उ: 'u', ऊ: 'u',
  ए: 'e', ऐ: 'e', ओ: 'o', औ: 'o', ऋ: 'r',
  'ा': 'a', 'ॉ': 'o', 'ि': 'i', 'ी': 'i', 'ु': 'u', 'ू': 'u',
  'े': 'e', 'ै': 'e', 'ो': 'o', 'ौ': 'o', 'ृ': 'r',
};

const DEVANAGARI_VOWEL_MARKS = 'ाॉिीुूेैोौृ';
const DEVANAGARI_HALANT = '्';

function transliterateWordForEcho(word: string): string {
  const chars = [...word.replace(/\u093C/g, '')];
  return chars
    .map((ch, idx) => {
      if (ch === '\u0902' || ch === '\u0901') {
        return 'n';
      }
      const consonant = DEVANAGARI_CONSONANT_ASCII[ch];
      if (consonant) {
        const next = chars[idx + 1];
        const hasVowelOrStop =
          next === undefined || next === DEVANAGARI_HALANT || DEVANAGARI_VOWEL_MARKS.includes(next);
        const keepInherentSchwa = idx === 0 || idx === chars.length - 2;
        return hasVowelOrStop || !keepInherentSchwa ? consonant : `${consonant}a`;
      }
      if (ch === DEVANAGARI_HALANT) {
        return '';
      }
      return DEVANAGARI_VOWEL_ASCII[ch] ?? ch;
    })
    .join('');
}

function boundedEditDistanceOne(a: string, b: string): boolean {
  if (a === b) {
    return true;
  }
  if (Math.abs(a.length - b.length) > 1) {
    return false;
  }
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i += 1;
      j += 1;
    } else {
      edits += 1;
      if (edits > 1) {
        return false;
      }
      if (a.length > b.length) {
        i += 1;
      } else if (b.length > a.length) {
        j += 1;
      } else {
        i += 1;
        j += 1;
      }
    }
  }
  if (i < a.length || j < b.length) {
    edits += 1;
  }
  return edits <= 1;
}

/**
 * Coarse phonetic key strictly used for cross-script (Devanagari <-> Latin) echo comparisons.
 * Never applied to short tokens, digits, yes/no/haan, or stop words.
 */
function toCrossScriptPhoneticKey(word: string): string {
  const isDevanagari = DEVANAGARI_CHAR_RE.test(word);
  const rawBase = isDevanagari ? transliterateWordForEcho(word) : word.toLowerCase();
  const base = !isDevanagari && rawBase.length >= 4 ? rawBase.replace(/e$/u, '') : rawBase;
  return base
    .replace(/(?:ph|f)/g, 'p')
    .replace(/(?:sh|ch|ck)/g, (m) => (m === 'ck' ? 'k' : 'c'))
    .replace(/([mn])(?=[bp])/g, 'n')
    .replace(/([bcdfgjklmnpqrstvwxyz])h/g, '$1')
    .replace(/oo|ou|au|ow|o/g, 'u')
    .replace(/ee|ea|ie|ei|ai|ey|e|i/g, 'a')
    .replace(/w/g, 'v')
    .replace(/z/g, 'j')
    .replace(/q/g, 'k')
    .replace(/x/g, 'ks')
    .replace(/(.)\1+/g, '$1');
}

function isProtectedFromPhoneticEcho(token: string): boolean {
  const minRawLen = DEVANAGARI_CHAR_RE.test(token) ? 2 : 3;
  return (
    token.length < minRawLen ||
    /\d/.test(token) ||
    isStopToken(token) ||
    token === 'yes' ||
    token === 'no' ||
    token === 'haan' ||
    token === 'हाँ' ||
    token === 'नहीं'
  );
}

function crossScriptEchoMatch(
  heardToken: string,
  ariaSet: ReadonlySet<string>,
  ariaStems: ReadonlySet<string>,
  ariaPhonetics: ReadonlySet<string>,
): boolean {
  if (ariaSet.has(heardToken) || ariaStems.has(normalizeEchoStem(heardToken))) {
    return true;
  }
  if (!DEVANAGARI_CHAR_RE.test(heardToken) || isProtectedFromPhoneticEcho(heardToken)) {
    return false;
  }
  const key = toCrossScriptPhoneticKey(heardToken);
  if (key.length < 3) {
    return false;
  }
  if (ariaPhonetics.has(key)) {
    return true;
  }
  if (key.length >= 5) {
    for (const candidateKey of ariaPhonetics) {
      if (candidateKey.length >= 5 && boundedEditDistanceOne(key, candidateKey)) {
        return true;
      }
    }
  }
  return false;
}

function buildAriaPhoneticSet(ariaTokens: readonly string[]): Set<string> {
  const set = new Set<string>();
  for (const token of ariaTokens) {
    if (!isProtectedFromPhoneticEcho(token)) {
      const key = toCrossScriptPhoneticKey(token);
      if (key.length >= 3) {
        set.add(key);
      }
    }
  }
  return set;
}

function findEchoMask(heardTokens: readonly string[], ariaTokens: readonly string[]): boolean[] {
  const mask = heardTokens.map(() => false);
  if (heardTokens.length === 0 || ariaTokens.length === 0) {
    return mask;
  }

  const heardStems = heardTokens.map(normalizeEchoStem);
  const ariaStems = ariaTokens.map(normalizeEchoStem);
  const ariaSet = new Set(ariaTokens);
  const ariaStemSet = new Set(ariaStems);
  const ariaPhonetics = buildAriaPhoneticSet(ariaTokens);
  const ariaBigrams = new Set<string>();
  const ariaPhoneticBigrams = new Set<string>();
  for (let i = 0; i < ariaStems.length - 1; i += 1) {
    ariaBigrams.add(`${ariaStems[i]}\0${ariaStems[i + 1]}`);
    const p1 = toCrossScriptPhoneticKey(ariaTokens[i]);
    const p2 = toCrossScriptPhoneticKey(ariaTokens[i + 1]);
    if (p1 && p2) {
      ariaPhoneticBigrams.add(`${p1}\0${p2}`);
    }
  }

  // Mark contiguous 2+ word sequences spoken by Aria anywhere in the transcript.
  for (let i = 0; i < heardStems.length - 1; i += 1) {
    if (ariaBigrams.has(`${heardStems[i]}\0${heardStems[i + 1]}`)) {
      mask[i] = true;
      mask[i + 1] = true;
      continue;
    }
    const h1 = heardTokens[i];
    const h2 = heardTokens[i + 1];
    if (
      (DEVANAGARI_CHAR_RE.test(h1) || DEVANAGARI_CHAR_RE.test(h2)) &&
      !isProtectedFromPhoneticEcho(h1) &&
      !isProtectedFromPhoneticEcho(h2)
    ) {
      const kp1 = toCrossScriptPhoneticKey(h1);
      const kp2 = toCrossScriptPhoneticKey(h2);
      if (kp1 && kp2 && ariaPhoneticBigrams.has(`${kp1}\0${kp2}`)) {
        mask[i] = true;
        mask[i + 1] = true;
      }
    }
  }

  // Mark leading single echoed tokens before the customer's first fresh word.
  for (let i = 0; i < heardStems.length; i += 1) {
    if (crossScriptEchoMatch(heardTokens[i], ariaSet, ariaStemSet, ariaPhonetics)) {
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

  // Noise & false-positive safeguard for non-cue speech: ignore filler noise and require >= 3 substantive words,
  // while rejecting near-echo transcripts caused when a misheard word breaks contiguous bigrams.
  const ariaSet = new Set(ariaTokens);
  const ariaStemSet = new Set(ariaTokens.map(normalizeEchoStem));
  const ariaPhonetics = buildAriaPhoneticSet(ariaTokens);
  const substantive = residual.filter(
    (w) => !HESITATION_NOISE_WORDS.has(w) && w !== 'hello' && w !== 'aria',
  );
  const novelSubstantive = substantive.filter(
    (w) => !crossScriptEchoMatch(w, ariaSet, ariaStemSet, ariaPhonetics),
  );
  const nonSpaceChars = substantive.join('').length;
  const hasIntentWord = substantive.some((w) => CUSTOMER_INTENT_OR_QUESTION_WORDS.has(w));
  if (
    substantive.length >= 3 &&
    nonSpaceChars >= 10 &&
    !isPostTtsTailEcho(heard, reply) &&
    (novelSubstantive.length >= 3 || (novelSubstantive.length >= 2 && hasIntentWord))
  ) {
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
 * True for a single hesitation or Aria-echo interim token during the post-TTS guard window
 * (excluding "yes", "no", "haan", digits, and stop cues) so stray echo fragments do not
 * prematurely reset the silence timer before the finalized phrase arrives.
 */
export function isPostTtsNoiseOrSingleEchoToken(
  candidateTranscript: string,
  lastAriaUtterance: string,
): boolean {
  const tokens = tokenizeBargeInWords(candidateTranscript);
  if (tokens.length !== 1) {
    return false;
  }
  const token = tokens[0];
  if (
    token === 'yes' ||
    token === 'no' ||
    token === 'haan' ||
    token === 'हाँ' ||
    token === 'नहीं' ||
    /\d/.test(token) ||
    isPureStopToken(token) ||
    CUSTOMER_INTENT_OR_QUESTION_WORDS.has(token)
  ) {
    return false;
  }
  if (HESITATION_NOISE_WORDS.has(token)) {
    return true;
  }
  const ariaStems = new Set(tokenizeBargeInWords(lastAriaUtterance).map(normalizeEchoStem));
  return ariaStems.has(normalizeEchoStem(token));
}

/**
 * Short post-speech echo guard after Aria finishes speaking normally.
 * Drops multi-word trailing echo fragments (including inflected forms, </S> tags,
 * and 1–2 misheard words over laptop speakers) while never dropping "yes", "no",
 * "haan", digits, stop cues, or genuine customer questions.
 */
export function isPostTtsTailEcho(
  candidateTranscript: string,
  lastAriaUtterance: string,
): boolean {
  const tokens = tokenizeBargeInWords(candidateTranscript);
  if (tokens.length < 2) {
    return false;
  }
  const hasDigits = tokens.some((t) => /\d/.test(t));
  if (
    isPureStopCommand(candidateTranscript) ||
    tokens.some((t) => t === 'yes' || t === 'no' || t === 'haan' || t === 'हाँ' || t === 'नहीं') ||
    (hasDigits && tokens.length <= 5)
  ) {
    return false;
  }

  const ariaTokens = tokenizeBargeInWords(lastAriaUtterance);
  if (ariaTokens.length === 0) {
    return false;
  }
  const ariaSet = new Set(ariaTokens);
  const ariaStems = new Set(ariaTokens.map(normalizeEchoStem));
  const ariaPhonetics = buildAriaPhoneticSet(ariaTokens);

  let matchedCount = 0;
  let longestMatchedLen = 0;
  const novelTokens: string[] = [];
  for (const token of tokens) {
    if (crossScriptEchoMatch(token, ariaSet, ariaStems, ariaPhonetics)) {
      matchedCount += 1;
      if (token.length > longestMatchedLen) {
        longestMatchedLen = token.length;
      }
    } else {
      novelTokens.push(token);
    }
  }
  const novelCount = novelTokens.length;
  const matchedRatio = matchedCount / tokens.length;
  const hasDomainIntentInNovel = novelTokens.some(
    (t) => isStopToken(t) || CUSTOMER_DOMAIN_INTENT_WORDS.has(t),
  );

  // Even if Aria's spoken numbers (e.g. "6 PM" -> "6:00 p.m.") introduce digits,
  // long sentences whose words heavily match Aria with zero new domain intent are speaker echo.
  if (hasDigits) {
    return tokens.length >= 8 && matchedRatio >= 0.65 && !hasDomainIntentInNovel;
  }

  if (matchedRatio >= POST_TTS_ECHO_OVERLAP_RATIO && novelCount <= 1) {
    return true;
  }

  // Catch long speaker echoes with up to ~25% (or <= 3) misheard words across Aria's phrasing.
  if (
    tokens.length >= 10 &&
    matchedRatio >= 0.72 &&
    novelCount <= Math.max(3, Math.floor(tokens.length * 0.25)) &&
    !hasDomainIntentInNovel
  ) {
    return true;
  }

  // Catch slightly garbled speaker echo (up to 2 misheard non-domain words) containing
  // a distinctive Aria word (len >= 6) with zero customer question/intent terms in novel tokens.
  const hasCustomerIntentInNovel = novelTokens.some((t) =>
    CUSTOMER_INTENT_OR_QUESTION_WORDS.has(t),
  );
  return (
    tokens.length >= 4 &&
    matchedCount >= 2 &&
    longestMatchedLen >= 6 &&
    matchedRatio >= 0.5 &&
    novelCount <= 2 &&
    !hasCustomerIntentInNovel
  );
}
