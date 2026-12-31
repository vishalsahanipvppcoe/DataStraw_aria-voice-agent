import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildFailedStartCallRecord,
  buildStructuredCallRecord,
} from '../src/records/callRecordBuilder.ts';
import { DEFAULT_VOICE_SETTINGS } from '../src/settings/voiceSettings.ts';

test('buildStructuredCallRecord derives verification, order ID, cancellation, and language from server events only', () => {
  const record = buildStructuredCallRecord({
    existingRecords: [],
    source: {
      startedAtIso: '2026-12-30T12:00:00.000Z',
      endedAtIso: '2026-12-30T12:01:15.000Z',
      verifiedOrderId: 'ORD-103',
      cancelledOrderId: 'ORD-103',
      toolsUsed: ['get_order_details', 'cancel_order'],
      handoff: null,
      language: 'Hinglish',
      voiceSettings: { ...DEFAULT_VOICE_SETTINGS, tone: 'Empathetic' },
      transcript: [
        { id: 1, speaker: 'aria', kind: 'greeting', text: 'Namaste!', timestamp: '17:30:00' },
        { id: 2, speaker: 'customer', text: 'Cancel ORD-103, 1177', timestamp: '17:30:10' },
      ],
      serverEvents: [
        {
          timestamp: '2026-12-30T12:00:12.000Z',
          ok: true,
          verifiedOrderId: 'ORD-103',
          cancelledOrderId: 'ORD-103',
          toolsUsed: ['get_order_details', 'cancel_order'],
          handoff: null,
          detectedLanguage: 'Hinglish',
          error: null,
        },
      ],
    },
  });

  assert.strictEqual(record.call_id, 'CALL-0001');
  assert.strictEqual(record.customer_intent, 'CANCEL_ORDER');
  assert.strictEqual(record.order_id, 'ORD-103');
  assert.strictEqual(record.customer_verified, true);
  assert.strictEqual(record.resolution_status, 'RESOLVED');
  assert.deepStrictEqual(record.tools_used, ['get_order_details', 'cancel_order']);
  assert.strictEqual(record.handed_off_to_human, false);
  assert.strictEqual(record.language, 'Hinglish');
  assert.deepStrictEqual(record.voice_settings, {
    speed: 1.1,
    tone: 'Empathetic',
    reply_length: 'Short',
  });
});

test('buildStructuredCallRecord leaves order_id null and customer_verified false for unverified callers', () => {
  const unverifiedHandoff = {
    handedOffAt: '2026-12-30T12:05:00.000Z',
    reasonCode: 'CUSTOMER_REQUESTED_HUMAN' as const,
    reasonLabel: 'Customer requested a human agent',
    verified: false,
    customerName: 'Unverified caller',
    orderId: null,
    summary: 'Unverified caller asked to speak directly with a human support agent.',
  };

  const record = buildStructuredCallRecord({
    existingRecords: [],
    source: {
      startedAtIso: '2026-12-30T12:04:00.000Z',
      endedAtIso: '2026-12-30T12:05:10.000Z',
      verifiedOrderId: null,
      cancelledOrderId: null,
      toolsUsed: ['transfer_to_human'],
      handoff: unverifiedHandoff,
      language: 'English',
      voiceSettings: DEFAULT_VOICE_SETTINGS,
      transcript: [
        // Customer verbally claimed ORD-101, but server never verified it
        { id: 1, speaker: 'customer', text: 'Check ORD-101 and connect me to human', timestamp: '17:34:10' },
      ],
      serverEvents: [
        {
          timestamp: '2026-12-30T12:04:15.000Z',
          ok: true,
          verifiedOrderId: null,
          cancelledOrderId: null,
          toolsUsed: ['transfer_to_human'],
          handoff: unverifiedHandoff,
          detectedLanguage: 'English',
          error: null,
        },
      ],
    },
  });

  assert.strictEqual(record.customer_verified, false);
  assert.strictEqual(record.order_id, null);
  assert.strictEqual(record.handed_off_to_human, true);
  assert.strictEqual(record.resolution_status, 'TRANSFERRED');
  assert.strictEqual(record.customer_intent, 'HUMAN_HANDOFF');
});

test('Failed start and dropped-error calls are recorded with FAILED status', () => {
  const failedStart = buildFailedStartCallRecord({
    existingRecords: [],
    errorMessage: 'Microphone permission blocked.',
    voiceSettings: DEFAULT_VOICE_SETTINGS,
    nowIso: '2026-12-30T12:10:00.000Z',
  });
  assert.strictEqual(failedStart.end_reason, 'failed_start');
  assert.strictEqual(failedStart.resolution_status, 'FAILED');
  assert.strictEqual(failedStart.customer_intent, 'CALL_FAILED');
  assert.strictEqual(failedStart.customer_verified, false);

  const droppedError = buildStructuredCallRecord({
    existingRecords: [failedStart],
    source: {
      startedAtIso: '2026-12-30T12:11:00.000Z',
      endedAtIso: '2026-12-30T12:11:20.000Z',
      verifiedOrderId: null,
      cancelledOrderId: null,
      toolsUsed: [],
      handoff: null,
      language: 'English',
      voiceSettings: DEFAULT_VOICE_SETTINGS,
      transcript: [
        { id: 1, speaker: 'customer', text: 'Hello', timestamp: '17:41:05' },
        { id: 2, speaker: 'aria', kind: 'error', text: 'Connection issue', timestamp: '17:41:10' },
      ],
      serverEvents: [
        {
          timestamp: '2026-12-30T12:11:10.000Z',
          ok: false,
          verifiedOrderId: null,
          cancelledOrderId: null,
          toolsUsed: [],
          handoff: null,
          detectedLanguage: 'English',
          error: 'Service unavailable',
        },
      ],
    },
  });
  assert.strictEqual(droppedError.call_id, 'CALL-0002');
  assert.strictEqual(droppedError.end_reason, 'dropped_error');
  assert.strictEqual(droppedError.resolution_status, 'FAILED');
  assert.strictEqual(droppedError.customer_sentiment, 'FRUSTRATED');
});

test('Pending unconfirmed cancellation stays UNRESOLVED and silence-ended Q&A keeps topic in summary', () => {
  const unconfirmedCancel = buildStructuredCallRecord({
    existingRecords: [],
    source: {
      callSessionId: 'sess-unconfirmed',
      startedAtIso: '2026-12-30T15:00:00.000Z',
      endedAtIso: '2026-12-30T15:00:45.000Z',
      verifiedOrderId: 'ORD-103',
      cancelledOrderId: null,
      toolsUsed: ['get_order_details', 'cancel_order'],
      handoff: null,
      language: 'English',
      voiceSettings: DEFAULT_VOICE_SETTINGS,
      transcript: [
        { id: 1, speaker: 'customer', text: 'Cancel ORD-103 digits 1177', timestamp: '15:00:10' },
        { id: 2, speaker: 'aria', kind: 'reply', text: 'Say yes to confirm.', timestamp: '15:00:12' },
      ],
      serverEvents: [
        {
          timestamp: '2026-12-30T15:00:12.000Z',
          ok: true,
          verifiedOrderId: 'ORD-103',
          cancelledOrderId: null,
          pendingCancelOrderId: 'ORD-103',
          toolsUsed: ['get_order_details', 'cancel_order'],
          handoff: null,
          detectedLanguage: 'English',
          error: null,
        },
      ],
    },
  });
  assert.strictEqual(unconfirmedCancel.resolution_status, 'UNRESOLVED');
  assert.match(unconfirmedCancel.call_summary, /ended before confirming/i);

  const silenceAfterQuestion = buildStructuredCallRecord({
    existingRecords: [unconfirmedCancel],
    source: {
      callSessionId: 'sess-silence-qa',
      startedAtIso: '2026-12-30T15:05:00.000Z',
      endedAtIso: '2026-12-30T15:05:30.000Z',
      verifiedOrderId: null,
      cancelledOrderId: null,
      toolsUsed: [],
      handoff: null,
      language: 'English',
      voiceSettings: DEFAULT_VOICE_SETTINGS,
      endedBySilence: true,
      transcript: [
        { id: 1, speaker: 'customer', text: 'What is the shipping charge?', timestamp: '15:05:05' },
        { id: 2, speaker: 'aria', kind: 'reply', text: 'Free above 499.', timestamp: '15:05:07' },
      ],
      serverEvents: [
        {
          timestamp: '2026-12-30T15:05:07.000Z',
          ok: true,
          verifiedOrderId: null,
          cancelledOrderId: null,
          pendingCancelOrderId: null,
          toolsUsed: [],
          handoff: null,
          detectedLanguage: 'English',
          error: null,
        },
      ],
    },
  });
  assert.strictEqual(silenceAfterQuestion.ended_by_silence, true);
  assert.match(silenceAfterQuestion.call_summary, /shipping charge/i);
  assert.match(silenceAfterQuestion.call_summary, /ended the call politely/i);
});
