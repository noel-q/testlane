'use client'

import { Monitor, Shield, User } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useSession } from 'next-auth/react'
import { useMe } from '@/fresh/hooks/useMe'
import { formatAuditTimestamp, formatAuditTimestampTitle } from '@/fresh/data/format-timestamp'
import { describeUserAgent } from '@/fresh/lib/user-agent'
import { fetchMySignIns, type RealSignIn } from '@/lib/testlane/me-client'
import { looksLikeEmail, requestEmailChange } from '@/lib/testlane/email-change-client'
import { useFresh } from '@/fresh/data/FreshProvider'
import { useSessionUser } from '@/lib/testlane/user-directory'
import { useGuardedClose, useUnsavedGuard } from '@/fresh/components/UnsavedChangesGuard'
import { AdminPageShell } from '../admin/AdminPageShell'
import {
  AdminComingSoon,
  AdminComingSoonBadge,
  AdminFormRow,
  AdminModal,
  AdminSection,
} from '../admin/admin-ui'
import { MIN_PASSWORD_LENGTH, useChangePassword } from '../admin/useChangePassword'
import { OwnApiKeysSection } from './OwnApiKeysSection'

const SIGN_IN_METHOD_LABEL: Record<RealSignIn['method'], string> = {
  password: 'Password',
  sso: 'SSO',
  break_glass: 'Break-glass',
}

const CHANGE_PASSWORD_GUARD_ID = 'change-password'
const CHANGE_EMAIL_GUARD_ID = 'change-email'
const SSO_EMAIL_NOTE = 'Your sign-in email comes from Enterprise SSO. Ask your Testlane administrator to change it.'

/** BUG-232: My Account at /account/settings, for every signed-in user (moved from /admin/account). */
export function AccountPageContent() {
  const { adminSettings } = useFresh()
  const sessionUser = useSessionUser()
  const password = useChangePassword()
  // BUG-234: single sign-on means no Testlane password on the account, or this session came through
  // SSO (Testlane's password isn't the one they use). Neither the button nor the note while loading.
  const { me } = useMe()
  const { data: session } = useSession()
  const ssoOnly = me !== null && (!me.hasPassword || session?.user?.authProvider === 'cas')
  const [passwordOpen, setPasswordOpen] = useState(false)
  const [passwordMsg, setPasswordMsg] = useState('')
  // WI-139: your own sign-in email change, confirmed from the new address. Only with a Testlane password.
  const [emailOpen, setEmailOpen] = useState(false)
  const [emailPassword, setEmailPassword] = useState('')
  const [newEmail, setNewEmail] = useState('')
  const [emailError, setEmailError] = useState<string | null>(null)
  const [emailSending, setEmailSending] = useState(false)
  const [emailMsg, setEmailMsg] = useState('')
  // WI-118: your own last 10 sign-ins, from the audit log.
  const [signIns, setSignIns] = useState<{ rows: RealSignIn[] | null; error: string }>({ rows: null, error: '' })
  useEffect(() => {
    let alive = true
    fetchMySignIns().then(
      (rows) => alive && setSignIns({ rows, error: '' }),
      (err: unknown) => alive && setSignIns({ rows: [], error: err instanceof Error ? err.message : 'Your sign-ins could not be loaded.' }),
    )
    return () => {
      alive = false
    }
  }, [])

  // WI-22: 2FA is "Coming soon", so its card only reads the saved demo account and never writes it.
  // The email (WI-139) and password changes go to the server; the name is edited on My Profile (WI-117).
  const account = adminSettings.account

  function closePassword() {
    setPasswordOpen(false)
    password.reset()
  }

  // WI-147: the dialog opens empty, so any typed field is an unsaved change.
  useUnsavedGuard({
    id: CHANGE_PASSWORD_GUARD_ID,
    label: 'Change password',
    dirty:
      passwordOpen &&
      (password.currentPassword !== '' || password.newPassword !== '' || password.confirmPassword !== ''),
  })
  const guardedClosePassword = useGuardedClose(closePassword, CHANGE_PASSWORD_GUARD_ID)

  function closeEmail() {
    setEmailOpen(false)
    setEmailPassword('')
    setNewEmail('')
    setEmailError(null)
  }

  useUnsavedGuard({
    id: CHANGE_EMAIL_GUARD_ID,
    label: 'Change email address',
    dirty: emailOpen && (emailPassword !== '' || newEmail !== ''),
  })
  const guardedCloseEmail = useGuardedClose(closeEmail, CHANGE_EMAIL_GUARD_ID)

  async function handleChangeEmail() {
    setEmailError(null)
    setEmailSending(true)
    try {
      const sentTo = newEmail.trim().toLowerCase()
      const failure = await requestEmailChange(emailPassword, sentTo)
      if (failure) {
        setEmailError(failure)
        return
      }
      // E5: the same words whether or not the address already has an account.
      closeEmail()
      setEmailMsg(
        `We sent a link to ${sentTo}. It works for 24 hours. Until you open it, your sign-in email stays ${sessionUser?.email ?? 'the same'}.`,
      )
    } finally {
      setEmailSending(false)
    }
  }

  async function handleChangePassword() {
    if (await password.submit()) {
      setPasswordOpen(false)
      setPasswordMsg('Password updated.')
      // BUG-358: the password change ended the pending email change (WI-139 task-03), so its link no longer works.
      setEmailMsg('')
    }
  }

  return (
    <AdminPageShell title="My Account">
      <AdminSection icon={<User size={16} />} title="Account data">
        <AdminFormRow
          label="Email address"
          description={me !== null && !me.hasPassword ? SSO_EMAIL_NOTE : 'Your login email address.'}
        >
          <div className="admin-inp-row">
            <input className="admin-inp" type="email" value={sessionUser?.email ?? ''} readOnly />
            {me?.hasPassword ? (
              <button
                type="button"
                className="btn admin-btn-fit"
                onClick={() => {
                  setEmailMsg('')
                  setEmailOpen(true)
                }}
              >
                Change email address
              </button>
            ) : null}
          </div>
          {emailMsg ? <p className="admin-saved" style={{ marginLeft: 0, marginTop: 8 }}>{emailMsg}</p> : null}
        </AdminFormRow>
        {/* WI-117: Testlane has one name, edited on My Profile; the First / Last name pair is gone. */}
      </AdminSection>

      <AdminSection icon={<Shield size={16} />} title="Security">
        {me === null ? null : ssoOnly ? (
          <p className="admin-desc">You sign in with Enterprise SSO, so your password is managed there, not in Testlane.</p>
        ) : (
          <>
            <p className="admin-desc">Change your password here.</p>
            <button
              type="button"
              className="btn admin-btn-fit"
              onClick={() => {
                setPasswordMsg('')
                setPasswordOpen(true)
              }}
            >
              Change password
            </button>
          </>
        )}
        {passwordMsg ? <p className="admin-saved" style={{ marginLeft: 0, marginTop: 8 }}>{passwordMsg}</p> : null}
        <div className="admin-sub-hd admin-sub-hd-soon">
          Two-factor authentication <AdminComingSoonBadge />
        </div>
        <AdminComingSoon badge={false}>
          {account.twoFactorMethods.map((m) => (
            <div key={m.method} className="admin-security-row">
              <div>
                <div className="admin-security-name">{m.method}</div>
                <div className="admin-security-status">{m.active ? 'Active' : 'Not active'}</div>
              </div>
              <button type="button" className="btn admin-btn-fit" disabled>
                {m.active ? 'Deactivate' : 'Activate'}
              </button>
            </div>
          ))}
        </AdminComingSoon>
      </AdminSection>

      {/* BUG-232: My Organisations (a hard-coded "Demo Organization, Role: Administrator" card) is
          hidden until WI-109 makes organisations real. */}

      <AdminSection icon={<Monitor size={16} />} title="Recent sign-ins">
        <p className="admin-desc">Your last 10 sign-ins. If you don't recognise one, tell your Testlane administrator.</p>
        {signIns.rows === null ? (
          <p className="admin-field-desc">Loading…</p>
        ) : signIns.error ? (
          <p className="form-error" role="alert">{signIns.error}</p>
        ) : signIns.rows.length === 0 ? (
          <p className="admin-field-desc">No sign-ins recorded yet.</p>
        ) : (
          signIns.rows.map((row, i) => (
            <div key={`${row.at}-${i}`} className="admin-security-row">
              <div>
                <div className="admin-security-name" title={formatAuditTimestampTitle(row.at)}>{formatAuditTimestamp(row.at)}</div>
                <div className="admin-security-status">
                  {SIGN_IN_METHOD_LABEL[row.method]} · {describeUserAgent(row.userAgent)}
                </div>
              </div>
              <div className="admin-security-status">{row.ip ?? 'Not recorded'}</div>
            </div>
          ))
        )}
      </AdminSection>

      {/* WI-110: your own API keys; shown only to roles that may create them, or to anyone a key acts as. */}
      <OwnApiKeysSection />

      <AdminModal
        open={emailOpen}
        title="Change email address"
        onClose={guardedCloseEmail}
        footer={
          <>
            <button type="button" className="btn" onClick={guardedCloseEmail}>Cancel</button>
            <button
              type="button"
              className="btn btn-p"
              disabled={emailSending || emailPassword === '' || !looksLikeEmail(newEmail)}
              onClick={() => void handleChangeEmail()}
            >
              {emailSending ? 'Sending…' : 'Send link'}
            </button>
          </>
        }
      >
        <p className="admin-field-desc" style={{ marginBottom: 10 }}>
          We&apos;ll send a link to the new address. Your sign-in email changes only when you open it, and you&apos;ll then
          sign in again everywhere.
        </p>
        {emailError ? <p className="form-error" role="alert" style={{ marginBottom: 8 }}>{emailError}</p> : null}
        <div className="form-field">
          <label htmlFor="account-email-current-password">Current password</label>
          <input
            id="account-email-current-password"
            type="password"
            className="admin-inp"
            style={{ width: '100%' }}
            autoComplete="current-password"
            value={emailPassword}
            onChange={(e) => setEmailPassword(e.target.value)}
          />
        </div>
        <div className="form-field">
          <label htmlFor="account-new-email">New email address</label>
          <input
            id="account-new-email"
            type="email"
            className="admin-inp"
            style={{ width: '100%' }}
            autoComplete="email"
            value={newEmail}
            onChange={(e) => setNewEmail(e.target.value)}
          />
        </div>
      </AdminModal>

      <AdminModal
        open={passwordOpen}
        title="Change password"
        onClose={guardedClosePassword}
        footer={
          <>
            <button type="button" className="btn" onClick={guardedClosePassword}>Cancel</button>
            <button
              type="button"
              className="btn btn-p"
              disabled={!password.canSubmit}
              onClick={() => void handleChangePassword()}
            >
              {password.saving ? 'Updating…' : 'Update password'}
            </button>
          </>
        }
      >
        <p className="admin-field-desc" style={{ marginBottom: 10 }}>
          Changing your password signs out other active sessions for this account.
        </p>
        {password.error ? <p className="form-error" role="alert" style={{ marginBottom: 8 }}>{password.error}</p> : null}
        <div className="form-field">
          <label htmlFor="admin-current-password">Current password</label>
          <input
            id="admin-current-password"
            type="password"
            className="admin-inp"
            style={{ width: '100%' }}
            autoComplete="current-password"
            value={password.currentPassword}
            onChange={(e) => password.setCurrentPassword(e.target.value)}
          />
        </div>
        <div className="form-field">
          <label htmlFor="admin-new-password">New password (at least {MIN_PASSWORD_LENGTH} characters)</label>
          <input
            id="admin-new-password"
            type="password"
            className="admin-inp"
            style={{ width: '100%' }}
            autoComplete="new-password"
            value={password.newPassword}
            onChange={(e) => password.setNewPassword(e.target.value)}
          />
        </div>
        <div className="form-field">
          <label htmlFor="admin-confirm-password">Confirm new password</label>
          <input
            id="admin-confirm-password"
            type="password"
            className="admin-inp"
            style={{ width: '100%' }}
            autoComplete="new-password"
            value={password.confirmPassword}
            onChange={(e) => password.setConfirmPassword(e.target.value)}
          />
        </div>
      </AdminModal>
    </AdminPageShell>
  )
}
