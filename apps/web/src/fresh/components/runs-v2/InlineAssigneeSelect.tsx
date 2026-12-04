'use client'

import type { ProjectMemberOption } from './useProjectMemberOptions'

export function InlineAssigneeSelect({
  userId,
  displayName,
  members,
  disabled,
  onChange,
  boxed = false,
}: {
  userId: string | null
  displayName: string | null
  members: ProjectMemberOption[]
  disabled: boolean
  onChange: (member: ProjectMemberOption | null) => void
  boxed?: boolean
}) {
  const unavailable = userId && !members.some((member) => member.userId === userId)
  return (
    <select
      className={boxed ? 'rv2-field-select' : 'rv2-bare-select'}
      value={userId ?? ''}
      disabled={disabled}
      aria-label="Assigned to"
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
      onChange={(event) => {
        const next = members.find((member) => member.userId === event.target.value) ?? null
        onChange(next)
      }}
    >
      <option value="">Unassigned</option>
      {members.map((member) => <option key={member.userId} value={member.userId}>{member.displayName}</option>)}
      {unavailable ? <option value={userId}>{displayName ?? `Unavailable member (${userId})`}</option> : null}
    </select>
  )
}
