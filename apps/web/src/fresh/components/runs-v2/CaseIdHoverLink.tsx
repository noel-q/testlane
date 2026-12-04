'use client'

import Link from 'next/link'
import { useEffect, useRef, useState, type MouseEvent } from 'react'
import { formatRelativeTime } from '../../data/demo-model'

export function CaseIdHoverLink({
  caseKey,
  href,
  createdAt,
  updatedAt,
}: {
  caseKey: string
  href: string
  createdAt?: string | null
  updatedAt?: string | null
}) {
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [tip, setTip] = useState<{ x: number; y: number } | null>(null)

  useEffect(() => () => {
    if (hideTimer.current) clearTimeout(hideTimer.current)
  }, [])

  function show(event: MouseEvent<HTMLElement>) {
    if (hideTimer.current) clearTimeout(hideTimer.current)
    const rect = event.currentTarget.getBoundingClientRect()
    setTip({ x: rect.left, y: rect.bottom + 6 })
  }

  function scheduleHide() {
    hideTimer.current = setTimeout(() => setTip(null), 300)
  }

  return (
    <>
      <Link
        href={href}
        className="rv2-case-id-link"
        onMouseEnter={show}
        onMouseLeave={scheduleHide}
      >
        {caseKey}
      </Link>
      {tip ? (
        <div
          className="rv2-case-id-tip"
          style={{ top: tip.y, left: tip.x }}
          onMouseEnter={() => {
            if (hideTimer.current) clearTimeout(hideTimer.current)
          }}
          onMouseLeave={scheduleHide}
        >
          <div className="rv2-case-id-tip-go">
            <span>Go to test case: </span>
            <Link href={href}>{caseKey}</Link>
          </div>
          {createdAt ? (
            <div className="rv2-case-id-tip-row">
              <span>Created:</span>
              <span>{formatRelativeTime(createdAt)}</span>
            </div>
          ) : null}
          {updatedAt ? (
            <div className="rv2-case-id-tip-row">
              <span>Last modified:</span>
              <span>{formatRelativeTime(updatedAt)}</span>
            </div>
          ) : null}
        </div>
      ) : null}
    </>
  )
}
