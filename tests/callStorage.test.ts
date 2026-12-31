import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CALL_RECORDS_STORAGE_KEY,
  formatNextCallId,
  loadCallRecords,
  saveCallRecord,
  type StorageLike,
  type StructuredCallRecord,
} from '../src/records/callStorage.ts';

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

function makeSampleRecord(id: string, overrides?: Partial<StructuredCallRecord>): StructuredCallRecord {
  return {
    call_id: id,
    started_at: '2026-12-30T12:00:00.000Z',
    ended_at: '2026-12-30T12:01:00.000Z',
    end_reason: 'completed',
    customer_intent: 'CANCEL_ORDER',
    order_id: 'ORD-103',
    customer_verified: true,
    resolution_status: 'RESOLVED',
    tools_used: ['get_order_details', 'cancel_order'],
    handed_off_to_human: false,
    handoff_record: null,
    language: 'Hinglish',
    customer_sentiment: 'NEUTRAL',
    voice_settings: { speed: 1.1, tone: 'Empathetic', reply_length: 'Short' },
    call_summary: 'Customer verified and cancelled ORD-103.',
    transcript: [
      { id: 1, speaker: 'aria', kind: 'greeting', text: 'Hello!', timestamp: '17:30:00' },
      { id: 2, speaker: 'customer', text: 'Cancel ORD-103', timestamp: '17:30:05' },
    ],
    ...overrides,
  };
}

test('Call records persist across simulated reload, support failed/dropped calls, and increment CALL-XXXX IDs', () => {
  const storage = createMemoryStorage();
  assert.strictEqual(formatNextCallId([]), 'CALL-0001');

  const first = makeSampleRecord('CALL-0001');
  const saved1 = saveCallRecord(first, storage);
  assert.strictEqual(saved1.ok, true);

  const failedCall = makeSampleRecord('CALL-0002', {
    end_reason: 'failed_start',
    customer_intent: 'CALL_FAILED',
    order_id: null,
    customer_verified: false,
    resolution_status: 'FAILED',
    tools_used: [],
    call_summary: 'Microphone permission was blocked before call started.',
  });
  const saved2 = saveCallRecord(failedCall, storage);
  assert.strictEqual(saved2.ok, true);

  const reloaded = loadCallRecords(storage);
  assert.strictEqual(reloaded.records.length, 2);
  assert.strictEqual(reloaded.records[0].call_id, 'CALL-0002');
  assert.strictEqual(reloaded.records[0].resolution_status, 'FAILED');
  assert.strictEqual(reloaded.records[1].call_id, 'CALL-0001');
  assert.strictEqual(formatNextCallId(reloaded.records), 'CALL-0003');
});

test('loadCallRecords and saveCallRecord handle corrupt JSON and QuotaExceededError without crashing', () => {
  const storage = createMemoryStorage();
  storage.setItem(CALL_RECORDS_STORAGE_KEY, '{not valid json');

  const fromCorrupt = loadCallRecords(storage);
  assert.deepStrictEqual(fromCorrupt.records, []);
  assert.match(fromCorrupt.storageWarning ?? '', /invalid/i);

  const fullStorage: StorageLike = {
    getItem: () => null,
    setItem: () => {
      throw new Error('QuotaExceededError');
    },
    removeItem: () => {
      throw new Error('Locked');
    },
  };
  const savedFull = saveCallRecord(makeSampleRecord('CALL-0001'), fullStorage);
  assert.strictEqual(savedFull.ok, false);
  assert.strictEqual(savedFull.records.length, 1);
  assert.match(savedFull.storageWarning ?? '', /quota/i);
});

test('saveCallRecord deduplicates repeated saves of the same call_id', () => {
  const storage = createMemoryStorage();
  const rec = makeSampleRecord('CALL-0001');
  saveCallRecord(rec, storage);
  const secondSave = saveCallRecord(rec, storage);

  assert.strictEqual(secondSave.ok, true);
  assert.strictEqual(secondSave.records.length, 1);
  assert.strictEqual(loadCallRecords(storage).records.length, 1);
});
