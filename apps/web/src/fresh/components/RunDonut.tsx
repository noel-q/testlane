'use client'

import { useCallback, useMemo, useState } from 'react'
import { formatDonutPercent } from '../data/ui-utils'

type Segment = {
  key: string
  count: number
  color: string
  label: string
  cumStart: number
  len: number
}

/** SVG donut chart — ported from mockup makeDonut() */
export function RunDonut({
  pass,
  fail,
  blocked,
  notrun,
  skipped = 0,
  size = 80,
  showCompleteLabel = true,
  interactive = false,
  notrunColor = '#BAC5CD',
}: {
  pass: number
  fail: number
  blocked: number
  notrun: number
  skipped?: number
  size?: number
  showCompleteLabel?: boolean
  interactive?: boolean
  notrunColor?: string
}) {
  const total = pass + fail + blocked + notrun + skipped
  const [tooltip, setTooltip] = useState<{ text: string; x: number; y: number } | null>(null)

  const geometry = useMemo(() => {
    const scale = size / 80
    const r = 32 * scale
    const cx = 40 * scale
    const cy = 40 * scale
    const stroke = Math.max(7, 10 * scale - (size > 100 ? 2 : 0))
    const C = 2 * Math.PI * r
    const done = pass + fail + blocked + skipped
    const pctLabel = total > 0 ? formatDonutPercent(done, total) : '0'
    const vb = 80 * scale
    const denominator = Math.max(total, 1)
    const pL = (pass / denominator) * C
    const fL = (fail / denominator) * C
    const bL = (blocked / denominator) * C
    const sL = (skipped / denominator) * C
    const nL = (notrun / denominator) * C
    // DASH-13: use theme CSS vars (same tokens as legends) instead of hardcoded hex.
    const segments: Segment[] = [
      { key: 'pass', count: pass, color: 'var(--pass)', label: 'Passed', cumStart: 0, len: pL },
      { key: 'fail', count: fail, color: 'var(--fail)', label: 'Failed', cumStart: pL, len: fL },
      { key: 'blocked', count: blocked, color: 'var(--block)', label: 'Blocked', cumStart: pL + fL, len: bL },
      { key: 'skipped', count: skipped, color: 'var(--skip)', label: 'Skipped', cumStart: pL + fL + bL, len: sL },
      { key: 'notrun', count: notrun, color: notrunColor === '#BAC5CD' ? 'var(--border2)' : notrunColor, label: 'Not run', cumStart: pL + fL + bL + sL, len: nL },
    ].filter((s) => s.len > 0)
    const pctSize = showCompleteLabel ? 15 * scale : 18 * scale
    const labelSize = 7 * scale
    const pctY = showCompleteLabel ? cy - 3 * scale : cy
    return { scale, r, cx, cy, stroke, C, pctLabel, vb, segments, pctSize, labelSize, pctY }
  }, [total, pass, fail, blocked, notrun, skipped, size, showCompleteLabel, notrunColor])

  const showTip = useCallback(
    (seg: Segment, e: React.MouseEvent) => {
      if (!interactive || !geometry) return
      const pct = formatDonutPercent(seg.count, total)
      const rect = (e.currentTarget as SVGElement).closest('.donut-wrap')?.getBoundingClientRect()
      if (!rect) return
      setTooltip({
        text: `${seg.count} (${pct}) ${seg.label}`,
        x: e.clientX - rect.left + 10,
        y: e.clientY - rect.top - 28,
      })
    },
    [interactive, geometry, total],
  )

  const { r, cx, cy, stroke, pctLabel, vb, segments, pctSize, labelSize, pctY, C } = geometry
  const ariaParts = [
    pass > 0 ? `${pass} passed` : null,
    fail > 0 ? `${fail} failed` : null,
    blocked > 0 ? `${blocked} blocked` : null,
    skipped > 0 ? `${skipped} skipped` : null,
    notrun > 0 ? `${notrun} not run` : null,
  ].filter(Boolean)
  const donutAriaLabel = total === 0
    ? 'Test run results: no run results yet. 0% complete.'
    : `Test run results: ${ariaParts.join(', ')}. ${pctLabel} complete.`

  function segEl(seg: Segment, hit = false) {
    if (seg.len <= 0) return null
    return (
      <circle
        key={`${seg.key}-${hit ? 'hit' : 'vis'}`}
        cx={cx}
        cy={cy}
        r={r}
        fill="none"
        stroke={hit ? 'transparent' : seg.color}
        strokeWidth={hit ? stroke + 10 : stroke}
        strokeDasharray={`${seg.len.toFixed(2)} ${(C - seg.len).toFixed(2)}`}
        strokeDashoffset={(C - seg.cumStart).toFixed(2)}
        transform={`rotate(-90 ${cx} ${cy})`}
        style={hit ? { cursor: 'pointer', pointerEvents: 'stroke' } : undefined}
        role={hit ? 'img' : undefined}
        tabIndex={hit ? 0 : undefined}
        aria-label={hit ? `${seg.label}: ${seg.count}, ${formatDonutPercent(seg.count, total)}` : undefined}
        onMouseEnter={hit ? (e) => showTip(seg, e) : undefined}
        onMouseMove={hit ? (e) => showTip(seg, e) : undefined}
        onMouseLeave={hit ? () => setTooltip(null) : undefined}
        onFocus={hit ? () => setTooltip({
          text: `${seg.count} (${formatDonutPercent(seg.count, total)}) ${seg.label}`,
          x: size / 2,
          y: 4,
        }) : undefined}
        onBlur={hit ? () => setTooltip(null) : undefined}
      />
    )
  }

  return (
    <div className={`donut-wrap${interactive ? ' interactive' : ''}`} style={{ position: 'relative', flexShrink: 0 }}>
      <svg viewBox={`0 0 ${vb} ${vb}`} width={size} height={size} style={{ display: 'block' }} className="rct-donut" role={interactive ? 'group' : 'img'} aria-label={donutAriaLabel}>
        <circle cx={cx} cy={cy} r={r} fill="none" strokeWidth={stroke} style={{ stroke: 'var(--border)' }} />
        {segments.map((s) => segEl(s))}
        {interactive ? segments.map((s) => segEl(s, true)) : null}
        <text
          x={cx}
          y={pctY}
          textAnchor="middle"
          dominantBaseline="middle"
          fontSize={pctSize}
          fontWeight={800}
          fontFamily="ui-monospace,'SF Mono',monospace"
          style={{ fill: 'var(--text)', pointerEvents: 'none' }}
        >
          {pctLabel}
        </text>
        {showCompleteLabel ? (
          <text
            x={cx}
            y={pctY + 13 * (size / 80)}
            textAnchor="middle"
            fontSize={labelSize}
            fontWeight={600}
            fontFamily="-apple-system,system-ui,sans-serif"
            letterSpacing="0.06em"
            style={{ fill: 'var(--text3)', pointerEvents: 'none' }}
          >
            {total === 0 ? 'NO RESULTS' : 'COMPLETE'}
          </text>
        ) : null}
      </svg>
      {tooltip ? (
        <div className="donut-tooltip" style={{ left: tooltip.x, top: tooltip.y }}>
          {tooltip.text}
        </div>
      ) : null}
    </div>
  )
}
