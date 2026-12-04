'use client'

import { useEffect, useMemo, useState } from 'react'
import {
  FolderTree,
  Keyboard,
  LayoutDashboard,
  Link2,
  ListFilter,
  ShieldCheck,
  Sparkles,
  type LucideIcon,
} from 'lucide-react'
import { TestlaneMark } from '../assets/TestlaneMark'
import { DEMO_CONTENT } from './demo-content'
import { DemoPlayer } from './DemoPlayer'

const LUCIDE_BY_NAME: Record<string, LucideIcon> = {
  LayoutDashboard,
  FolderTree,
  ListFilter,
  Keyboard,
  Link2,
  ShieldCheck,
  Sparkles,
}

function lucideByName(name: string): LucideIcon {
  return LUCIDE_BY_NAME[name] ?? Sparkles
}

export function DemoPage() {
  const [toast, setToast] = useState<string | null>(null)

  useEffect(() => {
    if (!toast) return
    const t = window.setTimeout(() => setToast(null), 2000)
    return () => window.clearTimeout(t)
  }, [toast])

  const featureCards = useMemo(
    () =>
      DEMO_CONTENT.features.map((f) => ({
        ...f,
        Icon: lucideByName(f.icon),
      })),
    [],
  )

  const metaParts: string[] = []
  if (DEMO_CONTENT.video.durationLabel) {
    metaParts.push(`⏱ ${DEMO_CONTENT.video.durationLabel}`)
  }
  if (DEMO_CONTENT.video.src && DEMO_CONTENT.chapters.length > 0) {
    metaParts.push(`☰ ${DEMO_CONTENT.chapters.length} chapters`)
  }
  if (DEMO_CONTENT.video.captions) {
    metaParts.push('CC English captions')
  }

  return (
    <div className="demo-page">
      <header className="demo-hero">
        <div className="demo-wrap">
          <nav className="demo-nav">
            <div className="demo-brand">
              <TestlaneMark />
              <div className="demo-display">
                Testlane
                <small>TEST MANAGEMENT</small>
              </div>
            </div>
            <a className="demo-btn-ghost" href="/login">
              Sign in
            </a>
          </nav>

          <div className="demo-hero-copy">
            <span className="demo-eyebrow">▶ Product walkthrough</span>
            <h1 className="demo-display">{DEMO_CONTENT.title}</h1>
            <p className="demo-lede">{DEMO_CONTENT.intro}</p>
            {metaParts.length > 0 ? (
              <div className="demo-meta">
                {metaParts.map((m) => (
                  <span key={m}>{m}</span>
                ))}
              </div>
            ) : null}
          </div>
        </div>
      </header>

      {DEMO_CONTENT.video.src ? <DemoPlayer onToast={setToast} /> : null}

      {featureCards.length > 0 ? (
        <section className="demo-section" aria-label="Highlights">
          <div className="demo-sec-h">
            <h2 className="demo-display">What you&apos;ll see</h2>
          </div>
          <div className="demo-features">
            {featureCards.map((f) => (
              <article key={f.title} className="demo-feature">
                <div className="demo-feature-icon" aria-hidden>
                  <f.Icon size={20} />
                </div>
                <h3>{f.title}</h3>
                <p>{f.body}</p>
              </article>
            ))}
          </div>
        </section>
      ) : null}

      <div className="demo-cta">
        <div className="demo-cta-in">
          <h2 className="demo-display">Ready to try it?</h2>
          <a className="demo-btn-primary" href={DEMO_CONTENT.cta.href}>
            {DEMO_CONTENT.cta.label} →
          </a>
        </div>
      </div>

      <footer className="demo-footer">
        <span>© 2026 Testlane</span>
        <a href="/login">Sign in</a>
      </footer>

      {toast ? (
        <div className="demo-toast" role="status" aria-live="polite">
          {toast}
        </div>
      ) : null}
    </div>
  )
}
