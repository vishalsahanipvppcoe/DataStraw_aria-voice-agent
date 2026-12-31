import test from 'node:test';
import assert from 'node:assert/strict';
import {
  categorizeVoices,
  decideAutoRestart,
  detectSpeechCapabilities,
  mapSpeechError,
  splitIntoSentences,
} from '../src/speech/speechUtils.ts';
import {
  findPreferredFemaleDiagnosticVoice,
  resolveDiagnosticsVoiceSelection,
  selectDiagnosticsSpeechVoice,
  selectFemaleVoiceForText,
} from '../src/speech/voiceSelector.ts';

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

test('diagnostics default voice prefers Microsoft Heera and skips Ravi and male voices', () => {
  const windowsChromeVoices = [
    { name: 'Microsoft David - English (United States)', lang: 'en-US', localService: true },
    { name: 'Microsoft Ravi - English (India)', lang: 'en-IN', localService: true },
    { name: 'Microsoft Heera - English (India)', lang: 'en-IN', localService: true },
    { name: 'Microsoft Zira - English (United States)', lang: 'en-US', localService: true },
    { name: 'Google हिन्दी', lang: 'hi-IN', localService: false },
  ];

  const pickedWithHeera = findPreferredFemaleDiagnosticVoice(windowsChromeVoices);
  assert.strictEqual(pickedWithHeera?.name, 'Microsoft Heera - English (India)');

  const withoutHeera = windowsChromeVoices.filter((v) => !v.name.includes('Heera'));
  const pickedFallback = findPreferredFemaleDiagnosticVoice(withoutHeera);
  assert.strictEqual(pickedFallback?.name, 'Microsoft Zira - English (United States)');

  const callEnglish = selectFemaleVoiceForText('Hello there', windowsChromeVoices, '', 'Auto-detect');
  assert.strictEqual(callEnglish.voice?.name, 'Microsoft Heera - English (India)');

  const callHindi = selectFemaleVoiceForText('नमस्ते', windowsChromeVoices, '', 'Hindi');
  assert.strictEqual(callHindi.voice?.name, 'Google हिन्दी');

  const callHinglish = selectFemaleVoiceForText('Mera order check karo', windowsChromeVoices, '', 'Hinglish');
  assert.strictEqual(callHinglish.voice?.name, 'Google हिन्दी');
});

test('diagnostics preserves manual voice across voiceschanged while upgrading auto selection', () => {
  const initialBatch = [
    { name: 'Microsoft Ravi - English (India)', lang: 'en-IN', localService: true },
    { name: 'Microsoft Zira - English (United States)', lang: 'en-US', localService: true },
  ];
  const fullBatch = [
    ...initialBatch,
    { name: 'Microsoft Heera - English (India)', lang: 'en-IN', localService: true },
  ];

  const autoFirst = resolveDiagnosticsVoiceSelection({
    voices: initialBatch,
    currentVoiceName: '',
    isManualSelection: false,
  });
  assert.strictEqual(autoFirst, 'Microsoft Zira - English (United States)');

  const autoUpgraded = resolveDiagnosticsVoiceSelection({
    voices: fullBatch,
    currentVoiceName: autoFirst,
    isManualSelection: false,
  });
  assert.strictEqual(autoUpgraded, 'Microsoft Heera - English (India)');

  const manualPreserved = resolveDiagnosticsVoiceSelection({
    voices: fullBatch,
    currentVoiceName: 'Microsoft Zira - English (United States)',
    isManualSelection: true,
  });
  assert.strictEqual(manualPreserved, 'Microsoft Zira - English (United States)');
});

test('diagnostics Hindi playback routes to Google हिन्दी when English voice is selected while preserving English/Hinglish', () => {
  const chromeVoices = [
    { name: 'Microsoft Ravi - English (India)', lang: 'en-IN', localService: true },
    { name: 'Microsoft Heera - English (India)', lang: 'en-IN', localService: true },
    { name: 'Google हिन्दी', lang: 'hi-IN', localService: false },
  ];

  // Even when Microsoft Heera is selected in dropdown, Devanagari Hindi routes to Google हिन्दी
  const hindiPlan = selectDiagnosticsSpeechVoice(
    'नमस्ते! ऑरा स्किनकेयर सपोर्ट में आपका स्वागत है।',
    chromeVoices,
    'Microsoft Heera - English (India)',
  );
  assert.strictEqual(hindiPlan.canSpeak, true);
  assert.strictEqual(hindiPlan.voice?.name, 'Google हिन्दी');
  assert.match(hindiPlan.note ?? '', /Google हिन्दी/);

  // Manual English & Hinglish selections remain preserved for diagnostic testing
  const englishPlan = selectDiagnosticsSpeechVoice(
    'Hello! Welcome to Aura Skincare support.',
    chromeVoices,
    'Microsoft Heera - English (India)',
  );
  assert.strictEqual(englishPlan.canSpeak, true);
  assert.strictEqual(englishPlan.voice?.name, 'Microsoft Heera - English (India)');

  const hinglishManualGoogle = selectDiagnosticsSpeechVoice(
    'Namaste! Order check karo.',
    chromeVoices,
    'Google हिन्दी',
  );
  assert.strictEqual(hinglishManualGoogle.canSpeak, true);
  assert.strictEqual(hinglishManualGoogle.voice?.name, 'Google हिन्दी');

  // If no Hindi voice exists on device, refuse silent Devanagari playback cleanly
  const noHindiVoices = chromeVoices.filter((v) => v.lang !== 'hi-IN');
  const blockedHindi = selectDiagnosticsSpeechVoice(
    'नमस्ते!',
    noHindiVoices,
    'Microsoft Heera - English (India)',
  );
  assert.strictEqual(blockedHindi.canSpeak, false);
  assert.match(blockedHindi.warning ?? '', /No Hindi/i);
});
