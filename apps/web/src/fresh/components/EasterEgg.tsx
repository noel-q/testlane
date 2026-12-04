'use client'

import { usePathname } from 'next/navigation'
import { useEffect, useState } from 'react'
import { isTestRunsPath } from './easter-egg-keys'

/**
 * A small, openly-pitched easter egg (proposed to Riley, not hidden).
 *
 * Two parts:
 *  - A console colophon that prints once on load, crediting the two people who
 *    built Testlane. The DevTools greeting is the established "signature" convention.
 *  - The Konami code (↑↑↓↓←→←→ B A) triggers a brief, gentle snowfall — a nod to
 *    "Noël". It clears itself after a few seconds and blocks no interaction.
 *    It is off on Test Runs pages, where the arrows move between cases and B marks
 *    the open case Blocked (N-BUG-77), and for people who ask for reduced motion.
 *
 * Rendered once, inside the authenticated app layout. Renders nothing until the
 * code is entered. Remove this component and its mount to remove the egg entirely.
 */

const KONAMI = [
  'ArrowUp',
  'ArrowUp',
  'ArrowDown',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'ArrowLeft',
  'ArrowRight',
  'b',
  'a',
]

const FLAKES = Array.from({ length: 40 }, (_, i) => {
  // Deterministic spread so SSR and client agree; no randomness at module load.
  const left = (i * 97) % 100
  const delay = (i % 10) * 0.4
  const duration = 5 + (i % 5)
  const size = 10 + (i % 4) * 4
  const drift = ((i % 7) - 3) * 12
  return { id: i, left, delay, duration, size, drift }
})

export function EasterEgg() {
  const [snowing, setSnowing] = useState(false)
  const pathname = usePathname()

  useEffect(() => {
    // Console colophon — the open signature.
    const title = 'color:#38bdf8;font-size:13px;font-weight:600'
    const body = 'color:#94a3b8;font-size:12px'
    // eslint-disable-next-line no-console
    console.log(
      '%c❄ Testlane %c— a QA workspace, built with care by Noel Quadri & Riley. Première neige: try ↑↑↓↓←→←→ B A.',
      title,
      body,
    )
  }, [])

  useEffect(() => {
    // A new page starts a new buffer (the effect re-runs when the path changes).
    let buffer: string[] = []
    const onTestRuns = isTestRunsPath(pathname)
    const onKey = (e: KeyboardEvent) => {
      // N-BUG-77: Test Runs acts on these keys itself (B saves Blocked), so the code never runs there.
      if (onTestRuns) {
        buffer = []
        return
      }
      const target = e.target as HTMLElement | null
      // Ignore while typing in a field.
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) {
        return
      }
      buffer = [...buffer, e.key].slice(-KONAMI.length)
      if (KONAMI.every((k, idx) => buffer[idx]?.toLowerCase() === k.toLowerCase())) {
        buffer = []
        // Reduced motion: no snowfall at all.
        if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return
        setSnowing(true)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [pathname])

  useEffect(() => {
    if (!snowing) return
    const timer = window.setTimeout(() => setSnowing(false), 7000)
    return () => window.clearTimeout(timer)
  }, [snowing])

  if (!snowing) return null

  return (
    <div
      aria-hidden="true"
      style={{
        position: 'fixed',
        inset: 0,
        pointerEvents: 'none',
        overflow: 'hidden',
        zIndex: 9999,
      }}
    >
      <style>{`
        @keyframes testlane-snowfall {
          0% { transform: translateY(-10vh) translateX(0) rotate(0deg); opacity: 0; }
          10% { opacity: 0.9; }
          100% { transform: translateY(110vh) translateX(var(--drift)) rotate(360deg); opacity: 0; }
        }
      `}</style>
      {FLAKES.map((f) => (
        <span
          key={f.id}
          style={{
            position: 'absolute',
            top: 0,
            left: `${f.left}%`,
            fontSize: `${f.size}px`,
            color: '#e0f2fe',
            textShadow: '0 0 4px rgba(148,197,255,0.7)',
            // @ts-expect-error custom property
            '--drift': `${f.drift}px`,
            animation: `testlane-snowfall ${f.duration}s linear ${f.delay}s 1`,
          }}
        >
          ❄
        </span>
      ))}
    </div>
  )
}
