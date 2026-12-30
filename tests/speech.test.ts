import test from 'node:test';
import assert from 'node:assert/strict';
import {
  categorizeVoices,
  decideAutoRestart,
  detectSpeechCapabilities,
  mapSpeechError,
  splitIntoSentences,
} from '../src/speech/speechUtils.ts';

test('detectSpeechCapabilities reports missing and present browser APIs', () => {
  const missing = detectSpeechCapabilities({});
  assert.deepStrictEqual(missing, {
    hasRecognition: false,
    hasSynthesis: false,
    hasMediaDevices: false,
  });

  const chromeLike = detectSpeechCapabilities({
    webkitSpeechRecognition: () => undefined,
    speechSynthesis: {},
    navigator: { mediaDevices: { getUserMedia: () => undefined } },
  });
  assert.deepStrictEqual(chromeLike, {
    hasRecognition: true,
    hasSynthesis: true,
    hasMediaDevices: true,
  });
});

test('categorizeVoices groups en-IN, hi-IN, and warns when Hindi voice is missing', () => {
  const withoutHindi = categorizeVoices([
    { name: 'Google US English', lang: 'en-US', localService: false, default: true },
    { name: 'Microsoft Neerja', lang: 'en-IN', localService: true, default: false },
  ]);
  assert.strictEqual(withoutHindi.indianEnglish.length, 1);
  assert.strictEqual(withoutHindi.otherEnglish.length, 1);
  assert.strictEqual(withoutHindi.hasHindiVoice, false);

  const withHindi = categorizeVoices([
    { name: 'Google हिन्दी', lang: 'hi-IN', localService: false, default: false },
  ]);
  assert.strictEqual(withHindi.hindi.length, 1);
  assert.strictEqual(withHindi.hasHindiVoice, true);
});

test('splitIntoSentences splits English and Hindi punctuation cleanly for chunked TTS', () => {
  const input =
    'Hello! Your order ORD-103 is processing. क्या मैं इसे रद्द कर दूँ? Yes, sure।';
  const chunks = splitIntoSentences(input);
  assert.deepStrictEqual(chunks, [
    'Hello!',
    'Your order ORD-103 is processing.',
    'क्या मैं इसे रद्द कर दूँ?',
    'Yes, sure।',
  ]);
  assert.deepStrictEqual(splitIntoSentences('   '), []);
});

test('mapSpeechError returns actionable messages for blocked mic and network errors', () => {
  assert.match(mapSpeechError('not-allowed'), /Microphone permission blocked/i);
  assert.match(mapSpeechError('network'), /active internet connection/i);
});

test('decideAutoRestart caps consecutive restarts and stops on fatal errors or user stop', () => {
  assert.strictEqual(
    decideAutoRestart({
      userActive: false,
      lastErrorCode: null,
      consecutiveRestarts: 0,
    }).shouldRestart,
    false,
  );

  assert.strictEqual(
    decideAutoRestart({
      userActive: true,
      lastErrorCode: 'not-allowed',
      consecutiveRestarts: 0,
    }).shouldRestart,
    false,
  );

  const first = decideAutoRestart({
    userActive: true,
    lastErrorCode: 'no-speech',
    consecutiveRestarts: 0,
  });
  assert.strictEqual(first.shouldRestart, true);
  assert.strictEqual(first.nextCount, 1);

  const capped = decideAutoRestart({
    userActive: true,
    lastErrorCode: null,
    consecutiveRestarts: 5,
  });
  assert.strictEqual(capped.shouldRestart, false);
});
