import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_VOICE_SETTINGS,
  VOICE_SETTINGS_STORAGE_KEY,
  clampSpeechSpeed,
  loadVoiceSettings,
  resetVoiceSettings,
  saveVoiceSettings,
  type StorageLike,
} from '../src/settings/voiceSettings.ts';

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

test('VoiceSettings defaults to 1.1x speed, Friendly tone, Auto-detect, Short', () => {
  assert.strictEqual(DEFAULT_VOICE_SETTINGS.speed, 1.1);
  assert.strictEqual(DEFAULT_VOICE_SETTINGS.tone, 'Friendly');
  assert.strictEqual(DEFAULT_VOICE_SETTINGS.language, 'Auto-detect');
  assert.strictEqual(DEFAULT_VOICE_SETTINGS.replyLength, 'Short');

  assert.strictEqual(clampSpeechSpeed(0.4), 0.7);
  assert.strictEqual(clampSpeechSpeed(1.8), 1.3);
  assert.strictEqual(clampSpeechSpeed(1.14), 1.1);

  for (const step of [0.7, 0.8, 0.9, 1.0, 1.1, 1.2, 1.3]) {
    assert.strictEqual(clampSpeechSpeed(step + 0.000000001), step);
  }
});

test('VoiceSettings persists in storage, handles corrupt JSON and QuotaExceededError, and resets cleanly', () => {
  const storage = createMemoryStorage();
  const saved = saveVoiceSettings(
    {
      ...DEFAULT_VOICE_SETTINGS,
      speed: 1.3,
      tone: 'Formal',
      language: 'Hindi',
      replyLength: 'Detailed',
      customInstructions: 'Mention 10% offer above ₹999',
    },
    storage,
  );
  assert.strictEqual(saved.ok, true);

  const reloaded = loadVoiceSettings(storage);
  assert.strictEqual(reloaded.settings.speed, 1.3);
  assert.strictEqual(reloaded.settings.tone, 'Formal');
  assert.strictEqual(reloaded.settings.language, 'Hindi');
  assert.strictEqual(reloaded.settings.replyLength, 'Detailed');
  assert.match(reloaded.settings.customInstructions, /999/);

  const reset = resetVoiceSettings(storage);
  assert.strictEqual(reset.ok, true);
  assert.deepStrictEqual(reset.settings, DEFAULT_VOICE_SETTINGS);

  // Corrupt storage JSON never crashes
  storage.setItem(VOICE_SETTINGS_STORAGE_KEY, '{bad json');
  const afterCorrupt = loadVoiceSettings(storage);
  assert.deepStrictEqual(afterCorrupt.settings, DEFAULT_VOICE_SETTINGS);
  assert.match(afterCorrupt.storageWarning ?? '', /invalid/i);

  // QuotaExceededError never crashes
  const fullStorage: StorageLike = {
    getItem: () => null,
    setItem: () => {
      throw new Error('QuotaExceededError');
    },
    removeItem: () => {
      throw new Error('Locked');
    },
  };
  const failedSave = saveVoiceSettings({ ...DEFAULT_VOICE_SETTINGS, speed: 0.8 }, fullStorage);
  assert.strictEqual(failedSave.ok, false);
  assert.strictEqual(failedSave.settings.speed, 0.8);
  assert.match(failedSave.storageWarning ?? '', /quota/i);
});
