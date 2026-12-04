'use client'

import { useState } from 'react'

/**
 * BUG-173: the one password change in the admin panel (My Account > Security). The checks and the
 * request are plain functions so they can be unit-tested without a renderer.
 */

export const MIN_PASSWORD_LENGTH = 12

export function validatePasswordChange(newPassword: string, confirmPassword: string): string | null {
  if (newPassword !== confirmPassword) return 'New password and confirmation do not match.'
  if (newPassword.length < MIN_PASSWORD_LENGTH) {
    return `New password must be at least ${MIN_PASSWORD_LENGTH} characters.`
  }
  return null
}

/** POST /api/users/me/password. Resolves to null on success, else the message to show. */
export async function submitPasswordChange(
  currentPassword: string,
  newPassword: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  try {
    const res = await fetchImpl('/api/users/me/password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword, newPassword }),
    })
    if (res.ok) return null
    const payload = await res.json().catch(() => null)
    return payload?.error?.message ?? payload?.message ?? 'Could not change password.'
  } catch {
    return "Can't reach the server. Try again."
  }
}

export function useChangePassword() {
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  function reset() {
    setCurrentPassword('')
    setNewPassword('')
    setConfirmPassword('')
    setError(null)
  }

  /** Resolves true when the password changed (fields cleared), false when `error` is set. */
  async function submit(): Promise<boolean> {
    setError(null)
    const invalid = validatePasswordChange(newPassword, confirmPassword)
    if (invalid) {
      setError(invalid)
      return false
    }
    setSaving(true)
    try {
      const failure = await submitPasswordChange(currentPassword, newPassword)
      if (failure) {
        setError(failure)
        return false
      }
      reset()
      return true
    } finally {
      setSaving(false)
    }
  }

  return {
    currentPassword,
    setCurrentPassword,
    newPassword,
    setNewPassword,
    confirmPassword,
    setConfirmPassword,
    error,
    saving,
    canSubmit: !saving && Boolean(currentPassword) && Boolean(newPassword),
    submit,
    reset,
  }
}
