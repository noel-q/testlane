'use client'

import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { Link2, Play } from 'lucide-react'
import { DEMO_CONTENT, type DemoChapter } from './demo-content'
import { TestlaneMark } from '../assets/TestlaneMark'

function formatMmSs(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds))
  const m = Math.floor(s / 60)
  const r = s % 60
  return `${m}:${r.toString().padStart(2, '0')}`
}

function activeChapterIndex(chapters: DemoChapter[], t: number): number {
  let idx = 0
  for (let i = 0; i < chapters.length; i++) {
    if (chapters[i].start <= t) idx = i
    else break
  }
  return idx
}

function parseHashSeconds(hash: string): number | null {
  const m = hash.match(/^#t=(\d+(?:\.\d+)?)$/)
  if (!m) return null
  const n = Number(m[1])
  return Number.isFinite(n) && n >= 0 ? n : null
}

type DemoPlayerProps = {
  onToast: (message: string) => void
}

export function DemoPlayer({ onToast }: DemoPlayerProps) {
  const { video, chapters } = DEMO_CONTENT
  const videoRef = useRef<HTMLVideoElement>(null)
  const chapterRowRefs = useRef<(HTMLButtonElement | null)[]>([])
  const seekOnceRef = useRef(false)
  const pendingPlayRef = useRef(false)

  const [metaReady, setMetaReady] = useState(false)
  const [showOverlay, setShowOverlay] = useState(true)
  const [buffering, setBuffering] = useState(false)
  const [errored, setErrored] = useState(false)
  const [currentTime, setCurrentTime] = useState(0)
  const [reduceMotion, setReduceMotion] = useState(false)

  const hasChapters = chapters.length > 0
  const activeIdx = hasChapters ? activeChapterIndex(chapters, currentTime) : -1

  useEffect(() => {
    try {
      const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
      setReduceMotion(mq.matches)
      const onChange = () => setReduceMotion(mq.matches)
      mq.addEventListener('change', onChange)
      return () => mq.removeEventListener('change', onChange)
    } catch {
      return
    }
  }, [])

  const applySeekFromHash = useCallback(() => {
    if (seekOnceRef.current) return
    const seconds = parseHashSeconds(window.location.hash)
    if (seconds == null) return
    const el = videoRef.current
    if (!el || el.readyState < 1) return
    seekOnceRef.current = true
    try {
      el.pause()
    } catch {
      /* ignore */
    }
    el.currentTime = seconds
    setCurrentTime(seconds)
    setShowOverlay(false)
  }, [])

  useEffect(() => {
    const onHash = () => {
      seekOnceRef.current = false
      applySeekFromHash()
    }
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [applySeekFromHash])

  useEffect(() => {
    if (!metaReady) return
    applySeekFromHash()
  }, [metaReady, applySeekFromHash])

  const prevActiveRef = useRef(-1)

  useEffect(() => {
    if (activeIdx < 0) return
    // Skip the initial mount — scrolling the first chapter into view pulls the
    // page down and can hide the video top edge at 1280×720.
    if (prevActiveRef.current < 0) {
      prevActiveRef.current = activeIdx
      return
    }
    if (prevActiveRef.current === activeIdx) return
    prevActiveRef.current = activeIdx
    const row = chapterRowRefs.current[activeIdx]
    row?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [activeIdx])

  const playFromOverlay = () => {
    const el = videoRef.current
    if (!el) return
    setShowOverlay(false)
    const hashSeconds = parseHashSeconds(window.location.hash)

    if (hashSeconds != null) {
      if (el.readyState >= 1) {
        seekOnceRef.current = true
        el.currentTime = hashSeconds
        setCurrentTime(hashSeconds)
        void el.play().catch(() => {})
      } else {
        pendingPlayRef.current = true
        el.load()
      }
      return
    }

    void el.play().catch(() => {})
  }

  const seekToChapter = (start: number) => {
    const el = videoRef.current
    if (!el) return
    el.currentTime = start
    setCurrentTime(start)
    setShowOverlay(false)
    void el.play().catch(() => {})
  }

  const copyChapterLink = async (start: number) => {
    const url = `${window.location.origin}/demo#t=${start}`
    try {
      await navigator.clipboard.writeText(url)
      onToast('Link copied')
    } catch {
      onToast('Could not copy link')
    }
  }

  const onChapterKeyDown = (e: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    e.preventDefault()
    const next =
      e.key === 'ArrowDown'
        ? Math.min(chapters.length - 1, index + 1)
        : Math.max(0, index - 1)
    chapterRowRefs.current[next]?.focus()
  }

  const watchLabel = video.durationLabel ? `Watch · ${video.durationLabel}` : 'Watch'

  return (
    <>
      <div className="demo-player">
        <div className="demo-player-card">
          {!metaReady && !video.poster && !errored && (
            <div
              className={`demo-skeleton${reduceMotion ? '' : ' animate'}`}
              aria-hidden
            />
          )}

          {errored ? (
            <div className="demo-error" role="alert">
              <p>The video couldn&apos;t be loaded.</p>
              <a href={video.src ?? undefined} target="_blank" rel="noopener noreferrer">
                Open video in a new tab
              </a>
            </div>
          ) : (
            <>
              <video
                ref={videoRef}
                controls
                preload="metadata"
                playsInline
                poster={video.poster ?? undefined}
                onLoadedMetadata={() => {
                  setMetaReady(true)
                  applySeekFromHash()
                  if (pendingPlayRef.current) {
                    pendingPlayRef.current = false
                    void videoRef.current?.play().catch(() => {})
                  }
                }}
                onWaiting={() => setBuffering(true)}
                onStalled={() => setBuffering(true)}
                onPlaying={() => setBuffering(false)}
                onCanPlay={() => setBuffering(false)}
                onTimeUpdate={() => {
                  const el = videoRef.current
                  if (el) setCurrentTime(el.currentTime)
                }}
                onPlay={() => setShowOverlay(false)}
                onError={() => setErrored(true)}
              >
                <source
                  src={video.src ?? undefined}
                  type="video/mp4"
                  onError={() => setErrored(true)}
                />
                {video.captions ? (
                  <track
                    kind="captions"
                    srcLang="en"
                    label="English"
                    src={video.captions}
                    default
                  />
                ) : null}
              </video>

              {showOverlay && (
                <button
                  type="button"
                  className={`demo-poster-overlay${video.poster ? '' : ' fallback-bg'}`}
                  onClick={playFromOverlay}
                  aria-label="Play walkthrough video"
                >
                  {!video.poster && (
                    <div className="demo-fallback-mark">
                      <TestlaneMark />
                    </div>
                  )}
                  <span className="demo-play-btn" aria-hidden>
                    <Play size={30} fill="#fff" strokeWidth={0} />
                  </span>
                  <span className="demo-duration-pill">{watchLabel}</span>
                </button>
              )}

              {buffering && !showOverlay && (
                <div className="demo-buffer-chip" role="status">
                  Buffering…
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {hasChapters ? (
        <section className="demo-section" aria-label="Chapters">
          <div className="demo-sec-h">
            <h2 className="demo-display">Jump to a chapter</h2>
            <p>Click a chapter to start the video there</p>
          </div>
          <div className="demo-chapters">
            {chapters.map((ch, i) => (
              <div
                key={`${ch.start}-${ch.title}`}
                className={`demo-ch${i === activeIdx ? ' on' : ''}`}
              >
                <button
                  type="button"
                  className="demo-ch-main"
                  ref={(el) => {
                    chapterRowRefs.current[i] = el
                  }}
                  aria-current={i === activeIdx ? 'true' : undefined}
                  onClick={() => seekToChapter(ch.start)}
                  onKeyDown={(e) => onChapterKeyDown(e, i)}
                >
                  <span className="demo-ch-time">{formatMmSs(ch.start)}</span>
                  <span className="demo-ch-body">
                    <span className="demo-ch-title">{ch.title}</span>
                    {ch.summary ? <span className="demo-ch-summary">{ch.summary}</span> : null}
                  </span>
                </button>
                <button
                  type="button"
                  className="demo-ch-copy"
                  aria-label={`Copy link to ${ch.title}`}
                  onClick={() => void copyChapterLink(ch.start)}
                >
                  <Link2 size={14} />
                </button>
              </div>
            ))}
          </div>
        </section>
      ) : null}
    </>
  )
}
