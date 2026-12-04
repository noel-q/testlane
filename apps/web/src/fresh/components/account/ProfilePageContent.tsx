'use client'

import { useEffect, useRef, useState } from 'react'
import { Globe, Image, Palette, User } from 'lucide-react'
import { useFresh } from '@/fresh/data/FreshProvider'
import { isThemeSwitchingOn } from '@/fresh/lib/theme'
import { useSession } from 'next-auth/react'
import { useUnsavedGuard } from '@/fresh/components/UnsavedChangesGuard'
import { useMe } from '@/fresh/hooks/useMe'
import { removeOwnAvatar, updateOwnName, uploadOwnAvatar } from '@/lib/testlane/me-client'
import { ConfirmDialog } from '@/fresh/components/ConfirmDialog'
import { UserAvatar } from '@/fresh/components/UserAvatar'
import { AVATAR_PICK_MESSAGE, AVATAR_PICK_TYPES, avatarPickRefusal, cropToSquareJpeg } from '@/fresh/lib/avatar-crop'
import { AdminPageShell } from '../admin/AdminPageShell'
import { ThemeGallery } from './ThemeGallery'
import {
  AdminFormRow,
  AdminSection,
  getSampleFormats,
  useSavedFeedback,
  type Language,
  type RegionalFormat,
} from '../admin/admin-ui'

/** BUG-232: My Profile at /account/profile, for every signed-in user (moved from /admin/profile). */
export function ProfilePageContent() {
  const { adminSettings } = useFresh()
  // WI-123: the Theme section (the theme gallery) shows while the theme switch is on (it is).
  const themeVisible = isThemeSwitchingOn()
  // WI-22: Region and language is "Coming soon" and only reads the saved demo profile; the theme
  // gallery (WI-123) writes its theme mirror. The display name is the server's (WI-117), and so is the
  // profile photo (WI-119).
  const profile = adminSettings.profile
  const { me, refresh } = useMe()
  const { update: updateSession } = useSession()
  const { saved, showSaved } = useSavedFeedback()
  const [nameDraft, setNameDraft] = useState<string | null>(null)
  const [nameError, setNameError] = useState('')
  const [nameSaving, setNameSaving] = useState(false)
  const currentName = me?.name ?? ''
  const draft = nameDraft ?? currentName
  const trimmed = draft.trim()
  const nameDirty = me !== null && trimmed !== currentName
  const nameValid = trimmed.length >= 1 && trimmed.length <= 255
  useUnsavedGuard({ id: 'own-display-name', label: 'your display name', dirty: nameDirty })

  async function saveName() {
    if (!nameDirty || !nameValid || nameSaving) return
    setNameSaving(true)
    setNameError('')
    try {
      await updateOwnName(trimmed)
      // The session re-reads the name from the database (auth-options jwt, trigger 'update').
      await Promise.all([updateSession(), refresh()])
      setNameDraft(null)
      showSaved()
    } catch (err) {
      setNameError(err instanceof Error ? err.message : 'Your display name could not be saved.')
    } finally {
      setNameSaving(false)
    }
  }

  const samples = getSampleFormats(
    profile.language as Language,
    profile.regionalFormat as RegionalFormat,
  )

  return (
    <AdminPageShell title="My Profile">
      <AdminSection icon={<Image size={16} />} title="Profile photo">
        <ProfilePhotoSection />
      </AdminSection>

      <AdminSection icon={<User size={16} />} title="Display name">
        <AdminFormRow label="Display name" description="Change your display name within this organisation.">
          <div className="admin-inp-row">
            <input
              className="admin-inp"
              type="text"
              aria-label="Display name"
              maxLength={255}
              value={draft}
              disabled={me === null}
              onChange={(e) => {
                setNameDraft(e.target.value)
                setNameError('')
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void saveName()
              }}
            />
            <button
              type="button"
              className="btn btn-p admin-btn-fit"
              disabled={!nameDirty || !nameValid || nameSaving}
              onClick={() => void saveName()}
            >
              {nameSaving ? 'Saving…' : 'Save'}
            </button>
            {saved ? <span className="admin-saved">Saved</span> : null}
          </div>
          {nameError ? <p className="form-error" role="alert" style={{ marginTop: 6 }}>{nameError}</p> : null}
        </AdminFormRow>
      </AdminSection>

      <AdminSection icon={<Globe size={16} />} title="Region and language" comingSoon>
        <p className="admin-field-desc">Choose language and date format.</p>
        <div className="admin-select-row">
          <div className="admin-select-field">
            <span className="admin-select-lbl">Language</span>
            <select
              className="admin-select admin-select-fixed"
              value={profile.language}
              disabled
            >
              <option>English</option>
              <option>French</option>
              <option>German</option>
              <option>Spanish</option>
            </select>
          </div>
          <div className="admin-select-field">
            <span className="admin-select-lbl">Regional format</span>
            <select
              className="admin-select admin-select-fixed"
              value={profile.regionalFormat}
              disabled
            >
              <option>Standard</option>
              <option>ISO</option>
            </select>
          </div>
        </div>
        <div className="admin-sample-box">
          <strong>Sample data in chosen format</strong>
          First day of week: {samples.firstDay}<br />
          Date: {samples.dateStr}<br />
          Date &amp; time: {samples.dateTimeStr}<br />
          Date &amp; time complete: {samples.dateTimeComplete}
        </div>
      </AdminSection>

      {themeVisible ? (
        <AdminSection icon={<Palette size={16} />} title="Theme">
          <ThemeGallery />
        </AdminSection>
      ) : null}
    </AdminPageShell>
  )
}

/**
 * WI-119: your own profile photo. A picked image is centre-cropped in the browser to a 256-pixel
 * square JPEG (`cropToSquareJpeg`) and previewed; Save uploads it, Cancel drops it. A pending photo
 * counts as an unsaved change. Without attachment storage the buttons are off and the section says so.
 */
function ProfilePhotoSection() {
  const { me, refresh } = useMe()
  const inputRef = useRef<HTMLInputElement>(null)
  const [pending, setPending] = useState<{ blob: Blob; previewUrl: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [confirmRemove, setConfirmRemove] = useState(false)
  useUnsavedGuard({ id: 'own-profile-photo', label: 'your profile photo', dirty: pending !== null })

  // The preview's object URL is freed when it is replaced or the page closes.
  useEffect(() => {
    if (!pending) return
    return () => URL.revokeObjectURL(pending.previewUrl)
  }, [pending])

  const enabled = me?.avatarUploadsEnabled === true
  const hasPhoto = Boolean(me?.avatarUrl)
  const disabled = me === null || !enabled || busy

  async function pick(file: File | undefined) {
    if (inputRef.current) inputRef.current.value = ''
    if (!file) return
    setError('')
    const refusal = avatarPickRefusal(file)
    if (refusal) {
      setError(refusal)
      return
    }
    try {
      const blob = await cropToSquareJpeg(file, 256)
      setPending({ blob, previewUrl: URL.createObjectURL(blob) })
    } catch {
      setError(AVATAR_PICK_MESSAGE)
    }
  }

  async function run(action: () => Promise<unknown>, fallback: string) {
    setBusy(true)
    setError('')
    try {
      await action()
      await refresh()
      setPending(null)
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : fallback)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="admin-avatar-row">
      {pending ? (
        <img src={pending.previewUrl} alt="" width={72} height={72} className="user-avatar-img admin-avatar-img" style={{ width: 72, height: 72 }} />
      ) : (
        <UserAvatar
          name={me?.name}
          avatarUrl={me?.avatarUrl}
          size={72}
          className="admin-avatar-img"
          initialsClassName="admin-avatar admin-avatar-initials"
        />
      )}
      <div className="admin-avatar-actions">
        <input
          ref={inputRef}
          type="file"
          accept={AVATAR_PICK_TYPES.join(', ')}
          hidden
          tabIndex={-1}
          aria-hidden
          onChange={(e) => void pick(e.target.files?.[0])}
        />
        <div className="admin-avatar-buttons">
          {pending ? (
            <>
              <button
                type="button"
                className="btn btn-p admin-btn-fit"
                disabled={disabled}
                onClick={() => void run(() => uploadOwnAvatar(pending.blob), 'Your profile photo could not be saved.')}
              >
                {busy ? 'Saving…' : 'Save'}
              </button>
              <button
                type="button"
                className="btn admin-btn-fit"
                disabled={busy}
                onClick={() => {
                  setPending(null)
                  setError('')
                }}
              >
                Cancel
              </button>
            </>
          ) : (
            <>
              <button type="button" className="btn admin-btn-fit" disabled={disabled} onClick={() => inputRef.current?.click()}>
                {hasPhoto ? 'Replace photo' : 'Upload photo'}
              </button>
              {hasPhoto ? (
                <button type="button" className="btn admin-btn-fit" disabled={disabled} onClick={() => setConfirmRemove(true)}>
                  Remove
                </button>
              ) : null}
            </>
          )}
        </div>
        {me !== null && !enabled ? (
          <p className="admin-field-desc">Profile photos aren&apos;t available on this server yet.</p>
        ) : pending ? (
          <p className="admin-field-desc">This is how your photo will look. Save to use it.</p>
        ) : (
          <p className="admin-field-desc">A PNG, JPEG or WebP image, cropped to a square. Everyone in your organisation sees it.</p>
        )}
        {error ? <p className="form-error" role="alert">{error}</p> : null}
      </div>
      <ConfirmDialog
        open={confirmRemove}
        title="Remove your profile photo?"
        message="Your initials show instead of your photo."
        confirmLabel="Remove"
        severity="danger"
        onCancel={() => setConfirmRemove(false)}
        onConfirm={() => {
          setConfirmRemove(false)
          void run(() => removeOwnAvatar(), 'Your profile photo could not be removed.')
        }}
      />
    </div>
  )
}
