import {
  getServerSeedOrder,
  isDamageReportEligible,
  isReturnEligible,
  type AuraOrder,
} from './orders.ts';
import {
  extractCustomerOrderIds,
  extractCustomerPhoneLast4s,
  parseOrderId,
  parsePhoneLast4,
} from './spokenNumbers.ts';

export const MAX_FAILED_VERIFICATION_ATTEMPTS = 3;

export const UNIFORM_VERIFICATION_ERROR =
  "I couldn't verify an order with that order ID and last 4 phone digits. Please check both and share them again.";

export const VERIFICATION_LOCKED_ERROR =
  'Too many unsuccessful verification attempts in this call. Please double-check your details or ask to connect with a human agent.';

export type GetOrderDetailsResult =
  | {
      ok: true;
      verified: true;
      code: 'VERIFIED';
      order: {
        orderId: string;
        customerName: string;
        item: string;
        valueFormatted: string;
        paymentMethod: string;
        status: string;
        courier: string | null;
        trackingId: string | null;
        notes: string;
        deliveryEstimate: string;
        returnEligible: boolean;
        damageReportEligible: boolean;
      };
      needsReadBack: boolean;
    }
  | {
      ok: false;
      verified: false;
      code:
        | 'MISSING_INPUT'
        | 'CUSTOMER_MUST_PROVIDE'
        | 'VERIFICATION_MISMATCH'
        | 'VERIFICATION_LOCKED';
      message: string;
      countAsFailedAttempt: boolean;
    };

/**
 * Server-enforced verified order lookup.
 * - Reads ONLY from server-owned seed orders (never browser localStorage).
 * - Requires both order ID and last 4 digits to be present in the customer's own words.
 * - Returns identical error messages for wrong digits and unknown order IDs.
 */
export function executeGetOrderDetails(params: {
  rawOrderId: string;
  rawPhoneLast4: string;
  customerUtterances: readonly string[];
  failedAttempts: number;
  nowMs?: number;
}): GetOrderDetailsResult {
  if (params.failedAttempts >= MAX_FAILED_VERIFICATION_ATTEMPTS) {
    return {
      ok: false,
      verified: false,
      code: 'VERIFICATION_LOCKED',
      message: VERIFICATION_LOCKED_ERROR,
      countAsFailedAttempt: false,
    };
  }

  const parsedOrder = parseOrderId(params.rawOrderId);
  const parsedPhone = parsePhoneLast4(params.rawPhoneLast4);

  if (!parsedOrder.orderId || !parsedPhone.digits) {
    return {
      ok: false,
      verified: false,
      code: 'MISSING_INPUT',
      message:
        'Both a valid order ID (for example ORD-103) and the last 4 digits of the phone number are required before checking an order.',
      countAsFailedAttempt: false,
    };
  }

  // Anti-hallucination guard: confirm the customer themselves actually spoke both values.
  const customerOrderIds = extractCustomerOrderIds(params.customerUtterances);
  const customerPhones = extractCustomerPhoneLast4s(params.customerUtterances);

  if (
    !customerOrderIds.includes(parsedOrder.orderId) ||
    !customerPhones.includes(parsedPhone.digits)
  ) {
    return {
      ok: false,
      verified: false,
      code: 'CUSTOMER_MUST_PROVIDE',
      message:
        'Ask the customer directly for their order ID and the last 4 digits of their phone number before checking.',
      countAsFailedAttempt: false,
    };
  }

  const nowMs = params.nowMs ?? Date.now();
  const order: AuraOrder | null = getServerSeedOrder(parsedOrder.orderId, nowMs);

  // Uniform response whether order ID doesn't exist OR phone digits don't match
  if (!order || order.phoneLast4 !== parsedPhone.digits) {
    return {
      ok: false,
      verified: false,
      code: 'VERIFICATION_MISMATCH',
      message: UNIFORM_VERIFICATION_ERROR,
      countAsFailedAttempt: true,
    };
  }

  return {
    ok: true,
    verified: true,
    code: 'VERIFIED',
    order: {
      orderId: order.orderId,
      customerName: order.customerName,
      item: order.item,
      valueFormatted: order.valueFormatted,
      paymentMethod: order.paymentMethod,
      status: order.status,
      courier: order.courier,
      trackingId: order.trackingId,
      notes: order.notes,
      deliveryEstimate: order.deliveryEstimate,
      returnEligible: isReturnEligible(order, nowMs),
      damageReportEligible: isDamageReportEligible(order, nowMs),
    },
    needsReadBack: parsedOrder.needsReadBack || parsedPhone.needsReadBack,
  };
}
