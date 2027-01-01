export interface ParsedOrderIdResult {
  orderId: string | null;
  needsReadBack: boolean;
  source: 'exact' | 'spoken' | 'none';
}

export interface ParsedPhoneLast4Result {
  digits: string | null;
  needsReadBack: boolean;
  usedHomophoneCorrection: boolean;
}

const SINGLE_DIGIT_WORDS: Record<string, string> = {
  zero: '0',
  oh: '0',
  o: '0',
  one: '1',
  two: '2',
  three: '3',
  four: '4',
  five: '5',
  six: '6',
  seven: '7',
  eight: '8',
  nine: '9',
  // Devanagari Hindi number words
  'शून्य': '0',
  'जीरो': '0',
  'ज़िरो': '0',
  'एक': '1',
  'दो': '2',
  'तीन': '3',
  'चार': '4',
  'पाँच': '5',
  'पांच': '5',
  'छह': '6',
  'छः': '6',
  'छे': '6',
  'सात': '7',
  'आठ': '8',
  'नौ': '9',
  // Romanized Hindi / Hinglish
  shunya: '0',
  ek: '1',
  teen: '3',
  chaar: '4',
  char: '4',
  paanch: '5',
  panch: '5',
  chhah: '6',
  chhe: '6',
  saat: '7',
  aath: '8',
  nau: '9',
};

const HOMOPHONE_DIGITS: Record<string, string> = {
  // Chrome hi-IN STT frequently transcribes "सात" (7) as "साथ" inside digit sequences
  'साथ': '7',
};

const DEVANAGARI_DIGITS: Record<string, string> = {
  '०': '0',
  '१': '1',
  '२': '2',
  '३': '3',
  '४': '4',
  '५': '5',
  '६': '6',
  '७': '7',
  '८': '8',
  '९': '9',
};

export function replaceDevanagariDigits(text: string): string {
  return text.replace(/[०-९]/g, (ch) => DEVANAGARI_DIGITS[ch] ?? ch);
}

/**
 * Converts spoken digit tokens (including "double", "triple", Devanagari digits,
 * English/Hindi number words, and known Chrome Hindi homophones) into digit strings.
 */
function tokenizeSpokenDigits(rawText: string): {
  digitStream: string;
  usedSpokenWords: boolean;
  usedHomophoneCorrection: boolean;
} {
  const normalized = replaceDevanagariDigits(rawText).toLowerCase();
  const tokens = normalized
    .replace(/[-_,./!?।]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean);

  let digitStream = '';
  let usedSpokenWords = false;
  let usedHomophoneCorrection = false;
  let repeatCount = 1;

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];

    if (token === 'double' || token === 'डबल') {
      repeatCount = 2;
      usedSpokenWords = true;
      continue;
    }
    if (token === 'triple' || token === 'ट्रिपल') {
      repeatCount = 3;
      usedSpokenWords = true;
      continue;
    }

    if (/^\d+$/.test(token)) {
      if (repeatCount > 1) {
        // Handles Chrome STT output like "double 177" -> "1177"
        const firstDigit = token[0];
        digitStream += firstDigit.repeat(repeatCount) + token.slice(1);
        repeatCount = 1;
      } else {
        digitStream += token;
      }
      continue;
    }

    const mapped = SINGLE_DIGIT_WORDS[token];
    if (mapped !== undefined) {
      digitStream += mapped.repeat(repeatCount);
      repeatCount = 1;
      usedSpokenWords = true;
      continue;
    }

    const homophone = HOMOPHONE_DIGITS[token];
    if (homophone !== undefined) {
      // Only treat "साथ" as 7 when adjacent to other digit/number tokens
      const prevIsDigit = i > 0 && isDigitLikeToken(tokens[i - 1]);
      const nextIsDigit = i + 1 < tokens.length && isDigitLikeToken(tokens[i + 1]);
      if (prevIsDigit || nextIsDigit || repeatCount > 1) {
        digitStream += homophone.repeat(repeatCount);
        repeatCount = 1;
        usedSpokenWords = true;
        usedHomophoneCorrection = true;
        continue;
      }
    }

    repeatCount = 1;
    digitStream += ' ';
  }

  return { digitStream, usedSpokenWords, usedHomophoneCorrection };
}

function isDigitLikeToken(token: string): boolean {
  return (
    /^\d+$/.test(token) ||
    token in SINGLE_DIGIT_WORDS ||
    token in HOMOPHONE_DIGITS ||
    token === 'double' ||
    token === 'triple' ||
    token === 'डबल' ||
    token === 'ट्रिपल'
  );
}

/**
 * Normalizes order IDs from text or spoken English/Hindi phrases.
 * Handles "ORD-103", "o r d103", "order one zero three", "ऑर्डर एक शून्य तीन", etc.
 */
export function parseOrderId(rawInput: string): ParsedOrderIdResult {
  const asciiDigits = replaceDevanagariDigits(rawInput);

  // Direct match for ORD-103 / ORD 103 / o r d103
  const directMatch = asciiDigits.match(/\b(?:o\s*r\s*d)[-\s]*(\d{3})\b/i);
  if (directMatch) {
    const cleanPrefix = directMatch[0].toUpperCase().replace(/\s+/g, '');
    const isExact = /^ORD-\d{3}$/.test(directMatch[0].trim().toUpperCase());
    return {
      orderId: `ORD-${directMatch[1]}`,
      needsReadBack: !isExact || cleanPrefix !== directMatch[0].trim().toUpperCase(),
      source: isExact ? 'exact' : 'spoken',
    };
  }

  // Spoken order ID after "order" / "ऑर्डर" or standalone 3-digit number
  const { digitStream, usedSpokenWords } = tokenizeSpokenDigits(asciiDigits);
  const runs = digitStream.match(/\d{3}/g) ?? [];

  if (runs.length > 0) {
    const hasOrderCue = /\b(?:order|ord)\b|ऑर्डर|आर्डर/i.test(asciiDigits);
    const trimmed = asciiDigits.trim();
    const isBareCode = /^\d{3}$/.test(trimmed) || usedSpokenWords;
    if (hasOrderCue || isBareCode) {
      return {
        orderId: `ORD-${runs[0]}`,
        needsReadBack: true,
        source: 'spoken',
      };
    }
  }

  return { orderId: null, needsReadBack: false, source: 'none' };
}

/**
 * Normalizes last 4 phone digits from text or spoken English/Hindi phrases.
 * Handles "1177", "1 1 7 7", "one one seven seven", "double 177", "एक एक साथ साथ", etc.
 */
export function parsePhoneLast4(rawInput: string): ParsedPhoneLast4Result {
  const asciiDigits = replaceDevanagariDigits(rawInput);
  const { digitStream, usedSpokenWords, usedHomophoneCorrection } = tokenizeSpokenDigits(asciiDigits);
  const runs = digitStream.match(/\d{4,}/g) ?? [];

  if (runs.length > 0) {
    const lastRun = runs[runs.length - 1];
    const last4 = lastRun.slice(-4);
    return {
      digits: last4,
      needsReadBack: usedSpokenWords || usedHomophoneCorrection || lastRun.length > 4,
      usedHomophoneCorrection,
    };
  }

  return {
    digits: null,
    needsReadBack: false,
    usedHomophoneCorrection: false,
  };
}

/**
 * Extracts all normalized ORD-XXX candidates mentioned across customer messages.
 */
export function extractCustomerOrderIds(customerMessages: readonly string[]): string[] {
  const found = new Set<string>();
  for (const msg of customerMessages) {
    const normalized = replaceDevanagariDigits(msg);
    const directMatches = normalized.matchAll(/\b(?:o\s*r\s*d)[-\s]*(\d{3})\b/gi);
    for (const match of directMatches) {
      found.add(`ORD-${match[1]}`);
    }

    const hasOrderCue = /\b(?:order|ord)\b|ऑर्डर|आर्डर/i.test(normalized);
    if (hasOrderCue) {
      const strippedPrices = normalized
        .replace(/(?:₹|rs\.?|inr)\s*\d+/gi, ' ')
        .replace(/\b\d+\s*(?:rupees?|rs\.?|inr|%|percent|days?|hours?)\b/gi, ' ');
      const { digitStream: orderDigitStream } = tokenizeSpokenDigits(strippedPrices);
      // Match strictly 3-digit order numbers (\b\d{3}\b) so 4+ digit phone suffixes are never sliced into ORD-XXX.
      const runs = orderDigitStream.match(/\b\d{3}\b/g) ?? [];
      const hasPolicyAmountContext =
        /\b(?:shipping|delivery|free|discount|offer|cod|above|over|below|under)\b/i.test(
          normalized,
        );
      for (const run of runs) {
        if (
          hasPolicyAmountContext &&
          new RegExp(`(?:above|over|below|under|of|worth|is)\\s*₹?\\s*${run}\\b`, 'i').test(
            normalized,
          ) &&
          !new RegExp(`(?:order|ord|ऑर्डर|आर्डर)\\s*(?:id|no|number|#)?\\s*${run}\\b`, 'i').test(
            normalized,
          )
        ) {
          continue;
        }
        found.add(`ORD-${run}`);
      }
      continue;
    }

    // Also allow bare 3-digit codes (e.g. "103" or "one zero three") without stealing shipping/COD amounts or 4-digit phones
    const trimmed = normalized.trim();
    const { digitStream, usedSpokenWords } = tokenizeSpokenDigits(normalized);
    const isExactBareDigits = /^\d{3}$/.test(trimmed);
    const isPureSpoken3Digits =
      usedSpokenWords &&
      /^\d{3}$/.test(digitStream) &&
      !/\b(?:shipping|cod|cash|rupees|rs|inr|off|discount|hours?|days?|percent|delivery)\b|₹/i.test(
        trimmed,
      );
    if (isExactBareDigits || isPureSpoken3Digits) {
      found.add(`ORD-${digitStream}`);
    }
  }
  return [...found];
}

/**
 * Extracts all normalized 4-digit phone suffix candidates mentioned across customer messages.
 * Filters out 3-digit order IDs like ORD-103 so order numbers are never mistaken for phone digits.
 */
export function extractCustomerPhoneLast4s(customerMessages: readonly string[]): string[] {
  const found = new Set<string>();
  for (const msg of customerMessages) {
    const withoutOrderPrefix = replaceDevanagariDigits(msg).replace(
      /\b(?:o\s*r\s*d)[-\s]*\d{3}\b/gi,
      ' ',
    );
    const { digitStream } = tokenizeSpokenDigits(withoutOrderPrefix);
    const matches = digitStream.match(/\d{4,}/g) ?? [];
    for (const m of matches) {
      found.add(m.slice(-4));
    }
  }
  return [...found];
}
