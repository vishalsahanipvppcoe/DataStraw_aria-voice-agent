import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_FAILED_VERIFICATION_ATTEMPTS,
  UNIFORM_VERIFICATION_ERROR,
  VERIFICATION_LOCKED_ERROR,
  executeGetOrderDetails,
} from '../shared/orderTools.ts';

const FIXED_NOW = Date.UTC(2026, 11, 30, 8, 0, 0);

test('executeGetOrderDetails rejects tool call if model supplies digits customer never spoke', () => {
  const res = executeGetOrderDetails({
    rawOrderId: 'ORD-103',
    rawPhoneLast4: '1177', // Model guessed 1177 even though customer only asked about order 103
    customerUtterances: ['Where is my order one zero three?'],
    failedAttempts: 0,
    nowMs: FIXED_NOW,
  });

  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.verified, false);
  if (!res.ok) {
    assert.strictEqual(res.code, 'CUSTOMER_MUST_PROVIDE');
    assert.strictEqual(res.countAsFailedAttempt, false);
  }
});

test('executeGetOrderDetails verifies half-given details across turns and returns server seed order', () => {
  const res = executeGetOrderDetails({
    rawOrderId: 'ORD-103',
    rawPhoneLast4: '1177',
    customerUtterances: ['Where is my order one zero three?', 'one one seven seven'],
    failedAttempts: 0,
    nowMs: FIXED_NOW,
  });

  assert.strictEqual(res.ok, true);
  if (res.ok) {
    assert.strictEqual(res.order.orderId, 'ORD-103');
    assert.strictEqual(res.order.customerName, 'Ananya Patel');
    assert.strictEqual(res.order.status, 'Processing');
    assert.strictEqual(res.order.deliveryEstimate, '3–5 business days');
  }
});

test('executeGetOrderDetails returns identical message for wrong digits and unknown ORD-999', () => {
  const wrongDigits = executeGetOrderDetails({
    rawOrderId: 'ORD-103',
    rawPhoneLast4: '1111',
    customerUtterances: ['Order one zero three', 'one one one one'],
    failedAttempts: 0,
    nowMs: FIXED_NOW,
  });

  const unknownOrder = executeGetOrderDetails({
    rawOrderId: 'ORD-999',
    rawPhoneLast4: '1177',
    customerUtterances: ['Order nine nine nine phone 1177'],
    failedAttempts: 0,
    nowMs: FIXED_NOW,
  });

  assert.strictEqual(wrongDigits.ok, false);
  assert.strictEqual(unknownOrder.ok, false);
  if (!wrongDigits.ok && !unknownOrder.ok) {
    assert.strictEqual(wrongDigits.code, 'VERIFICATION_MISMATCH');
    assert.strictEqual(unknownOrder.code, 'VERIFICATION_MISMATCH');
    assert.strictEqual(wrongDigits.message, UNIFORM_VERIFICATION_ERROR);
    assert.strictEqual(unknownOrder.message, UNIFORM_VERIFICATION_ERROR);
    assert.strictEqual(wrongDigits.countAsFailedAttempt, true);
    assert.strictEqual(unknownOrder.countAsFailedAttempt, true);
  }
});

test('executeGetOrderDetails locks out after MAX_FAILED_VERIFICATION_ATTEMPTS', () => {
  const locked = executeGetOrderDetails({
    rawOrderId: 'ORD-103',
    rawPhoneLast4: '1177',
    customerUtterances: ['ORD-103 1177'],
    failedAttempts: MAX_FAILED_VERIFICATION_ATTEMPTS,
    nowMs: FIXED_NOW,
  });

  assert.strictEqual(locked.ok, false);
  if (!locked.ok) {
    assert.strictEqual(locked.code, 'VERIFICATION_LOCKED');
    assert.strictEqual(locked.message, VERIFICATION_LOCKED_ERROR);
  }
});
