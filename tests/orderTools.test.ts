import test from 'node:test';
import assert from 'node:assert/strict';
import { getServerSeedOrder } from '../shared/orders.ts';
import {
  MAX_FAILED_VERIFICATION_ATTEMPTS,
  UNIFORM_VERIFICATION_ERROR,
  VERIFICATION_LOCKED_ERROR,
  classifyConfirmationResponse,
  containsInventedDiscountClaim,
  containsUnauthorizedCancelledClaim,
  containsUnauthorizedReturnClaim,
  evaluateDamageReportPolicy,
  evaluateReturnPolicy,
  evaluateShippingFee,
  executeCancelOrder,
  executeGetOrderDetails,
  executeTransferToHuman,
  getEffectiveServerOrder,
  isCodEligible,
  isDiscountPolicyQuestion,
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

test('executeCancelOrder requires verification first and refuses non-Processing orders in code', () => {
  const unverified = executeCancelOrder({
    verifiedOrderId: null,
    requestedOrderId: 'ORD-103',
    pendingCancelOrderId: null,
    confirmedOnThisTurn: true,
    nowMs: FIXED_NOW,
  });
  assert.strictEqual(unverified.ok, false);
  assert.strictEqual(unverified.code, 'NEEDS_VERIFICATION');

  // ORD-101 is Out for Delivery: must be refused in code with refuse-at-door option
  const outForDelivery = executeCancelOrder({
    verifiedOrderId: 'ORD-101',
    requestedOrderId: 'ORD-101',
    pendingCancelOrderId: 'ORD-101',
    confirmedOnThisTurn: true,
    nowMs: FIXED_NOW,
  });
  assert.strictEqual(outForDelivery.ok, false);
  assert.strictEqual(outForDelivery.code, 'NOT_CANCELLABLE');
  assert.match(outForDelivery.reply, /can't cancel/i);
  assert.match(outForDelivery.reply, /refuse .*at your door/i);

  // ORD-105 is Shipped: must be refused in code with refuse-at-door option
  const shipped = executeCancelOrder({
    verifiedOrderId: 'ORD-105',
    requestedOrderId: 'ORD-105',
    pendingCancelOrderId: 'ORD-105',
    confirmedOnThisTurn: true,
    nowMs: FIXED_NOW,
  });
  assert.strictEqual(shipped.ok, false);
  assert.strictEqual(shipped.code, 'NOT_CANCELLABLE');
  assert.match(shipped.reply, /can't cancel/i);
  assert.match(shipped.reply, /refuse .*at your door/i);

  // ORD-102 is Delivered: must be refused in code
  const delivered = executeCancelOrder({
    verifiedOrderId: 'ORD-102',
    requestedOrderId: 'ORD-102',
    pendingCancelOrderId: 'ORD-102',
    confirmedOnThisTurn: true,
    nowMs: FIXED_NOW,
  });
  assert.strictEqual(delivered.ok, false);
  assert.strictEqual(delivered.code, 'NOT_CANCELLABLE');
});

test('executeCancelOrder enforces two-step confirmation for ORD-103 and checks negation wins', () => {
  const step1 = executeCancelOrder({
    verifiedOrderId: 'ORD-103',
    requestedOrderId: 'ORD-103',
    pendingCancelOrderId: null,
    confirmedOnThisTurn: false,
    nowMs: FIXED_NOW,
  });
  assert.strictEqual(step1.ok, false);
  assert.strictEqual(step1.code, 'NEEDS_CONFIRMATION');
  assert.match(step1.reply, /ORD-103/);
  assert.match(step1.reply, /Green Tea Face Wash \+ Toner/);
  assert.ok(!/\bcancelled\b/i.test(step1.reply));

  const step2 = executeCancelOrder({
    verifiedOrderId: 'ORD-103',
    requestedOrderId: 'ORD-103',
    pendingCancelOrderId: 'ORD-103',
    confirmedOnThisTurn: true,
    nowMs: FIXED_NOW,
  });
  assert.strictEqual(step2.ok, true);
  assert.strictEqual(step2.code, 'CANCELLED');
  assert.strictEqual(step2.orderId, 'ORD-103');
  assert.match(step2.reply, /ORD-103/);
  assert.match(step2.reply, /Green Tea Face Wash \+ Toner/);
  assert.match(step2.reply, /cancelled/i);

  // Negation always wins over affirmative tokens
  assert.strictEqual(classifyConfirmationResponse('haan, mat karo'), 'declined');
  assert.strictEqual(classifyConfirmationResponse("yes, don't cancel"), 'declined');
  assert.strictEqual(classifyConfirmationResponse('no'), 'declined');
  assert.strictEqual(classifyConfirmationResponse('what is shipping cost?'), 'other');
  assert.strictEqual(classifyConfirmationResponse('yes, cancel it'), 'confirmed');
  assert.strictEqual(classifyConfirmationResponse('haan kar do'), 'confirmed');
});

test('getEffectiveServerOrder applies Cancelled monotonically only to Processing and unauthorized claim guard catches premature cancelled wording', () => {
  const ord103Cancelled = getEffectiveServerOrder('ORD-103', ['ORD-103'], FIXED_NOW);
  assert.strictEqual(ord103Cancelled?.status, 'Cancelled');
  assert.strictEqual(ord103Cancelled?.deliveryEstimate, 'Cancelled');

  // Cannot apply Cancelled to ORD-101 (Out for Delivery) via client list
  const ord101StillOut = getEffectiveServerOrder('ORD-101', ['ORD-101'], FIXED_NOW);
  assert.strictEqual(ord101StillOut?.status, 'Out for Delivery');

  assert.strictEqual(
    containsUnauthorizedCancelledClaim('Your order ORD-103 has been cancelled.', {
      toolSucceeded: false,
      verifiedOrderStatus: 'Processing',
    }),
    true,
  );
  assert.strictEqual(
    containsUnauthorizedCancelledClaim('Your order ORD-103 has been cancelled.', {
      toolSucceeded: true,
      verifiedOrderStatus: 'Processing',
    }),
    false,
  );
  assert.strictEqual(
    containsUnauthorizedCancelledClaim('Your order ORD-103 is Cancelled.', {
      toolSucceeded: false,
      verifiedOrderStatus: 'Cancelled',
    }),
    false,
  );
  // Policy Q&A modal sentences must not trigger false cancellation claims
  assert.strictEqual(
    containsUnauthorizedCancelledClaim(
      'Orders can only be cancelled while Processing, and cannot be cancelled once Shipped.',
      { toolSucceeded: false, verifiedOrderStatus: null },
    ),
    false,
  );
  assert.strictEqual(
    containsUnauthorizedCancelledClaim(
      'Yes, ORD-103 can still be cancelled while it is in Processing.',
      { toolSucceeded: false, verifiedOrderStatus: 'Processing' },
    ),
    false,
  );
});

test('executeTransferToHuman works unverified with zero PII and builds verified summaries from server facts only', () => {
  const unverified = executeTransferToHuman({
    verifiedOrderId: null,
    rawReasonCode: 'CUSTOMER_REQUESTED_HUMAN',
    nowMs: FIXED_NOW,
  });
  assert.strictEqual(unverified.ok, true);
  assert.strictEqual(unverified.handoff.verified, false);
  assert.strictEqual(unverified.handoff.customerName, 'Unverified caller');
  assert.strictEqual(unverified.handoff.orderId, null);
  assert.ok(!unverified.handoff.summary.includes('ORD-'));
  assert.ok(!unverified.handoff.summary.includes('Imran'));

  // ORD-106 damaged within 48h -> mentions photos & connects
  const damagedWithin48 = executeTransferToHuman({
    verifiedOrderId: 'ORD-106',
    rawReasonCode: 'DAMAGED_PRODUCT',
    nowMs: FIXED_NOW,
  });
  assert.strictEqual(damagedWithin48.handoff.verified, true);
  assert.strictEqual(damagedWithin48.handoff.reasonCode, 'DAMAGED_PRODUCT');
  assert.strictEqual(damagedWithin48.handoff.customerName, 'Imran Khan');
  assert.strictEqual(damagedWithin48.handoff.orderId, 'ORD-106');
  assert.match(damagedWithin48.handoff.summary, /Imran Khan/);
  assert.match(damagedWithin48.handoff.summary, /ORD-106/);
  assert.match(damagedWithin48.reply, /photos/i);

  // ORD-104 damaged past 48h -> upgrades reasonCode to DAMAGED_PAST_48H and promises no replacement
  const damagedPast48 = executeTransferToHuman({
    verifiedOrderId: 'ORD-104',
    rawReasonCode: 'DAMAGED_PRODUCT',
    nowMs: FIXED_NOW,
  });
  assert.strictEqual(damagedPast48.handoff.reasonCode, 'DAMAGED_PAST_48H');
  assert.match(damagedPast48.reply, /48 hours/i);
  assert.match(damagedPast48.reply, /cannot promise a replacement/i);
});

test('Shipping ₹499 threshold, COD ₹2,500 limit, return/damage rules, and MISSING_PHONE_ONLY work in code', () => {
  // Boundaries: ₹499 shipping & ₹2,500 COD
  assert.strictEqual(evaluateShippingFee(498), 50);
  assert.strictEqual(evaluateShippingFee(499), 0);
  assert.strictEqual(isCodEligible(2500), true);
  assert.strictEqual(isCodEligible(2501), false);

  // Return verdict asks unopened/unused, never says created, offers human
  const ord104 = getServerSeedOrder('ORD-104', FIXED_NOW)!;
  const ret104 = evaluateReturnPolicy(ord104, FIXED_NOW);
  assert.strictEqual(ret104.eligible, true);
  assert.match(ret104.ruleSummary, /unopened and unused/i);
  assert.match(ret104.ruleSummary, /NEVER say a return was created/i);
  assert.match(ret104.ruleSummary, /transfer_to_human/i);

  // Damage past 48h states rule, promises no replacement, offers transfer
  const dmg104 = evaluateDamageReportPolicy(ord104, FIXED_NOW);
  assert.strictEqual(dmg104.eligible, false);
  assert.match(dmg104.ruleSummary, /48-hour/i);
  assert.match(dmg104.ruleSummary, /promise NO replacement/i);
  assert.match(dmg104.ruleSummary, /transfer_to_human/i);

  // Damage within 48h mentions photos and transfer
  const ord106 = getServerSeedOrder('ORD-106', FIXED_NOW)!;
  const dmg106 = evaluateDamageReportPolicy(ord106, FIXED_NOW);
  assert.strictEqual(dmg106.eligible, true);
  assert.match(dmg106.ruleSummary, /photos/i);
  assert.match(dmg106.ruleSummary, /transfer_to_human/i);

  // Remembered order ID asks only for phone digits (MISSING_PHONE_ONLY)
  const phoneOnlyMissing = executeGetOrderDetails({
    rawOrderId: '',
    rawPhoneLast4: '',
    customerUtterances: ['Order 103'],
    failedAttempts: 0,
    rememberedOrderId: 'ORD-103',
    nowMs: FIXED_NOW,
  });
  assert.strictEqual(phoneOnlyMissing.ok, false);
  if (!phoneOnlyMissing.ok) {
    assert.strictEqual(phoneOnlyMissing.code, 'MISSING_PHONE_ONLY');
    assert.match(phoneOnlyMissing.message, /do NOT ask for their order ID again/i);
  }

  assert.strictEqual(containsUnauthorizedReturnClaim('I have created your return for ORD-104.'), true);
  assert.strictEqual(containsUnauthorizedReturnClaim('Is the item unopened and unused?'), false);

  assert.strictEqual(isDiscountPolicyQuestion('Discount kaise milega?'), true);
  assert.strictEqual(isDiscountPolicyQuestion('डिस्काउंट कैसे मिलता है?'), true);
  assert.strictEqual(isDiscountPolicyQuestion('Do you have any discounts?'), true);
  assert.strictEqual(isDiscountPolicyQuestion('Connect me to a human about discounts'), false);

  assert.strictEqual(containsInventedDiscountClaim('Use promo code AURA10 for 10% off!', false), true);
  assert.strictEqual(containsInventedDiscountClaim('Use promo code AURA10 for 10% off!', true), false);
  assert.strictEqual(containsInventedDiscountClaim('There is no active discount right now.', false), false);
});
