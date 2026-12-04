'use client'

import { useState } from 'react'
import { initialsFromName } from '@/fresh/lib/initials'

/**
 * WI-119: a person's profile photo, or their initials. The photo is decorative (`alt=""`): the
 * name is always beside it or in the control's label. A photo that fails to load (removed,
 * storage off) falls back to the initials, never a broken image.
 *
 * `initialsClassName` keeps a place's own initials style (the top bar, the profile card, My
 * Profile) exactly as before; without it the initials are a small neutral circle of `size`.
 */
export function UserAvatar({
  name,
  avatarUrl,
  size = 24,
  className,
  initialsClassName,
}: {
  name: string | null | undefined
  avatarUrl?: string | null
  size?: number
  className?: string
  initialsClassName?: string
}) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null)
  const initials = initialsFromName(name)
  if (avatarUrl && failedUrl !== avatarUrl) {
    return (
      // A plain <img>: a same-origin redirect to a short-lived pre-signed URL, not an optimisable asset.
      <img
        src={avatarUrl}
        alt=""
        width={size}
        height={size}
        className={['user-avatar-img', className].filter(Boolean).join(' ')}
        style={{ width: size, height: size }}
        onError={() => setFailedUrl(avatarUrl)}
      />
    )
  }
  if (initialsClassName) {
    return (
      <span className={initialsClassName} aria-hidden>
        {initials}
      </span>
    )
  }
  return (
    <span
      className={['user-avatar-initials', className].filter(Boolean).join(' ')}
      style={{ width: size, height: size, fontSize: Math.max(9, Math.round(size * 0.4)) }}
      aria-hidden
    >
      {initials}
    </span>
  )
}
