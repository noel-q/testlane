'use client'

/** Shared inactive-user presentation (SN-15 / task 03). */
export function UserNameDisplay({
  name,
  inactive = false,
  className,
}: {
  name: string
  inactive?: boolean
  className?: string
}) {
  if (!name || name === '—') {
    return <span className={className}>—</span>
  }
  const label = inactive ? `${name} (deactivated)` : undefined
  return (
    <span
      className={[className, inactive ? 'user-inactive' : ''].filter(Boolean).join(' ')}
      title={label}
      aria-label={label}
    >
      {name}
    </span>
  )
}
