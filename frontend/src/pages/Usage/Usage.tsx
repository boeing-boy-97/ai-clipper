import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api, apiCall, DEMO } from "../../services/api";
import { Card } from "../../components/layout/Card";
import { Button } from "../../components/forms/Button";
import { Badge } from "../../components/feedback/StatusBadge";
import { EmptyState, ErrorState, LoadingBlock } from "../../components/feedback/States";
import "./Usage.css";

/**
 * Usage & billing.
 *
 * Every number here is a recorded measurement from `ac_usage_records`, not an estimate made
 * in the browser. Costs are labelled as estimates because providers bill on their own meters —
 * claiming otherwise would be a lie the first time an invoice disagreed.
 */

type UsageTotals = { clips_used: number; clips_quota: number; minutes_used: number; minutes_quota: number; plan_tier: string };

type UsageRecord = {
  id: string;
  job_id: string | null;
  project_id: string | null;
  minutes_processed: number | null;
  clips_generated: number | null;
  transcription_seconds: number | null;
  render_seconds: number | null;
  estimated_cost_usd: number | null;
  created_at: string;
  ac_projects?: { name: string } | null;
};

type UsageDetail = {
  cycle_start: string;
  totals: { clips_generated: number; minutes_processed: number; estimated_cost_usd: number };
  records: UsageRecord[];
};

function Meter({ label, used, quota, unit }: { label: string; used: number; quota: number; unit?: string }) {
  const pct = quota > 0 ? Math.min(100, (used / quota) * 100) : 0;
  const tone = pct >= 90 ? "danger" : pct >= 70 ? "warning" : "ok";
  return (
    <div className="usage-meter">
      <div className="usage-meter__head">
        <span>{label}</span>
        <span className="mono">
          {used.toLocaleString()}{unit ? ` ${unit}` : ""} / {quota.toLocaleString()}
        </span>
      </div>
      <div className="usage-meter__track" role="progressbar" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100} aria-label={label}>
        <div className={`usage-meter__fill usage-meter__fill--${tone}`} style={{ width: `${pct}%` }} />
      </div>
      <div className="usage-meter__foot">
        <span>{quota > 0 ? `${Math.round(pct)}% of quota` : "no quota set"}</span>
        <span>{quota > 0 ? `${Math.max(0, quota - used).toLocaleString()} remaining` : ""}</span>
      </div>
    </div>
  );
}

export default function Usage() {
  const [totals, setTotals] = useState<UsageTotals | null>(null);
  const [detail, setDetail] = useState<UsageDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);

  async function load() {
    try {
      const [t, d] = await Promise.all([
        api.usage(),
        apiCall<UsageDetail>("/usage/records?limit=100"),
      ]);
      setTotals(t);
      setDetail(d);
      setErr(null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not load usage");
    } finally { setLoading(false); }
  }

  useEffect(() => { if (!DEMO) load(); else setLoading(false); }, []);

  if (DEMO) {
    return (
      <div className="page-head">
        <div>
          <h1 className="page-title">Usage &amp; billing</h1>
          <p className="page-subtitle">What this workspace consumed, itemised by run.</p>
        </div>
        <span className="hint">Preview mode — usage needs the live backend.</span>
      </div>
    );
  }

  if (loading) return <Card><LoadingBlock label="Loading usage…" /></Card>;
  if (err && !totals) return <ErrorState message={err} action={<Button onClick={load}>Try again</Button>} />;

  return (
    <div className="usage">
      <div className="page-head">
        <div>
          <h1 className="page-title">Usage &amp; billing</h1>
          <p className="page-subtitle">
            Measured consumption for the current billing cycle
            {detail ? ` (since ${new Date(detail.cycle_start).toLocaleDateString()})` : ""}.
          </p>
        </div>
        <div className="page-head__actions">
          <Badge tone="neutral">{totals?.plan_tier ?? "free"} plan</Badge>
          <Button onClick={load}>Refresh</Button>
        </div>
      </div>

      {totals && (
        <Card title="Quota" description="Reset at the start of each billing cycle. Jobs stop when a quota is exhausted.">
          <div className="usage-meters">
            <Meter label="Clips generated" used={totals.clips_used} quota={totals.clips_quota} />
            <Meter label="Minutes processed" used={totals.minutes_used} quota={totals.minutes_quota} unit="min" />
          </div>
        </Card>
      )}

      <div className="usage-grid mt-4">
        <Card title="This cycle" description="Summed from recorded usage rows.">
          <dl className="usage-totals">
            <div>
              <dt>Clips</dt>
              <dd>{(detail?.totals.clips_generated ?? 0).toLocaleString()}</dd>
            </div>
            <div>
              <dt>Minutes</dt>
              <dd>{(detail?.totals.minutes_processed ?? 0).toLocaleString()}</dd>
            </div>
            <div>
              <dt>Estimated cost</dt>
              <dd>${(detail?.totals.estimated_cost_usd ?? 0).toFixed(4)}</dd>
            </div>
          </dl>
          <p className="usage-note">
            Cost is an internal estimate from source duration and clip count. Your provider
            invoice is authoritative — this is for planning, not reconciliation.
          </p>
        </Card>

        <Card title="Plan" description="What your workspace is allowed to do.">
          <ul className="usage-list">
            <li><span>Clips quota</span><span className="mono">{totals?.clips_quota.toLocaleString() ?? "—"}</span></li>
            <li><span>Minutes quota</span><span className="mono">{totals?.minutes_quota.toLocaleString() ?? "—"}</span></li>
            <li><span>Bring your own keys</span><Link to="/integrations" className="text-sm">Configure</Link></li>
            <li><span>Change plan</span><span className="hint">Contact your workspace owner</span></li>
          </ul>
        </Card>
      </div>

      <Card className="mt-4" title="Usage by run" description="Newest first. Every billed stage is recorded on the job that ran it." padded={!detail?.records.length}>
        {!detail?.records.length ? (
          <EmptyState
            icon="◔"
            title="Nothing processed this cycle"
            description="Usage appears here after your first job completes."
            action={<Link className="btn btn--primary btn--sm" to="/new">Create an automation</Link>}
          />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Project</th><th>Minutes</th><th>Clips</th>
                  <th>Transcription</th><th>Render</th><th>Est. cost</th><th>When</th>
                </tr>
              </thead>
              <tbody>
                {detail.records.map((r) => (
                  <tr key={r.id}>
                    <td>
                      <div className="cell-strong">{r.ac_projects?.name ?? "—"}</div>
                      {r.job_id && <div className="cell-mono">{r.job_id.slice(0, 8)}</div>}
                    </td>
                    <td className="mono">{Number(r.minutes_processed ?? 0).toFixed(1)}</td>
                    <td className="mono">{r.clips_generated ?? 0}</td>
                    <td className="mono">{Math.round(Number(r.transcription_seconds ?? 0))}s</td>
                    <td className="mono">{Math.round(Number(r.render_seconds ?? 0))}s</td>
                    <td className="mono">${Number(r.estimated_cost_usd ?? 0).toFixed(4)}</td>
                    <td className="cell-muted">{new Date(r.created_at).toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
