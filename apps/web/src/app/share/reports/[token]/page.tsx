import { getPublicReportShare, ReportShareServiceError } from '@testlane/db/services/report-share'
import type { ReportShareSnapshot } from '@testlane/db/schema'
import '@/fresh/styles/fresh.css'

export const dynamic = 'force-dynamic'

type PageProps = {
  params: Promise<{ token: string }>
}

function fmtPct(n: number | null): string {
  if (n == null || Number.isNaN(n)) return '—'
  return `${n.toFixed(1)}%`
}

function SharedReportView({
  title,
  createdAt,
  expiresAt,
  snapshot,
}: {
  title: string
  createdAt: Date
  expiresAt: Date
  snapshot: ReportShareSnapshot
}) {
  return (
    <div className="share-report-page">
      <style>{`
        .share-report-page {
          min-height: 100vh;
          background: linear-gradient(180deg, #f4f7fb 0%, #eef2f7 100%);
          color: #1a2332;
          padding: 32px 20px 48px;
          font-family: var(--font-inter), system-ui, sans-serif;
        }
        .share-report-card {
          max-width: 960px;
          margin: 0 auto;
          background: #fff;
          border: 1px solid #d7e0ea;
          border-radius: 12px;
          padding: 28px 28px 32px;
          box-shadow: 0 8px 28px rgba(26, 35, 50, 0.06);
        }
        .share-report-brand {
          font-size: 12px;
          letter-spacing: 0.08em;
          text-transform: uppercase;
          color: #5b6b7c;
          font-weight: 700;
          margin-bottom: 8px;
        }
        .share-report-title {
          font-size: 26px;
          font-weight: 700;
          margin: 0 0 6px;
        }
        .share-report-meta {
          font-size: 12.5px;
          color: #5b6b7c;
          margin-bottom: 22px;
        }
        .share-kpi-grid {
          display: grid;
          grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
          gap: 10px;
          margin-bottom: 24px;
        }
        .share-kpi {
          border: 1px solid #e3ebf3;
          border-radius: 8px;
          padding: 12px 14px;
          background: #f8fafc;
        }
        .share-kpi .lbl { font-size: 11px; color: #5b6b7c; margin-bottom: 4px; }
        .share-kpi .val { font-size: 20px; font-weight: 700; }
        .share-h {
          font-size: 13px;
          font-weight: 700;
          margin: 22px 0 10px;
          color: #314155;
        }
        table.share-tbl {
          width: 100%;
          border-collapse: collapse;
          font-size: 12.5px;
        }
        table.share-tbl th, table.share-tbl td {
          border-bottom: 1px solid #e3ebf3;
          text-align: left;
          padding: 8px 6px;
        }
        table.share-tbl th { color: #5b6b7c; font-weight: 600; }
        .share-empty { font-size: 12.5px; color: #5b6b7c; }
        .share-foot {
          margin-top: 28px;
          font-size: 11.5px;
          color: #7a8a9a;
        }
        @media print {
          .share-report-page { background: #fff; padding: 0; }
          .share-report-card { box-shadow: none; border: none; }
        }
      `}</style>
      <div className="share-report-card">
        <div className="share-report-brand">Testlane · Shared report</div>
        <h1 className="share-report-title">{title}</h1>
        <div className="share-report-meta">
          {snapshot.projectName} · {snapshot.scopeLabel}
          <br />
          Generated {createdAt.toISOString()} · Expires {expiresAt.toISOString()} · Frozen snapshot
          (not live)
        </div>

        <div className="share-kpi-grid">
          <div className="share-kpi">
            <div className="lbl">Pass rate</div>
            <div className="val">{fmtPct(snapshot.kpis.passRate)}</div>
          </div>
          <div className="share-kpi">
            <div className="lbl">Run coverage</div>
            <div className="val">{fmtPct(snapshot.kpis.runCoveragePct)}</div>
          </div>
          <div className="share-kpi">
            <div className="lbl">Open failures</div>
            <div className="val">{snapshot.kpis.openFailures}</div>
          </div>
          <div className="share-kpi">
            <div className="lbl">Blocked</div>
            <div className="val">{snapshot.kpis.blocked}</div>
          </div>
          <div className="share-kpi">
            <div className="lbl">Executed</div>
            <div className="val">
              {snapshot.kpis.passedCount}/{snapshot.kpis.executedCount}
            </div>
          </div>
        </div>

        <div className="share-h">Runs in scope</div>
        {snapshot.runs.length === 0 ? (
          <div className="share-empty">No runs in this snapshot.</div>
        ) : (
          <table className="share-tbl">
            <thead>
              <tr>
                <th>Run</th>
                <th>Pass rate</th>
                <th>P</th>
                <th>F</th>
                <th>B</th>
                <th>S</th>
                <th>N</th>
              </tr>
            </thead>
            <tbody>
              {snapshot.runs.map((r) => (
                <tr key={`${r.runKey}-${r.name}`}>
                  <td>
                    {r.runKey} {r.name}
                  </td>
                  <td>{fmtPct(r.passRate)}</td>
                  <td>{r.passed}</td>
                  <td>{r.failed}</td>
                  <td>{r.blocked}</td>
                  <td>{r.skipped}</td>
                  <td>{r.notRun}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        <div className="share-h">Top failing cases</div>
        {snapshot.topFailing.length === 0 ? (
          <div className="share-empty">No failing cases in this snapshot.</div>
        ) : (
          <table className="share-tbl">
            <thead>
              <tr>
                <th>Case</th>
                <th>Title</th>
                <th>Fails</th>
              </tr>
            </thead>
            <tbody>
              {snapshot.topFailing.map((c) => (
                <tr key={c.caseKey}>
                  <td>{c.caseKey}</td>
                  <td>{c.title}</td>
                  <td>{c.failCount}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {snapshot.effectiveness ? (
          <>
            <div className="share-h">Effectiveness</div>
            <div className="share-kpi-grid">
              <div className="share-kpi">
                <div className="lbl">Defects / 100 exec</div>
                <div className="val">
                  {snapshot.effectiveness.defectsPer100Executions == null
                    ? '—'
                    : snapshot.effectiveness.defectsPer100Executions.toFixed(1)}
                </div>
              </div>
              <div className="share-kpi">
                <div className="lbl">Flaky case rate</div>
                <div className="val">{fmtPct(snapshot.effectiveness.flakyCaseRate)}</div>
              </div>
              <div className="share-kpi">
                <div className="lbl">Flaky cases</div>
                <div className="val">{snapshot.effectiveness.flakyCaseCount}</div>
              </div>
              <div className="share-kpi">
                <div className="lbl">Avg hrs to first result</div>
                <div className="val">
                  {snapshot.effectiveness.avgHoursToFirstResult == null
                    ? '—'
                    : snapshot.effectiveness.avgHoursToFirstResult.toFixed(1)}
                </div>
              </div>
            </div>
          </>
        ) : null}

        <div className="share-foot">
          Testlane frontend prototype · print this page for a PDF · use browser Print
        </div>
      </div>
    </div>
  )
}

function ShareError({ message }: { message: string }) {
  return (
    <div style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', padding: 24 }}>
      <div style={{ maxWidth: 420, textAlign: 'center' }}>
        <div style={{ fontWeight: 700, fontSize: 18, marginBottom: 8 }}>Share unavailable</div>
        <div style={{ color: '#5b6b7c', fontSize: 14 }}>{message}</div>
      </div>
    </div>
  )
}

export default async function SharedReportPage({ params }: PageProps) {
  const { token } = await params
  try {
    const share = await getPublicReportShare(token)
    return (
      <SharedReportView
        title={share.title}
        createdAt={share.createdAt}
        expiresAt={share.expiresAt}
        snapshot={share.snapshot}
      />
    )
  } catch (err) {
    const message =
      err instanceof ReportShareServiceError
        ? err.message
        : 'This share link could not be loaded.'
    return <ShareError message={message} />
  }
}
