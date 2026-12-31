import type { CallRecordSnapshotSource } from '../call/voiceLoop.ts';
import type { SupportedReplyLanguage } from '../../shared/localizedReplies.ts';
import type { VoiceSettings } from '../settings/voiceSettings.ts';
import {
  formatNextCallId,
  type CallCustomerIntent,
  type CallResolutionStatus,
  type StructuredCallRecord,
} from './callStorage.ts';

function inferSentiment(params: {
  source: CallRecordSnapshotSource;
  hasErrors: boolean;
  resolutionStatus: CallResolutionStatus;
}): 'POSITIVE' | 'NEUTRAL' | 'FRUSTRATED' {
  const { source, hasErrors, resolutionStatus } = params;
  if (
    source.handoff?.reasonCode === 'DAMAGED_PRODUCT' ||
    source.handoff?.reasonCode === 'DAMAGED_PAST_48H' ||
    resolutionStatus === 'FAILED' ||
    hasErrors
  ) {
    return 'FRUSTRATED';
  }
  const combinedCustomer = source.transcript
    .filter((m) => m.speaker === 'customer')
    .map((m) => m.text.toLowerCase())
    .join(' ');

  if (/\b(?:thank|thanks|great|helpful|awesome|dhanyavaad|shukriya)\b/.test(combinedCustomer)) {
    return 'POSITIVE';
  }
  return 'NEUTRAL';
}

function inferCustomerIntent(params: {
  toolsUsed: readonly string[];
  handoffReasonCode: string | null;
  transcriptTexts: string;
}): CallCustomerIntent {
  const { toolsUsed, handoffReasonCode, transcriptTexts } = params;
  if (handoffReasonCode === 'DAMAGED_PRODUCT' || handoffReasonCode === 'DAMAGED_PAST_48H') {
    return 'DAMAGED_ITEM';
  }
  if (handoffReasonCode === 'RETURN_FOLLOWUP') {
    return 'RETURN_REQUEST';
  }
  if (toolsUsed.includes('cancel_order')) {
    return 'CANCEL_ORDER';
  }
  if (toolsUsed.includes('transfer_to_human')) {
    return 'HUMAN_HANDOFF';
  }
  if (toolsUsed.includes('get_order_details')) {
    return 'ORDER_STATUS';
  }
  if (/\b(?:broken|damaged|cracked|leaking|toota|kharab)\b/i.test(transcriptTexts)) {
    return 'DAMAGED_ITEM';
  }
  if (/\b(?:return|refund|wapas|exchange)\b/i.test(transcriptTexts)) {
    return 'RETURN_REQUEST';
  }
  if (
    /\b(?:shipping|cod|delivery|policy|offer|discount|coupon|promo|chhoot|choot|cash)\b|डिस्काउंट|छूट|ऑफर|ऑफ़र|कूपन|शिपिंग/iu.test(
      transcriptTexts,
    )
  ) {
    return 'POLICY_INQUIRY';
  }
  return 'GENERAL_INQUIRY';
}

/**
 * Builds a structured call record strictly from server events (verifiedOrderId,
 * cancelledOrderId, toolsUsed, handoff, detectedLanguage) so client guesses never enter records.
 */
export function buildStructuredCallRecord(params: {
  existingRecords: readonly StructuredCallRecord[];
  source: CallRecordSnapshotSource;
}): StructuredCallRecord {
  const { existingRecords, source } = params;
  const call_id = formatNextCallId(existingRecords);

  // Derive authoritative facts exclusively from serverEvents (and controller snapshot populated by them)
  const serverVerifiedOrderIds = source.serverEvents
    .map((ev) => ev.verifiedOrderId)
    .filter((id): id is string => typeof id === 'string' && id.length > 0);
  const serverCancelledIds = source.serverEvents
    .map((ev) => ev.cancelledOrderId)
    .filter((id): id is string => typeof id === 'string' && id.length > 0);
  const toolsSet = new Set<string>();
  let serverHandoff = source.handoff;
  let lastLanguage: SupportedReplyLanguage = source.language;

  for (const ev of source.serverEvents) {
    for (const tool of ev.toolsUsed) {
      toolsSet.add(tool);
    }
    if (ev.handoff) {
      serverHandoff = ev.handoff;
    }
    if (ev.detectedLanguage) {
      lastLanguage = ev.detectedLanguage;
    }
  }
  for (const tool of source.toolsUsed) {
    toolsSet.add(tool);
  }

  const tools_used = [...toolsSet];
  const customer_verified =
    serverVerifiedOrderIds.length > 0 || serverHandoff?.verified === true;
  const order_id = customer_verified
    ? serverCancelledIds[serverCancelledIds.length - 1] ??
      (serverHandoff?.verified ? serverHandoff.orderId : null) ??
      serverVerifiedOrderIds[serverVerifiedOrderIds.length - 1] ??
      source.verifiedOrderId ??
      null
    : null;
  const handed_off_to_human = serverHandoff !== null || tools_used.includes('transfer_to_human');

  const errorEvents = source.serverEvents.filter((ev) => !ev.ok);
  const successEvents = source.serverEvents.filter((ev) => ev.ok);
  const lastSuccessEvent =
    successEvents.length > 0 ? successEvents[successEvents.length - 1] : null;
  const hasUnconfirmedPendingCancel =
    serverCancelledIds.length === 0 &&
    typeof lastSuccessEvent?.pendingCancelOrderId === 'string' &&
    lastSuccessEvent.pendingCancelOrderId.length > 0;
  const customerMessages = source.transcript.filter((m) => m.speaker === 'customer');
  const customerText = customerMessages.map((m) => m.text).join(' ');

  let resolution_status: CallResolutionStatus;
  let end_reason: StructuredCallRecord['end_reason'] = 'completed';

  if (handed_off_to_human) {
    resolution_status = 'TRANSFERRED';
  } else if (serverCancelledIds.length > 0) {
    resolution_status = 'RESOLVED';
  } else if (
    errorEvents.length > 0 &&
    (successEvents.length === 0 || !source.serverEvents[source.serverEvents.length - 1]?.ok)
  ) {
    resolution_status = 'FAILED';
    end_reason = 'dropped_error';
  } else if (customerMessages.length === 0 || hasUnconfirmedPendingCancel) {
    resolution_status = 'UNRESOLVED';
  } else if (successEvents.length > 0) {
    resolution_status = 'RESOLVED';
  } else {
    resolution_status = 'UNRESOLVED';
  }

  const customer_intent =
    resolution_status === 'FAILED' && successEvents.length === 0
      ? 'CALL_FAILED'
      : inferCustomerIntent({
          toolsUsed: tools_used,
          handoffReasonCode: serverHandoff?.reasonCode ?? null,
          transcriptTexts: customerText,
        });

  let call_summary: string;
  if (serverHandoff) {
    call_summary = serverHandoff.summary;
  } else if (serverCancelledIds.length > 0) {
    const cancelledId = serverCancelledIds[serverCancelledIds.length - 1];
    call_summary = `Customer verified ${cancelledId} and cancelled the Processing order.`;
  } else if (hasUnconfirmedPendingCancel && lastSuccessEvent?.pendingCancelOrderId) {
    call_summary = `Customer verified ${lastSuccessEvent.pendingCancelOrderId} and requested cancellation, but ended before confirming.`;
  } else if (customer_verified && order_id) {
    call_summary = `Customer verified ${order_id} and received order details.`;
  } else if (resolution_status === 'FAILED') {
    const lastErr = errorEvents[errorEvents.length - 1]?.error ?? 'AI service error.';
    call_summary = `Call encountered an unhandled error: ${lastErr}`;
  } else if (source.endedBySilence) {
    const firstTopic = customerMessages[0]?.text.trim();
    call_summary = firstTopic
      ? `Caller asked about "${firstTopic.slice(0, 80)}${firstTopic.length > 80 ? '...' : ''}", later went silent, and Aria ended the call politely after one check-in.`
      : 'Caller remained silent; Aria checked in once and ended the call politely.';
  } else if (customerMessages.length === 0) {
    call_summary = 'Caller ended the call before speaking.';
  } else {
    call_summary = `Caller asked a ${customer_intent.toLowerCase().replace('_', ' ')} question and received policy guidance.`;
  }

  return {
    call_id,
    started_at: source.startedAtIso,
    ended_at: source.endedAtIso,
    end_reason,
    channel: source.channel ?? 'voice',
    ended_by_silence: source.endedBySilence === true,
    customer_intent,
    order_id,
    customer_verified,
    resolution_status,
    tools_used,
    handed_off_to_human,
    handoff_record: serverHandoff,
    language: lastLanguage,
    customer_sentiment: inferSentiment({
      source,
      hasErrors: errorEvents.length > 0,
      resolutionStatus: resolution_status,
    }),
    voice_settings: {
      speed: source.voiceSettings.speed,
      tone: source.voiceSettings.tone,
      reply_length: source.voiceSettings.replyLength,
    },
    call_summary,
    transcript: source.transcript,
  };
}

/**
 * Builds a FAILED structured call record when Start Call fails (mic blocked or server down).
 */
export function buildFailedStartCallRecord(params: {
  existingRecords: readonly StructuredCallRecord[];
  errorMessage: string;
  voiceSettings: VoiceSettings;
  nowIso?: string;
}): StructuredCallRecord {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const language: SupportedReplyLanguage =
    params.voiceSettings.language === 'Auto-detect' ? 'English' : params.voiceSettings.language;

  return {
    call_id: formatNextCallId(params.existingRecords),
    started_at: nowIso,
    ended_at: nowIso,
    end_reason: 'failed_start',
    channel: 'voice',
    ended_by_silence: false,
    customer_intent: 'CALL_FAILED',
    order_id: null,
    customer_verified: false,
    resolution_status: 'FAILED',
    tools_used: [],
    handed_off_to_human: false,
    handoff_record: null,
    language,
    customer_sentiment: 'FRUSTRATED',
    voice_settings: {
      speed: params.voiceSettings.speed,
      tone: params.voiceSettings.tone,
      reply_length: params.voiceSettings.replyLength,
    },
    call_summary: `Call failed before connecting: ${params.errorMessage}`,
    transcript: [
      {
        id: 1,
        speaker: 'aria',
        kind: 'error',
        text: params.errorMessage,
        timestamp: new Date(nowIso).toLocaleTimeString('en-IN', { hour12: false }),
      },
    ],
  };
}
