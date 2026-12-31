import {
  computeDashboardMetrics,
  type FollowUpCallItem,
} from '../dashboard/dashboardMetrics.ts';
import type { StructuredCallRecord } from '../records/callStorage.ts';

export interface ManagerDashboardProps {
  records: readonly StructuredCallRecord[];
  storageWarning: string | null;
  onOpenCallRecord: (callId: string) => void;
}

function formatStatusBadgeClass(status: FollowUpCallItem['resolutionStatus']): string {
  switch (status) {
    case 'TRANSFERRED':
      return 'badge warn';
    case 'FAILED':
      return 'badge fail';
    default:
      return 'badge neutral';
  }
}

export function ManagerDashboard({
  records,
  storageWarning,
  onOpenCallRecord,
}: ManagerDashboardProps) {
  const metrics = computeDashboardMetrics(records);

  return (
    <section className="diag-card" aria-label="Manager Dashboard">
      <div className="orders-header-row">
        <div>
          <h2>Manager Dashboard</h2>
          <p className="muted small">
            Support overview computed from this browser&apos;s saved call history ({records.length}{' '}
            stored record{records.length === 1 ? '' : 's'}).
          </p>
        </div>
        <span className="badge neutral">This browser only (localStorage)</span>
      </div>

      <p className="scope-banner">
        <strong>Browser-local view:</strong> This dashboard displays calls recorded in this browser
        only (<code>localStorage</code>). It is not a centralized, shared multi-device dashboard.
        Attempts that never connected (<code>failed_start</code>) and typed-only chats are excluded
        from Voice Calls Handled and counted separately.
      </p>

      {storageWarning && <p className="alert warn">{storageWarning}</p>}

      <div className="dashboard-kpi-grid">
        <div className="dashboard-kpi-card">
          <div className="kpi-label">Voice Calls Handled</div>
          <div className="kpi-value">{metrics.voiceCallsHandled}</div>
          <div className="kpi-sub">
            Excludes {metrics.failedStarts} failed start{metrics.failedStarts === 1 ? '' : 's'} &amp;{' '}
            {metrics.typedChats} typed chat{metrics.typedChats === 1 ? '' : 's'}
          </div>
        </div>

        <div className="dashboard-kpi-card">
          <div className="kpi-label">Share Resolved</div>
          <div className="kpi-value">{metrics.resolved.pct}%</div>
          <div className="kpi-sub">
            {metrics.resolved.fractionLabel} voice calls resolved (silence-only calls stay
            unresolved)
          </div>
        </div>

        <div className="dashboard-kpi-card">
          <div className="kpi-label">Voice Calls Needing Follow-Up</div>
          <div className="kpi-value">{metrics.needsFollowUp.pct}%</div>
          <div className="kpi-sub">
            {metrics.needsFollowUp.fractionLabel} ({metrics.transferred.count} transferred,{' '}
            {metrics.failedMidCall.count} dropped error, {metrics.unresolved.count} unresolved)
          </div>
        </div>

        <div className="dashboard-kpi-card">
          <div className="kpi-label">Separate Activity Counts</div>
          <div className="kpi-split-values">
            <span>
              <strong>{metrics.failedStarts}</strong> Failed starts
            </span>
            <span>
              <strong>{metrics.typedChats}</strong> Typed chats
            </span>
            <span>
              <strong>{metrics.voiceAndTypedCount}</strong> Voice + Typed
            </span>
          </div>
          <div className="kpi-sub">
            Silence-only voice calls: {metrics.silenceOnlyCalls} (never marked resolved)
          </div>
        </div>
      </div>

      <div className="columns-two">
        <div className="dashboard-section-box">
          <h3>Top Call Reasons (Voice Calls)</h3>
          {metrics.topReasons.length === 0 ? (
            <p className="muted small">
              No connected voice calls recorded yet. Complete a voice call to see top reasons.
            </p>
          ) : (
            <ul className="reason-list">
              {metrics.topReasons.map((reason) => (
                <li key={reason.intent} className="dashboard-reason-row">
                  <div className="reason-label-row">
                    <strong>{reason.label}</strong>
                    <span className="small muted">
                      {reason.fractionLabel} ({reason.pct}%)
                    </span>
                  </div>
                  <div className="reason-bar-track" aria-hidden="true">
                    <div
                      className="reason-bar-fill"
                      style={{ width: `${Math.max(4, reason.pct)}%` }}
                    />
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="dashboard-section-box">
          <h3>Calls Needing Follow-Up ({metrics.followUpCalls.length})</h3>
          {metrics.followUpCalls.length === 0 ? (
            <p className="muted small">
              No transferred, failed, or unresolved sessions need follow-up right now.
            </p>
          ) : (
            <ul className="followup-list">
              {metrics.followUpCalls.map((item) => (
                <li key={item.callId}>
                  <button
                    type="button"
                    className="followup-row"
                    onClick={() => onOpenCallRecord(item.callId)}
                  >
                    <div className="order-row-top">
                      <span>
                        <strong>{item.callId}</strong> — {item.intentLabel}
                        {item.orderId ? ` (${item.orderId})` : ''}
                      </span>
                      <span className="followup-badges">
                        <span className="badge neutral">{item.channelLabel}</span>
                        <span className={formatStatusBadgeClass(item.resolutionStatus)}>
                          {item.resolutionStatus}
                        </span>
                      </span>
                    </div>
                    <p className="small muted followup-summary">{item.summary}</p>
                    <div className="followup-meta small">
                      <span>
                        {item.startedAt
                          ? new Date(item.startedAt).toLocaleString('en-IN')
                          : 'Unknown time'}
                      </span>
                      <span className="followup-open-link">Open in Call History →</span>
                    </div>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </section>
  );
}
