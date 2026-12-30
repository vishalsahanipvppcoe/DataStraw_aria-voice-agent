import test from 'node:test';
import assert from 'node:assert/strict';
import { computeDashboardMetrics } from '../src/dashboard/dashboardMetrics.ts';
import type { StructuredCallRecord } from '../src/records/callStorage.ts';

function makeRecord(overrides: Partial<StructuredCallRecord>): StructuredCallRecord {
  return {
    call_id: 'CALL-0001',
    started_at: '2026-12-30T14:00:00.000Z',
    ended_at: '2026-12-30T14:01:00.000Z',
    end_reason: 'completed',
    channel: 'voice',
    ended_by_silence: false,
    customer_intent: 'ORDER_STATUS',
    order_id: 'ORD-101',
    customer_verified: true,
    resolution_status: 'RESOLVED',
    tools_used: ['get_order_details'],
    handed_off_to_human: false,
    handoff_record: null,
    language: 'English',
    customer_sentiment: 'NEUTRAL',
    voice_settings: { speed: 1.1, tone: 'Friendly', reply_length: 'Short' },
    call_summary: 'Customer checked ORD-101.',
    transcript: [
      { id: 1, speaker: 'aria', kind: 'greeting', text: 'Hello!', timestamp: '14:00:00' },
      { id: 2, speaker: 'customer', text: 'Where is ORD-101?', timestamp: '14:00:05' },
    ],
    ...overrides,
  };
}

test('computeDashboardMetrics excludes failed starts & typed chats from voice Calls Handled, rejects silence-only Resolved, and formats fractions', () => {
  const records: StructuredCallRecord[] = [
    // 1. Voice resolved
    makeRecord({ call_id: 'CALL-0001', customer_intent: 'ORDER_STATUS', resolution_status: 'RESOLVED' }),
    // 2. Voice resolved (Voice + Typed counts as voice handled)
    makeRecord({
      call_id: 'CALL-0002',
      channel: 'voice_and_typed',
      customer_intent: 'CANCEL_ORDER',
      resolution_status: 'RESOLVED',
    }),
    // 3. Voice resolved
    makeRecord({ call_id: 'CALL-0003', customer_intent: 'POLICY_INQUIRY', resolution_status: 'RESOLVED' }),
    // 4. Voice transferred to human -> follow-up
    makeRecord({
      call_id: 'CALL-0004',
      customer_intent: 'DAMAGED_ITEM',
      order_id: 'ORD-106',
      resolution_status: 'TRANSFERRED',
      handed_off_to_human: true,
      call_summary: 'Damaged ORD-106 transferred to human.',
    }),
    // 5. Silence-only call (zero customer input) even if marked RESOLVED -> NEVER counted resolved!
    makeRecord({
      call_id: 'CALL-0005',
      ended_by_silence: true,
      customer_intent: 'GENERAL_INQUIRY',
      order_id: null,
      customer_verified: false,
      resolution_status: 'RESOLVED',
      transcript: [{ id: 1, speaker: 'aria', kind: 'greeting', text: 'Hello!', timestamp: '14:10:00' }],
      call_summary: 'Silence auto-end.',
    }),
    // 6. Failed start (mic blocked) -> excluded from voiceCallsHandled, shown separately
    makeRecord({
      call_id: 'CALL-0006',
      end_reason: 'failed_start',
      customer_intent: 'CALL_FAILED',
      resolution_status: 'FAILED',
      transcript: [],
    }),
    // 7. Pure typed chat -> excluded from voiceCallsHandled, shown separately & follows up if unresolved
    makeRecord({
      call_id: 'CALL-0007',
      channel: 'typed',
      customer_intent: 'RETURN_REQUEST',
      resolution_status: 'TRANSFERRED',
      handed_off_to_human: true,
      call_summary: 'Typed return request transferred.',
    }),
  ];

  const metrics = computeDashboardMetrics(records);

  assert.strictEqual(metrics.voiceCallsHandled, 5);
  assert.strictEqual(metrics.failedStarts, 1);
  assert.strictEqual(metrics.typedChats, 1);
  assert.strictEqual(metrics.voiceAndTypedCount, 1);
  assert.strictEqual(metrics.silenceOnlyCalls, 1);

  assert.strictEqual(metrics.resolved.count, 3);
  assert.strictEqual(metrics.resolved.total, 5);
  assert.strictEqual(metrics.resolved.pct, 60);
  assert.strictEqual(metrics.resolved.fractionLabel, '3 of 5');

  assert.strictEqual(metrics.needsFollowUp.count, 2);
  assert.strictEqual(metrics.needsFollowUp.fractionLabel, '2 of 5');

  // Follow-ups contain CALL-0004 (transferred), CALL-0005 (silence), and CALL-0007 (typed transfer labeled cleanly)
  assert.deepStrictEqual(
    metrics.followUpCalls.map((f) => [f.callId, f.channelLabel, f.resolutionStatus]),
    [
      ['CALL-0004', 'Voice Call', 'TRANSFERRED'],
      ['CALL-0005', 'Voice Call', 'UNRESOLVED'],
      ['CALL-0007', 'Typed Chat', 'TRANSFERRED'],
    ],
  );
  assert.ok(metrics.topReasons.every((r) => r.fractionLabel.endsWith('of 5')));
});

test('computeDashboardMetrics handles empty, old, and malformed saved records without crashing', () => {
  const empty = computeDashboardMetrics([]);
  assert.strictEqual(empty.voiceCallsHandled, 0);
  assert.strictEqual(empty.resolved.pct, 0);
  assert.strictEqual(empty.resolved.fractionLabel, '0 of 0');

  const malformed = [
    null,
    undefined,
    'corrupt',
    { call_id: '' },
    // Old legacy record missing channel, end_reason, ended_by_silence, transcript array
    {
      call_id: 'CALL-0099',
      customer_intent: 'UNKNOWN_INTENT',
      resolution_status: 'BROKEN_STATUS',
    },
  ] as unknown as StructuredCallRecord[];

  const safe = computeDashboardMetrics(malformed);
  assert.strictEqual(safe.voiceCallsHandled, 1);
  assert.strictEqual(safe.unresolved.count, 1);
  assert.strictEqual(safe.followUpCalls[0].callId, 'CALL-0099');
  assert.strictEqual(safe.followUpCalls[0].channelLabel, 'Voice Call');
  assert.strictEqual(safe.followUpCalls[0].resolutionStatus, 'UNRESOLVED');
});
