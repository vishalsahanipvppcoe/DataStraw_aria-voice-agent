import type {
  CallChannel,
  CallCustomerIntent,
  CallResolutionStatus,
  StructuredCallRecord,
} from '../records/callStorage.ts';

export interface PercentageMetric {
  count: number;
  total: number;
  pct: number;
  fractionLabel: string;
}

export interface ReasonMetric {
  intent: CallCustomerIntent;
  label: string;
  count: number;
  total: number;
  pct: number;
  fractionLabel: string;
}

export interface FollowUpCallItem {
  callId: string;
  startedAt: string;
  intent: CallCustomerIntent;
  intentLabel: string;
  orderId: string | null;
  resolutionStatus: CallResolutionStatus;
  channel: CallChannel;
  channelLabel: string;
  summary: string;
}

export interface DashboardMetrics {
  totalStoredRecords: number;
  voiceCallsHandled: number;
  failedStarts: number;
  typedChats: number;
  voiceAndTypedCount: number;
  resolved: PercentageMetric;
  needsFollowUp: PercentageMetric;
  transferred: PercentageMetric;
  failedMidCall: PercentageMetric;
  unresolved: PercentageMetric;
  silenceOnlyCalls: number;
  topReasons: ReasonMetric[];
  followUpCalls: FollowUpCallItem[];
}

const VALID_INTENTS: ReadonlySet<CallCustomerIntent> = new Set([
  'ORDER_STATUS',
  'CANCEL_ORDER',
  'DAMAGED_ITEM',
  'RETURN_REQUEST',
  'HUMAN_HANDOFF',
  'POLICY_INQUIRY',
  'CALL_FAILED',
  'GENERAL_INQUIRY',
]);

const VALID_STATUSES: ReadonlySet<CallResolutionStatus> = new Set([
  'RESOLVED',
  'TRANSFERRED',
  'FAILED',
  'UNRESOLVED',
]);

export function formatIntentLabel(intent: CallCustomerIntent): string {
  switch (intent) {
    case 'ORDER_STATUS':
      return 'Order Status';
    case 'CANCEL_ORDER':
      return 'Cancel Order';
    case 'DAMAGED_ITEM':
      return 'Damaged Item';
    case 'RETURN_REQUEST':
      return 'Return Request';
    case 'HUMAN_HANDOFF':
      return 'Human Handoff';
    case 'POLICY_INQUIRY':
      return 'Policy Inquiry';
    case 'CALL_FAILED':
      return 'Call Failed';
    default:
      return 'General Inquiry';
  }
}

export function formatChannelLabel(channel?: CallChannel): string {
  switch (channel) {
    case 'typed':
      return 'Typed Chat';
    case 'voice_and_typed':
      return 'Voice + Typed';
    default:
      return 'Voice Call';
  }
}

function makePercentageMetric(count: number, total: number): PercentageMetric {
  const safeTotal = Math.max(0, total);
  const safeCount = Math.max(0, Math.min(count, safeTotal));
  const pct = safeTotal > 0 ? Math.round((safeCount / safeTotal) * 100) : 0;
  return {
    count: safeCount,
    total: safeTotal,
    pct,
    fractionLabel: `${safeCount} of ${safeTotal}`,
  };
}

function hasCustomerInput(record: Record<string, unknown>): boolean {
  if (!Array.isArray(record.transcript)) {
    return false;
  }
  return record.transcript.some(
    (entry) =>
      typeof entry === 'object' &&
      entry !== null &&
      (entry as { speaker?: unknown }).speaker === 'customer' &&
      typeof (entry as { text?: unknown }).text === 'string' &&
      ((entry as { text: string }).text.trim().length > 0),
  );
}

function safeChannel(value: unknown): CallChannel {
  if (value === 'typed' || value === 'voice_and_typed' || value === 'voice') {
    return value;
  }
  return 'voice';
}

function safeIntent(value: unknown): CallCustomerIntent {
  return typeof value === 'string' && VALID_INTENTS.has(value as CallCustomerIntent)
    ? (value as CallCustomerIntent)
    : 'GENERAL_INQUIRY';
}

function safeStatus(value: unknown): CallResolutionStatus {
  return typeof value === 'string' && VALID_STATUSES.has(value as CallResolutionStatus)
    ? (value as CallResolutionStatus)
    : 'UNRESOLVED';
}

/**
 * Computes manager dashboard KPIs from browser-local saved records.
 * Safely tolerates missing, old, or malformed entries without crashing.
 */
export function computeDashboardMetrics(
  rawRecords: readonly StructuredCallRecord[],
): DashboardMetrics {
  const list = Array.isArray(rawRecords) ? rawRecords : [];

  let totalStoredRecords = 0;
  let failedStarts = 0;
  let typedChats = 0;
  let voiceCallsHandled = 0;
  let voiceAndTypedCount = 0;
  let resolvedCount = 0;
  let transferredCount = 0;
  let failedMidCallCount = 0;
  let unresolvedCount = 0;
  let silenceOnlyCalls = 0;

  const reasonCounts = new Map<CallCustomerIntent, number>();
  const followUpCalls: FollowUpCallItem[] = [];

  for (const item of list) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      continue;
    }
    const raw = item as unknown as Record<string, unknown>;
    const callId = typeof raw.call_id === 'string' && raw.call_id.trim() ? raw.call_id.trim() : null;
    if (!callId) {
      continue;
    }
    totalStoredRecords += 1;

    const endReason = typeof raw.end_reason === 'string' ? raw.end_reason : 'completed';
    const channel = safeChannel(raw.channel);
    const intent = safeIntent(raw.customer_intent);
    const startedAt = typeof raw.started_at === 'string' ? raw.started_at : '';
    const orderId = typeof raw.order_id === 'string' && raw.order_id.trim() ? raw.order_id.trim() : null;
    const summary =
      typeof raw.call_summary === 'string' && raw.call_summary.trim()
        ? raw.call_summary.trim()
        : 'Saved call record.';

    // 1. Attempts that never connected (mic blocked, server unreachable) stay separate from Calls Handled.
    if (endReason === 'failed_start') {
      failedStarts += 1;
      continue;
    }

    const rawStatus = safeStatus(raw.resolution_status);
    const handedOff = raw.handed_off_to_human === true;
    const endedBySilence = raw.ended_by_silence === true;
    const customerSpoke = hasCustomerInput(raw);

    // 3. Nothing asked (silence-only / zero customer messages) can never be counted as Resolved.
    let effectiveStatus: CallResolutionStatus = rawStatus;
    if (effectiveStatus === 'RESOLVED' && (!customerSpoke || endedBySilence && !customerSpoke)) {
      effectiveStatus = 'UNRESOLVED';
    }
    if (handedOff && effectiveStatus !== 'FAILED') {
      effectiveStatus = 'TRANSFERRED';
    }

    // 2. Typed chats are tracked separately and never counted as voice calls handled.
    if (channel === 'typed') {
      typedChats += 1;
      if (effectiveStatus !== 'RESOLVED') {
        followUpCalls.push({
          callId,
          startedAt,
          intent,
          intentLabel: formatIntentLabel(intent),
          orderId,
          resolutionStatus: effectiveStatus,
          channel,
          channelLabel: formatChannelLabel(channel),
          summary,
        });
      }
      continue;
    }

    voiceCallsHandled += 1;
    if (channel === 'voice_and_typed') {
      voiceAndTypedCount += 1;
    }
    if (endedBySilence && !customerSpoke) {
      silenceOnlyCalls += 1;
    }

    reasonCounts.set(intent, (reasonCounts.get(intent) ?? 0) + 1);

    if (effectiveStatus === 'RESOLVED') {
      resolvedCount += 1;
    } else {
      if (effectiveStatus === 'TRANSFERRED') {
        transferredCount += 1;
      } else if (effectiveStatus === 'FAILED') {
        failedMidCallCount += 1;
      } else {
        unresolvedCount += 1;
      }

      followUpCalls.push({
        callId,
        startedAt,
        intent,
        intentLabel: formatIntentLabel(intent),
        orderId,
        resolutionStatus: effectiveStatus,
        channel,
        channelLabel: formatChannelLabel(channel),
        summary,
      });
    }
  }

  const followUpVoiceCount = transferredCount + failedMidCallCount + unresolvedCount;

  const topReasons: ReasonMetric[] = [...reasonCounts.entries()]
    .map(([intent, count]) => ({
      intent,
      label: formatIntentLabel(intent),
      ...makePercentageMetric(count, voiceCallsHandled),
    }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));

  return {
    totalStoredRecords,
    voiceCallsHandled,
    failedStarts,
    typedChats,
    voiceAndTypedCount,
    resolved: makePercentageMetric(resolvedCount, voiceCallsHandled),
    needsFollowUp: makePercentageMetric(followUpVoiceCount, voiceCallsHandled),
    transferred: makePercentageMetric(transferredCount, voiceCallsHandled),
    failedMidCall: makePercentageMetric(failedMidCallCount, voiceCallsHandled),
    unresolved: makePercentageMetric(unresolvedCount, voiceCallsHandled),
    silenceOnlyCalls,
    topReasons,
    followUpCalls,
  };
}
