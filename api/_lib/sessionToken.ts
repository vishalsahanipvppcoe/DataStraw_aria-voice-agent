import { createHmac, timingSafeEqual } from 'node:crypto';
import type { SupportedReplyLanguage } from '../../shared/localizedReplies.ts';

export const SESSION_TTL_MS = 15 * 60 * 1000; // 15 minutes per call

export interface SessionState {
  callSessionId: string;
  verifiedOrderId: string | null; // Strictly one verified order at a time
  rememberedOrderId: string | null; // Unverified caller-mentioned candidate order ID only
  lastDetectedLanguage?: SupportedReplyLanguage | null;
  failedAttempts: number;
  pendingCancelOrderId: string | null;
  cancelledOrderIds: string[];
  exp: number;
}

export type SignSessionInput = {
  callSessionId: string;
  verifiedOrderId: string | null;
  rememberedOrderId?: string | null;
  lastDetectedLanguage?: SupportedReplyLanguage | null;
  failedAttempts: number;
  pendingCancelOrderId?: string | null;
  cancelledOrderIds?: readonly string[];
};

/**
 * Derives a dedicated HMAC signing key from GEMINI_API_KEY using domain separation,
 * so the raw API key is never used directly as the HMAC key.
 */
export function deriveSessionSigningKey(apiKey: string): Buffer {
  return createHmac('sha256', apiKey)
    .update('aura-skincare-aria-session-token-key-v1')
    .digest();
}

export function signSessionToken(
  state: SignSessionInput,
  apiKey: string,
  nowMs: number = Date.now(),
  ttlMs: number = SESSION_TTL_MS,
): string {
  const payload: SessionState = {
    callSessionId: state.callSessionId,
    verifiedOrderId: state.verifiedOrderId,
    rememberedOrderId: state.rememberedOrderId ?? null,
    ...(state.lastDetectedLanguage ? { lastDetectedLanguage: state.lastDetectedLanguage } : {}),
    failedAttempts: Math.max(0, Math.floor(state.failedAttempts)),
    pendingCancelOrderId: state.pendingCancelOrderId ?? null,
    cancelledOrderIds: [...new Set((state.cancelledOrderIds ?? []).map((id) => id.trim().toUpperCase()).filter(Boolean))],
    exp: nowMs + ttlMs,
  };
  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const key = deriveSessionSigningKey(apiKey);
  const sig = createHmac('sha256', key).update(encodedPayload).digest('base64url');
  return `${encodedPayload}.${sig}`;
}

export function verifySessionToken(
  token: string | null | undefined,
  expectedCallSessionId: string,
  apiKey: string,
  nowMs: number = Date.now(),
): SessionState | null {
  if (!token || typeof token !== 'string') {
    return null;
  }
  const parts = token.split('.');
  if (parts.length !== 2) {
    return null;
  }
  const [encodedPayload, sig] = parts;
  if (!encodedPayload || !sig) {
    return null;
  }

  const key = deriveSessionSigningKey(apiKey);
  const expectedSig = createHmac('sha256', key).update(encodedPayload).digest('base64url');
  const sigBuf = Buffer.from(sig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expectedBuf.length || !timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  if (
    typeof obj.callSessionId !== 'string' ||
    obj.callSessionId !== expectedCallSessionId ||
    typeof obj.exp !== 'number' ||
    nowMs > obj.exp ||
    typeof obj.failedAttempts !== 'number' ||
    (obj.verifiedOrderId !== null && typeof obj.verifiedOrderId !== 'string') ||
    (obj.rememberedOrderId !== undefined &&
      obj.rememberedOrderId !== null &&
      typeof obj.rememberedOrderId !== 'string') ||
    (obj.pendingCancelOrderId !== undefined &&
      obj.pendingCancelOrderId !== null &&
      typeof obj.pendingCancelOrderId !== 'string') ||
    (obj.cancelledOrderIds !== undefined &&
      (!Array.isArray(obj.cancelledOrderIds) ||
        obj.cancelledOrderIds.some((id) => typeof id !== 'string')))
  ) {
    return null;
  }

  return {
    callSessionId: obj.callSessionId,
    verifiedOrderId: obj.verifiedOrderId,
    rememberedOrderId:
      typeof obj.rememberedOrderId === 'string' ? obj.rememberedOrderId : null,
    ...(obj.lastDetectedLanguage === 'English' ||
    obj.lastDetectedLanguage === 'Hindi' ||
    obj.lastDetectedLanguage === 'Hinglish'
      ? { lastDetectedLanguage: obj.lastDetectedLanguage }
      : {}),
    failedAttempts: Math.max(0, Math.floor(obj.failedAttempts)),
    pendingCancelOrderId:
      typeof obj.pendingCancelOrderId === 'string' ? obj.pendingCancelOrderId : null,
    cancelledOrderIds: Array.isArray(obj.cancelledOrderIds)
      ? [
          ...new Set(
            obj.cancelledOrderIds.map((id) => String(id).trim().toUpperCase()).filter(Boolean),
          ),
        ]
      : [],
    exp: obj.exp,
  };
}
