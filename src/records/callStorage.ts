import type { ConversationMessage } from '../call/voiceLoop.ts';
import type { HumanHandoffRecord } from '../../shared/orderTools.ts';
import type { ReplyLength, VoiceTone } from '../settings/voiceSettings.ts';
import type { SupportedReplyLanguage } from '../../shared/localizedReplies.ts';

export const CALL_RECORDS_STORAGE_KEY = 'aura_skincare_call_records_v1';
export const MAX_STORED_CALL_RECORDS = 50;

export type CallCustomerIntent =
  | 'ORDER_STATUS'
  | 'CANCEL_ORDER'
  | 'DAMAGED_ITEM'
  | 'RETURN_REQUEST'
  | 'HUMAN_HANDOFF'
  | 'POLICY_INQUIRY'
  | 'CALL_FAILED'
  | 'GENERAL_INQUIRY';

export type CallResolutionStatus = 'RESOLVED' | 'TRANSFERRED' | 'FAILED' | 'UNRESOLVED';

export type CallEndReason = 'completed' | 'failed_start' | 'dropped_error';

export type CallChannel = 'voice' | 'typed' | 'voice_and_typed';

export interface StructuredCallRecord {
  call_id: string;
  started_at: string;
  ended_at: string;
  end_reason: CallEndReason;
  channel?: CallChannel;
  ended_by_silence?: boolean;
  customer_intent: CallCustomerIntent;
  order_id: string | null;
  customer_verified: boolean;
  resolution_status: CallResolutionStatus;
  tools_used: string[];
  handed_off_to_human: boolean;
  handoff_record: HumanHandoffRecord | null;
  language: SupportedReplyLanguage;
  customer_sentiment: 'POSITIVE' | 'NEUTRAL' | 'FRUSTRATED';
  voice_settings: {
    speed: number;
    tone: VoiceTone;
    reply_length: ReplyLength;
  };
  call_summary: string;
  transcript: ConversationMessage[];
}

export interface StorageLike {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
}

export interface LoadCallRecordsResult {
  records: StructuredCallRecord[];
  storageWarning: string | null;
}

export interface SaveCallRecordsResult {
  ok: boolean;
  records: StructuredCallRecord[];
  storageWarning: string | null;
}

function getBrowserStorage(provided?: StorageLike | null): StorageLike | null {
  if (provided !== undefined) {
    return provided;
  }
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis) {
      return globalThis.localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

function isValidCallRecord(value: unknown): value is StructuredCallRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const rec = value as Record<string, unknown>;
  return (
    typeof rec.call_id === 'string' &&
    rec.call_id.length > 0 &&
    typeof rec.started_at === 'string' &&
    typeof rec.ended_at === 'string' &&
    typeof rec.customer_intent === 'string' &&
    typeof rec.customer_verified === 'boolean' &&
    typeof rec.resolution_status === 'string' &&
    Array.isArray(rec.tools_used) &&
    typeof rec.handed_off_to_human === 'boolean' &&
    typeof rec.call_summary === 'string' &&
    Array.isArray(rec.transcript)
  );
}

export function loadCallRecords(storage?: StorageLike | null): LoadCallRecordsResult {
  const store = getBrowserStorage(storage);
  if (!store) {
    return {
      records: [],
      storageWarning: 'Browser localStorage is unavailable; call history is in memory only.',
    };
  }

  let raw: string | null = null;
  try {
    raw = store.getItem(CALL_RECORDS_STORAGE_KEY);
  } catch {
    return {
      records: [],
      storageWarning: 'Could not read saved call history from browser storage.',
    };
  }

  if (raw === null || raw.trim() === '') {
    return { records: [], storageWarning: null };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      records: [],
      storageWarning: 'Saved call history JSON was invalid; started with an empty list safely.',
    };
  }

  if (!Array.isArray(parsed)) {
    return {
      records: [],
      storageWarning: 'Saved call history had an unexpected format; started safely.',
    };
  }

  const valid = parsed.filter(isValidCallRecord).slice(0, MAX_STORED_CALL_RECORDS);
  return { records: valid, storageWarning: null };
}

export function saveCallRecord(
  record: StructuredCallRecord,
  storage?: StorageLike | null,
): SaveCallRecordsResult {
  const current = loadCallRecords(storage);
  const deduped = current.records.filter((r) => r.call_id !== record.call_id);
  const nextRecords = [record, ...deduped].slice(0, MAX_STORED_CALL_RECORDS);

  const store = getBrowserStorage(storage);
  if (!store) {
    return {
      ok: false,
      records: nextRecords,
      storageWarning: 'Browser localStorage is unavailable; call record kept in memory only.',
    };
  }

  try {
    store.setItem(CALL_RECORDS_STORAGE_KEY, JSON.stringify(nextRecords));
    return { ok: true, records: nextRecords, storageWarning: null };
  } catch {
    return {
      ok: false,
      records: nextRecords,
      storageWarning: 'Browser storage is full (quota exceeded); call record kept in memory only.',
    };
  }
}

export function formatNextCallId(existingRecords: readonly StructuredCallRecord[]): string {
  let maxNum = existingRecords.length;
  for (const rec of existingRecords) {
    const match = rec.call_id.match(/^CALL-(\d+)$/i);
    if (match) {
      const parsed = Number.parseInt(match[1], 10);
      if (Number.isFinite(parsed) && parsed > maxNum) {
        maxNum = parsed;
      }
    }
  }
  return `CALL-${String(maxNum + 1).padStart(4, '0')}`;
}
