import { useEffect, useRef, useState } from 'react';
import { formatChannelLabel } from '../dashboard/dashboardMetrics.ts';
import type { StructuredCallRecord } from '../records/callStorage.ts';

export interface CallHistoryPanelProps {
  records: readonly StructuredCallRecord[];
  storageWarning: string | null;
  selectedCallId?: string | null;
  onSelectCallId?: (callId: string) => void;
}

function formatResolutionBadgeClass(status: StructuredCallRecord['resolution_status']): string {
  switch (status) {
    case 'RESOLVED':
      return 'badge ok';
    case 'TRANSFERRED':
      return 'badge warn';
    case 'FAILED':
      return 'badge fail';
    default:
      return 'badge';
  }
}

export function CallRecordDetailCard({ record }: { record: StructuredCallRecord }) {
  const [copiedCallId, setCopiedCallId] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const copied = copiedCallId === record.call_id;

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const structuredJson = {
    call_id: record.call_id,
    channel: record.channel ?? 'voice',
    ended_by_silence: record.ended_by_silence ?? false,
    customer_intent: record.customer_intent,
    order_id: record.order_id,
    customer_verified: record.customer_verified,
    resolution_status: record.resolution_status,
    tools_used: record.tools_used,
    handed_off_to_human: record.handed_off_to_human,
    language: record.language,
    customer_sentiment: record.customer_sentiment,
    voice_settings: record.voice_settings,
    call_summary: record.call_summary,
  };

  const formattedJson = JSON.stringify(structuredJson, null, 2);

  const handleCopyJson = () => {
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return;
    const callId = record.call_id;
    void navigator.clipboard.writeText(formattedJson).then(
      () => {
        setCopiedCallId(callId);
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current);
        }
        copyTimerRef.current = window.setTimeout(() => {
          setCopiedCallId(null);
          copyTimerRef.current = null;
        }, 1500);
      },
      () => {},
    );
  };

  return (
    <div className="call-detail-box">
      <div className="orders-header-row">
        <div>
          <strong>{record.call_id}</strong> — {record.customer_intent}
          <div className="muted small">
            {new Date(record.started_at).toLocaleString('en-IN')} | {record.language} | Sentiment:{' '}
            {record.customer_sentiment}
          </div>
        </div>
        <div className="followup-badges">
          <span className="badge neutral">{formatChannelLabel(record.channel)}</span>
          <span className={formatResolutionBadgeClass(record.resolution_status)}>
            {record.resolution_status}
          </span>
        </div>
      </div>

      <p className="small">
        <strong>Verified:</strong> {record.customer_verified ? 'Yes' : 'No'} |{' '}
        <strong>Order ID:</strong> {record.order_id ?? 'None'} | <strong>Tools used:</strong>{' '}
        {record.tools_used.length > 0 ? record.tools_used.join(', ') : 'None'} |{' '}
        <strong>Human handoff:</strong> {record.handed_off_to_human ? 'Yes' : 'No'}
      </p>

      <p className="small">
        <strong>Summary:</strong> {record.call_summary}
      </p>

      {record.handoff_record && (
        <div className="handoff-card">
          <strong>Handoff Detail ({record.handoff_record.reasonCode})</strong>
          <p className="small">
            {record.handoff_record.customerName} — {record.handoff_record.summary}
          </p>
        </div>
      )}

      <div className="columns-two">
        <div>
          <div className="record-section-header">
            <h4>Transcript ({record.transcript.length})</h4>
          </div>
          {record.transcript.length === 0 ? (
            <p className="muted small">No transcript turns recorded.</p>
          ) : (
            <ul className="log-list">
              {record.transcript.map((msg) => (
                <li key={msg.id} className={msg.kind === 'error' ? 'msg-error' : undefined}>
                  <span className="mono">[{msg.timestamp}]</span>{' '}
                  <strong>
                    {msg.speaker === 'aria'
                      ? msg.kind === 'error'
                        ? 'Aria (Error)'
                        : 'Aria'
                      : 'Customer'}
                    :
                  </strong>{' '}
                  {msg.text}
                </li>
              ))}
            </ul>
          )}
        </div>

        <div>
          <div className="record-section-header">
            <h4>Structured Record JSON</h4>
            <button type="button" className="btn btn-sm" onClick={handleCopyJson}>
              {copied ? 'Copied' : 'Copy JSON'}
            </button>
          </div>
          <pre className="json-preview">{formattedJson}</pre>
        </div>
      </div>
    </div>
  );
}

export function CallHistoryPanel({
  records,
  storageWarning,
  selectedCallId: controlledSelectedCallId,
  onSelectCallId,
}: CallHistoryPanelProps) {
  const [internalSelectedCallId, setInternalSelectedCallId] = useState<string | null>(
    () => records[0]?.call_id ?? null,
  );
  const detailRef = useRef<HTMLDivElement | null>(null);
  const effectiveSelectedCallId =
    controlledSelectedCallId !== undefined ? controlledSelectedCallId : internalSelectedCallId;

  useEffect(() => {
    if (controlledSelectedCallId) {
      detailRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    }
  }, [controlledSelectedCallId]);

  const handleSelect = (callId: string) => {
    setInternalSelectedCallId(callId);
    onSelectCallId?.(callId);
  };

  const activeRecord =
    records.find((r) => r.call_id === effectiveSelectedCallId) ?? records[0] ?? null;

  return (
    <section className="diag-card" aria-label="Call History">
      <div className="orders-header-row">
        <div>
          <h2>Call History ({records.length})</h2>
          <p className="muted small">
            Saved calls (including failed and transferred calls) persist across page refreshes.
          </p>
        </div>
      </div>

      {storageWarning && <p className="alert warn">{storageWarning}</p>}

      {records.length === 0 ? (
        <p className="muted small">
          No recorded calls yet. Start and end a call (or trigger a call error) to inspect its record
          here.
        </p>
      ) : (
        <div className="history-layout">
          <ul className="history-list" aria-label="Saved calls">
            {records.map((rec) => {
              const isSelected = activeRecord?.call_id === rec.call_id;
              return (
                <li key={rec.call_id}>
                  <button
                    type="button"
                    className={isSelected ? 'history-item active' : 'history-item'}
                    onClick={() => handleSelect(rec.call_id)}
                  >
                    <div className="order-row-top">
                      <strong>{rec.call_id}</strong>
                      <span className="followup-badges">
                        <span className="badge neutral">{formatChannelLabel(rec.channel)}</span>
                        <span className={formatResolutionBadgeClass(rec.resolution_status)}>
                          {rec.resolution_status}
                        </span>
                      </span>
                    </div>
                    <div className="small">
                      {rec.customer_intent}
                      {rec.order_id ? ` (${rec.order_id})` : ''}
                    </div>
                    <div className="muted small">
                      {new Date(rec.started_at).toLocaleTimeString('en-IN', { hour12: false })} —{' '}
                      {rec.language}
                    </div>
                  </button>
                </li>
              );
            })}
          </ul>

          {activeRecord && (
            <div ref={detailRef}>
              <CallRecordDetailCard record={activeRecord} />
            </div>
          )}
        </div>
      )}
    </section>
  );
}
