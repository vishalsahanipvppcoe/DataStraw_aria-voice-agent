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
import {
  getCancelAuthText,
  getCancelledSuccessText,
  getCannotCancelText,
  getConfirmationQuestionText,
  getHandoffReplyText,
  type SupportedReplyLanguage,
} from './localizedReplies.ts';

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

export function buildConfirmationQuestion(
  order: AuraOrder,
  language: SupportedReplyLanguage = 'English',
): string {
  return getConfirmationQuestionText(order, language);
}

export function buildCancelledSuccessReply(
  order: AuraOrder,
  language: SupportedReplyLanguage = 'English',
): string {
  return getCancelledSuccessText(order, language);
}

export function buildCannotCancelReply(
  order: AuraOrder,
  language: SupportedReplyLanguage = 'English',
): string {
  return getCannotCancelText(order, language);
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
  language?: SupportedReplyLanguage;
  nowMs?: number;
}): CancelOrderResult {
  const language = params.language ?? 'English';
  const verifiedId = params.verifiedOrderId?.trim().toUpperCase() || null;
  if (!verifiedId) {
    return {
      ok: false,
      code: 'NEEDS_VERIFICATION',
      orderId: null,
      reply: getCancelAuthText('NEEDS_VERIFICATION', language),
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
      reply: getCancelAuthText('MISMATCH_ORDER', language, parsedRequested),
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
      reply: getCancelAuthText('NOT_FOUND', language),
    };
  }

  // Rule lives in code: refuse any non-Processing order immediately.
  if (order.status !== 'Processing') {
    return {
      ok: false,
      code: 'NOT_CANCELLABLE',
      orderId: order.orderId,
      reply: buildCannotCancelReply(order, language),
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
      reply: buildConfirmationQuestion(order, language),
    };
  }

  return {
    ok: true,
    code: 'CANCELLED',
    orderId: order.orderId,
    reply: buildCancelledSuccessReply(order, language),
  };
}

/**
 * Ensures Aria never claims an order is "cancelled" unless cancel_order succeeded on this turn
 * or the verified order is already in Cancelled state (across English, Hindi, and Hinglish).
 */
export function containsUnauthorizedCancelledClaim(
  reply: string,
  opts: { toolSucceeded: boolean; verifiedOrderStatus: OrderStatus | null },
): boolean {
  if (opts.toolSucceeded || opts.verifiedOrderStatus === 'Cancelled') {
    return false;
  }
  const withoutPolicyOrNegation = reply.replace(
    /\b(?:can|could|may|might|cannot|can't|won't|unable\s+to|has\s+not\s+been|have\s+not\s+been|was\s+not|is\s+not|not|never|hasn't\s+been|haven't\s+been|wasn't|isn't)\s+(?:only\s+|still\s+|ever\s+|yet\s+)?(?:be\s+)?cancell?ed\b/gi,
    ' ',
  );
  const hasEnglishClaim = /\bcancell?ed\b/i.test(withoutPolicyOrNegation);
  const hasHinglishClaim =
    /\b(?:cancel|kancel)\s+(?:kar\s+diya|kar\s+di|ho\s+gaya|ho\s+chuka|ho\s+chuki|kiya\s+gaya)(?:\s+hai)?\b|\border\s+cancel\s+(?:hai|ho\s+gaya)\b/i.test(
      reply,
    );
  const hasHindiClaim =
    /(?:रद्द|कैंसल)\s*(?:कर\s*दिया(?:\s*गया)?(?:\s*है)?|कर\s*दी(?:\s*गई)?(?:\s*है)?|हो\s*गया(?:\s*है)?|हो\s*चुका(?:\s*है)?|हो\s*गई(?:\s*है)?)/i.test(
      reply,
    );
  return hasEnglishClaim || hasHinglishClaim || hasHindiClaim;
}

const DISCOUNT_QUERY_RE =
  /\b(?:discounts?|offers?|coupons?|promo(?:tion|s)?|vouchers?|sale|chhoot|choot)\b|डिस्काउंट|छूट|कूपन|ऑफर|ऑफ़र|प्रोमो/iu;

const EXPLICIT_HUMAN_ASK_RE =
  /\b(?:human|person|agent|representative|manager|executive)\b|ह्यूमन|इंसान|एजेंट|मैनेजर/iu;

/**
 * Identifies discount/offer/coupon policy questions across English, Hinglish, and Hindi,
 * excluding turns where the caller explicitly asks for a human agent.
 */
export function isDiscountPolicyQuestion(utterance: string): boolean {
  return DISCOUNT_QUERY_RE.test(utterance) && !EXPLICIT_HUMAN_ASK_RE.test(utterance);
}

/**
 * Detects invented discount offers, promo percentages, coupon codes, or unnecessary
 * "no policy info / connect to human" claims on discount queries when no manager offer exists.
 */
export function containsInventedDiscountClaim(
  reply: string,
  hasCustomInstructions: boolean,
): boolean {
  if (hasCustomInstructions) {
    return false;
  }
  const hasPromoOrPercentage =
    /\b\d{1,3}\s*%\s*(?:off|discount|cashback|छूट|डिस्काउंट)?\b|₹\s*\d+\s*off\b|\b(?:promo|coupon|voucher)\s*code\b/iu.test(
      reply,
    );
  const hasFalseActiveOffer =
    /\b(?:we\s+(?:currently\s+)?have|you\s+can\s+get|enjoy|avail|apply)\s+(?:a|an|this)?\s*(?:special\s+)?(?:discount|offer|deal|promo)\b|\b(?:currently|abhi)\s+(?:ek\s+)?(?:discount|offer|chhoot)\s+(?:available\s+hai|chal\s+raha\s+hai|mil\s+sakta)\b|(?:अभी|फ़िलहाल).{0,25}(?:डिस्काउंट|ऑफ़र|ऑफर|छूट).{0,15}(?:उपलब्ध|मिल\s*सकता|चल\s*रहा)/iu.test(
      reply,
    );
  return hasPromoOrPercentage || hasFalseActiveOffer;
}

/**
 * Ensures Aria never claims a return was created/approved/scheduled when no return workflow exists
 * (across English, Hindi, and Hinglish).
 */
export function containsUnauthorizedReturnClaim(reply: string): boolean {
  const hasEnglishClaim =
    /\b(?:have|has\s+been|is|was)\s+(?:created|initiated|scheduled|approved|processed|booked|registered|raised)\s+(?:your\s+|a\s+)?return\b|\breturn\s+(?:has\s+been|is|was)\s+(?:created|initiated|scheduled|approved|processed|booked|registered|raised)\b/i.test(
      reply,
    );
  const hasHinglishClaim =
    /\breturn\s+(?:create|initiate|schedule|approve|process|book|register|raise)\s+(?:kar\s+diya|kar\s+di|ho\s+gaya|kar\s+diya\s+hai)\b|\b(?:aapka\s+)?return\s+(?:ban|approve|process|book)\s+(?:gaya|ho\s+gaya)\b/i.test(
      reply,
    );
  const hasHindiClaim =
    /(?:रिटर्न|वापसी)\s*(?:बना\s*दिया|शुरू\s*कर\s*दिया|मंज़ूर\s*कर\s*दिया|बुक\s*कर\s*दिया|दर्ज\s*कर\s*दिया|स्वीकृत\s*कर\s*दिया|हो\s*गया)/i.test(
      reply,
    );
  return hasEnglishClaim || hasHinglishClaim || hasHindiClaim;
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
  language?: SupportedReplyLanguage;
  nowMs?: number;
}): TransferToHumanResult {
  const language = params.language ?? 'English';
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

    const reply = getHandoffReplyText({ verified: false, reasonCode, language });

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

  switch (reasonCode) {
    case 'DAMAGED_PRODUCT':
      summary = `${verifiedOrder.customerName} reported a damaged item on verified order ${verifiedOrder.orderId} (${verifiedOrder.item}, ${verifiedOrder.deliveryEstimate}) within the 48-hour window. Photos required for replacement.`;
      break;
    case 'DAMAGED_PAST_48H':
      summary = `${verifiedOrder.customerName} reported a damaged item on verified order ${verifiedOrder.orderId} (${verifiedOrder.item}, ${verifiedOrder.deliveryEstimate}), past the 48-hour damage window. Escalated for manual review; no replacement promised.`;
      break;
    case 'RETURN_FOLLOWUP':
      summary = `${verifiedOrder.customerName} requested return assistance for verified order ${verifiedOrder.orderId} (${verifiedOrder.item}, ${verifiedOrder.deliveryEstimate}).`;
      break;
    case 'OUT_OF_POLICY':
      summary = `${verifiedOrder.customerName} asked a question beyond standard policy on verified order ${verifiedOrder.orderId} (${verifiedOrder.item}, status: ${verifiedOrder.status}).`;
      break;
    default:
      summary = `${verifiedOrder.customerName} asked to speak with a human agent regarding verified order ${verifiedOrder.orderId} (${verifiedOrder.item}, status: ${verifiedOrder.status}).`;
      break;
  }

  const reply = getHandoffReplyText({ verified: true, reasonCode, language });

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
