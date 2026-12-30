import {
  getServerSeedOrder,
  isDamageReportEligible,
  isReturnEligible,
  type AuraOrder,
  type OrderStatus,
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

export const FREE_SHIPPING_THRESHOLD_INR = 499;
export const STANDARD_SHIPPING_FEE_INR = 50;
export const COD_MAX_ORDER_INR = 2500;

/**
 * Computes shipping fee strictly in code: ₹0 for orders >= ₹499, else ₹50.
 */
export function evaluateShippingFee(orderValueInr: number): number {
  return orderValueInr >= FREE_SHIPPING_THRESHOLD_INR ? 0 : STANDARD_SHIPPING_FEE_INR;
}

/**
 * Returns true strictly when order value <= ₹2,500.
 */
export function isCodEligible(orderValueInr: number): boolean {
  return orderValueInr <= COD_MAX_ORDER_INR;
}

export interface PolicyWindowVerdict {
  eligible: boolean;
  ruleSummary: string;
}

/**
 * Enforces the 7-day unopened/unused return window in code using relative timestamps.
 */
export function evaluateReturnPolicy(
  order: AuraOrder,
  nowMs: number = Date.now(),
): PolicyWindowVerdict {
  if (order.status !== 'Delivered') {
    return {
      eligible: false,
      ruleSummary: `Order ${order.orderId} is ${order.status}, not Delivered, so a return does not apply.`,
    };
  }
  if (isReturnEligible(order, nowMs)) {
    return {
      eligible: true,
      ruleSummary: `Order ${order.orderId} IS within the 7-day return window ONLY if unopened and unused in original packaging. Ask whether it is unopened and unused, NEVER say a return was created or approved, and offer transfer_to_human (RETURN_FOLLOWUP) if eligible.`,
    };
  }
  return {
    eligible: false,
    ruleSummary: `Order ${order.orderId} is PAST the 7-day return window. Politely refuse the return and explain returns are only accepted within 7 days of delivery for unopened, unused items.`,
  };
}

/**
 * Enforces the 48-hour damaged/defective replacement window in code using relative timestamps.
 */
export function evaluateDamageReportPolicy(
  order: AuraOrder,
  nowMs: number = Date.now(),
): PolicyWindowVerdict {
  if (order.status !== 'Delivered') {
    return {
      eligible: false,
      ruleSummary: `Order ${order.orderId} is ${order.status}. Damaged-item reports apply within 48 hours of delivery.`,
    };
  }
  if (isDamageReportEligible(order, nowMs)) {
    return {
      eligible: true,
      ruleSummary: `Order ${order.orderId} IS within the 48-hour damage-report window. Mention that photos are required for a replacement and call transfer_to_human (DAMAGED_PRODUCT).`,
    };
  }
  return {
    eligible: false,
    ruleSummary: `Order ${order.orderId} is PAST the 48-hour damaged-item window. State the 48-hour rule clearly, promise NO replacement, and offer to connect to a human agent (transfer_to_human with DAMAGED_PRODUCT -> server marks DAMAGED_PAST_48H).`,
  };
}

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
        returnPolicyRule: string;
        damagePolicyRule: string;
      };
      needsReadBack: boolean;
    }
  | {
      ok: false;
      verified: false;
      code:
        | 'MISSING_INPUT'
        | 'MISSING_PHONE_ONLY'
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
  rememberedOrderId?: string | null;
  cancelledOrderIds?: readonly string[];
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
  const candidateOrderId = parsedOrder.orderId ?? params.rememberedOrderId ?? null;

  if (!candidateOrderId) {
    return {
      ok: false,
      verified: false,
      code: 'MISSING_INPUT',
      message:
        'Both a valid order ID (for example ORD-103) and the last 4 digits of the phone number are required before checking an order.',
      countAsFailedAttempt: false,
    };
  }

  if (!parsedPhone.digits) {
    return {
      ok: false,
      verified: false,
      code: 'MISSING_PHONE_ONLY',
      message: `The caller already gave order ID ${candidateOrderId}, but it is NOT verified yet. Ask ONLY for the last 4 digits of their phone number—do NOT ask for their order ID again.`,
      countAsFailedAttempt: false,
    };
  }

  // Anti-hallucination guard: confirm the customer themselves actually spoke both values.
  const customerOrderIds = extractCustomerOrderIds(params.customerUtterances);
  const customerPhones = extractCustomerPhoneLast4s(params.customerUtterances);
  const orderSpokenByCustomer =
    customerOrderIds.includes(candidateOrderId) || candidateOrderId === params.rememberedOrderId;

  if (!orderSpokenByCustomer || !customerPhones.includes(parsedPhone.digits)) {
    return {
      ok: false,
      verified: false,
      code: 'CUSTOMER_MUST_PROVIDE',
      message: orderSpokenByCustomer
        ? `Order ID ${candidateOrderId} is noted, but phone digits are still needed. Ask ONLY for the last 4 digits of their phone number.`
        : 'Ask the customer directly for their order ID and the last 4 digits of their phone number before checking.',
      countAsFailedAttempt: false,
    };
  }

  const nowMs = params.nowMs ?? Date.now();
  const order: AuraOrder | null = getEffectiveServerOrder(
    candidateOrderId,
    params.cancelledOrderIds,
    nowMs,
  );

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

  const returnVerdict = evaluateReturnPolicy(order, nowMs);
  const damageVerdict = evaluateDamageReportPolicy(order, nowMs);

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
      returnEligible: returnVerdict.eligible,
      damageReportEligible: damageVerdict.eligible,
      returnPolicyRule: returnVerdict.ruleSummary,
      damagePolicyRule: damageVerdict.ruleSummary,
    },
    needsReadBack:
      (parsedOrder.orderId ? parsedOrder.needsReadBack : false) || parsedPhone.needsReadBack,
  };
}

export type CancelOrderResult =
  | {
      ok: true;
      code: 'CANCELLED';
      orderId: string;
      reply: string;
    }
  | {
      ok: false;
      code: 'NEEDS_VERIFICATION' | 'NEEDS_CONFIRMATION' | 'NOT_CANCELLABLE';
      orderId: string | null;
      reply: string;
    };

/**
 * Resolves an order from server seed data, applying monotonic Cancelled state ONLY to
 * orders whose authoritative seed status is Processing (never letting client data alter
 * Out for Delivery / Shipped / Delivered statuses).
 */
export function getEffectiveServerOrder(
  orderId: string,
  cancelledOrderIds?: readonly string[],
  nowMs: number = Date.now(),
): AuraOrder | null {
  const seedOrder = getServerSeedOrder(orderId, nowMs);
  if (!seedOrder) {
    return null;
  }
  const cancelledSet = new Set(
    (cancelledOrderIds ?? []).map((id) => id.trim().toUpperCase()).filter(Boolean),
  );
  if (seedOrder.status === 'Processing' && cancelledSet.has(seedOrder.orderId)) {
    return {
      ...seedOrder,
      status: 'Cancelled',
      deliveryEstimate: 'Cancelled',
      notes: 'Order cancelled.',
    };
  }
  return seedOrder;
}

const CONFIRMATION_NEGATION_OR_HEDGE_RE =
  /\b(?:no|nope|nah|don't|do\s+not|dont|not|never|stop|wait|hold\s+on|maybe|later|keep|stay|mat|nahi|nahin|na|ruko|rehne|chhodo|baad)\b|नहीं|मत|रुको|रहने/i;

const CONFIRMATION_AFFIRMATIVE_RE =
  /\b(?:yes|yeah|yep|yup|confirm|confirmed|sure|go\s+ahead|do\s+it|proceed|cancel\s+it|please\s+cancel|haan|han|haanji|hanji|bilkul|kar\s+do|kardo|karo)\b|हाँ|हां|जी|कर\s*दो|कन्फर्म/i;

/**
 * Classifies the customer's turn immediately following a cancellation confirmation question.
 * Negation always wins over affirmative tokens (e.g. "haan, mat karo" -> "declined").
 */
export function classifyConfirmationResponse(utterance: string): 'confirmed' | 'declined' | 'other' {
  const trimmed = utterance.trim();
  if (!trimmed) {
    return 'other';
  }
  if (CONFIRMATION_NEGATION_OR_HEDGE_RE.test(trimmed)) {
    return 'declined';
  }
  if (CONFIRMATION_AFFIRMATIVE_RE.test(trimmed)) {
    return 'confirmed';
  }
  return 'other';
}

export function buildConfirmationQuestion(order: AuraOrder): string {
  return `Just to confirm, would you like me to cancel order ${order.orderId} for ${order.item}? Please say yes to confirm.`;
}

export function buildCancelledSuccessReply(order: AuraOrder): string {
  return `Done. Your order ${order.orderId} for ${order.item} has been cancelled.`;
}

export function buildCannotCancelReply(order: AuraOrder): string {
  if (order.status === 'Out for Delivery') {
    return `I'm sorry, I can't cancel order ${order.orderId} for ${order.item} because it is already Out for Delivery. However, you can refuse the package at your door when it arrives.`;
  }
  if (order.status === 'Shipped') {
    return `I'm sorry, I can't cancel order ${order.orderId} for ${order.item} because it has already Shipped. However, you can refuse the package at your door when it arrives.`;
  }
  if (order.status === 'Delivered') {
    return `I'm sorry, I can't cancel order ${order.orderId} for ${order.item} because it has already been Delivered. If it is unopened within 7 days or arrived damaged within 48 hours, I can help check return options or connect you to a human agent.`;
  }
  return `Order ${order.orderId} for ${order.item} is already Cancelled.`;
}

/**
 * Enforces cancellation business rules strictly in code:
 * 1) Order must be verified in the signed session token (and match requestedOrderId if provided).
 * 2) Order effective status MUST be "Processing".
 * 3) Order must have an active pending confirmation matching this order AND explicit confirmation on this turn.
 */
export function executeCancelOrder(params: {
  verifiedOrderId: string | null;
  requestedOrderId?: string | null;
  pendingCancelOrderId: string | null;
  confirmedOnThisTurn: boolean;
  cancelledOrderIds?: readonly string[];
  nowMs?: number;
}): CancelOrderResult {
  const verifiedId = params.verifiedOrderId?.trim().toUpperCase() || null;
  if (!verifiedId) {
    return {
      ok: false,
      code: 'NEEDS_VERIFICATION',
      orderId: null,
      reply:
        'Before I can cancel an order, I need to verify it first. Please share your order ID and the last 4 digits of your phone number.',
    };
  }

  const parsedRequested = params.requestedOrderId?.trim()
    ? parseOrderId(params.requestedOrderId).orderId
    : null;
  if (parsedRequested && parsedRequested !== verifiedId) {
    return {
      ok: false,
      code: 'NEEDS_VERIFICATION',
      orderId: null,
      reply: `I can only manage one verified order at a time. To check ${parsedRequested}, please share ${parsedRequested} along with the last 4 digits of its phone number.`,
    };
  }

  const order = getEffectiveServerOrder(
    verifiedId,
    params.cancelledOrderIds,
    params.nowMs ?? Date.now(),
  );
  if (!order) {
    return {
      ok: false,
      code: 'NEEDS_VERIFICATION',
      orderId: null,
      reply:
        "I couldn't find that order to cancel. Please share your order ID and the last 4 digits of your phone number.",
    };
  }

  // Rule lives in code: refuse any non-Processing order immediately.
  if (order.status !== 'Processing') {
    return {
      ok: false,
      code: 'NOT_CANCELLABLE',
      orderId: order.orderId,
      reply: buildCannotCancelReply(order),
    };
  }

  const isConfirmedPending =
    params.pendingCancelOrderId?.trim().toUpperCase() === order.orderId &&
    params.confirmedOnThisTurn;

  if (!isConfirmedPending) {
    return {
      ok: false,
      code: 'NEEDS_CONFIRMATION',
      orderId: order.orderId,
      reply: buildConfirmationQuestion(order),
    };
  }

  return {
    ok: true,
    code: 'CANCELLED',
    orderId: order.orderId,
    reply: buildCancelledSuccessReply(order),
  };
}

/**
 * Ensures Aria never claims an order is "cancelled" unless cancel_order succeeded on this turn
 * or the verified order is already in Cancelled state.
 */
export function containsUnauthorizedCancelledClaim(
  reply: string,
  opts: { toolSucceeded: boolean; verifiedOrderStatus: OrderStatus | null },
): boolean {
  if (opts.toolSucceeded || opts.verifiedOrderStatus === 'Cancelled') {
    return false;
  }
  return /\bcancell?ed\b|(?:रद्द|कैंसल)\s*(?:कर\s*दिया|हो\s*गया|है)/i.test(reply);
}

/**
 * Ensures Aria never claims a return was created/approved/scheduled when no return workflow exists.
 */
export function containsUnauthorizedReturnClaim(reply: string): boolean {
  return /\b(?:have|has\s+been|is|was)\s+(?:created|initiated|scheduled|approved|processed|booked)\s+(?:your\s+|a\s+)?return\b|\breturn\s+(?:has\s+been|is|was)\s+(?:created|initiated|scheduled|approved|processed|booked)\b/i.test(
    reply,
  );
}

export type HandoffReasonCode =
  | 'DAMAGED_PRODUCT'
  | 'DAMAGED_PAST_48H'
  | 'CUSTOMER_REQUESTED_HUMAN'
  | 'RETURN_FOLLOWUP'
  | 'OUT_OF_POLICY';

export interface HumanHandoffRecord {
  handedOffAt: string;
  reasonCode: HandoffReasonCode;
  reasonLabel: string;
  verified: boolean;
  customerName: string;
  orderId: string | null;
  summary: string;
}

export interface TransferToHumanResult {
  ok: true;
  handoff: HumanHandoffRecord;
  reply: string;
}

const REASON_LABELS: Record<HandoffReasonCode, string> = {
  DAMAGED_PRODUCT: 'Damaged product report (within 48 hours)',
  DAMAGED_PAST_48H: 'Damaged product report (past 48-hour window)',
  CUSTOMER_REQUESTED_HUMAN: 'Customer requested a human agent',
  RETURN_FOLLOWUP: 'Return eligibility follow-up',
  OUT_OF_POLICY: 'Question outside standard policy',
};

function normalizeHandoffReasonCode(raw: string): HandoffReasonCode {
  const upper = raw.trim().toUpperCase();
  if (upper === 'DAMAGED_PRODUCT') return 'DAMAGED_PRODUCT';
  if (upper === 'DAMAGED_PAST_48H') return 'DAMAGED_PAST_48H';
  if (upper === 'RETURN_FOLLOWUP') return 'RETURN_FOLLOWUP';
  if (upper === 'OUT_OF_POLICY') return 'OUT_OF_POLICY';
  return 'CUSTOMER_REQUESTED_HUMAN';
}

/**
 * Builds a structured, deterministic handoff record solely from server-verified order facts
 * and fixed reason codes (never trusting free-form model text).
 * Unverified callers always receive "Unverified caller" with zero customer or order details.
 */
export function executeTransferToHuman(params: {
  verifiedOrderId: string | null;
  rawReasonCode: string;
  cancelledOrderIds?: readonly string[];
  nowMs?: number;
}): TransferToHumanResult {
  const nowMs = params.nowMs ?? Date.now();
  let reasonCode = normalizeHandoffReasonCode(params.rawReasonCode);

  const verifiedOrder = params.verifiedOrderId
    ? getEffectiveServerOrder(params.verifiedOrderId, params.cancelledOrderIds, nowMs)
    : null;

  if (
    verifiedOrder &&
    (reasonCode === 'DAMAGED_PRODUCT' || reasonCode === 'DAMAGED_PAST_48H')
  ) {
    reasonCode = isDamageReportEligible(verifiedOrder, nowMs)
      ? 'DAMAGED_PRODUCT'
      : 'DAMAGED_PAST_48H';
  }

  const reasonLabel = REASON_LABELS[reasonCode];
  const handedOffAt = new Date(nowMs).toISOString();

  if (!verifiedOrder) {
    const unverifiedSummaries: Record<HandoffReasonCode, string> = {
      DAMAGED_PRODUCT:
        'Unverified caller reported a damaged product; order ID and phone verification still required.',
      DAMAGED_PAST_48H:
        'Unverified caller reported a damaged product; order ID and phone verification still required.',
      RETURN_FOLLOWUP:
        'Unverified caller asked for return assistance; order ID and phone verification still required.',
      OUT_OF_POLICY:
        'Unverified caller raised a question outside standard Aura Skincare policies.',
      CUSTOMER_REQUESTED_HUMAN:
        'Unverified caller asked to speak directly with a human support agent.',
    };

    const reply =
      reasonCode === 'DAMAGED_PRODUCT'
        ? "I'm connecting you to a human support agent now. If it's within 48 hours of delivery, please keep photos ready and have your order ID handy."
        : "I'm connecting you to a human support agent now and sharing your request so you don't need to repeat yourself.";

    return {
      ok: true,
      handoff: {
        handedOffAt,
        reasonCode,
        reasonLabel,
        verified: false,
        customerName: 'Unverified caller',
        orderId: null,
        summary: unverifiedSummaries[reasonCode],
      },
      reply,
    };
  }

  let summary: string;
  let reply: string;

  switch (reasonCode) {
    case 'DAMAGED_PRODUCT':
      summary = `${verifiedOrder.customerName} reported a damaged item on verified order ${verifiedOrder.orderId} (${verifiedOrder.item}, ${verifiedOrder.deliveryEstimate}) within the 48-hour window. Photos required for replacement.`;
      reply =
        "Since your delivery is within the 48-hour window, please keep photos ready for a replacement. I'm connecting you to a human support agent now and sharing your summary so you won't need to repeat yourself.";
      break;
    case 'DAMAGED_PAST_48H':
      summary = `${verifiedOrder.customerName} reported a damaged item on verified order ${verifiedOrder.orderId} (${verifiedOrder.item}, ${verifiedOrder.deliveryEstimate}), past the 48-hour damage window. Escalated for manual review; no replacement promised.`;
      reply =
        "Our damaged-item replacement policy requires reporting within 48 hours of delivery, so I cannot promise a replacement. I'm connecting you to a human support agent now to review your case without making you repeat yourself.";
      break;
    case 'RETURN_FOLLOWUP':
      summary = `${verifiedOrder.customerName} requested return assistance for verified order ${verifiedOrder.orderId} (${verifiedOrder.item}, ${verifiedOrder.deliveryEstimate}).`;
      reply =
        "I'm connecting you to a human support agent now with your verified order details so they can assist with the next steps without you repeating yourself.";
      break;
    case 'OUT_OF_POLICY':
      summary = `${verifiedOrder.customerName} asked a question beyond standard policy on verified order ${verifiedOrder.orderId} (${verifiedOrder.item}, status: ${verifiedOrder.status}).`;
      reply =
        "I'm connecting you to a human support agent now and sharing your summary so you won't need to repeat yourself.";
      break;
    default:
      summary = `${verifiedOrder.customerName} asked to speak with a human agent regarding verified order ${verifiedOrder.orderId} (${verifiedOrder.item}, status: ${verifiedOrder.status}).`;
      reply =
        "I'm connecting you to a human support agent now and sharing your verified order summary so you won't need to repeat yourself.";
      break;
  }

  return {
    ok: true,
    handoff: {
      handedOffAt,
      reasonCode,
      reasonLabel,
      verified: true,
      customerName: verifiedOrder.customerName,
      orderId: verifiedOrder.orderId,
      summary,
    },
    reply,
  };
}
