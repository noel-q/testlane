'use client'

/**
 * App-wide unsaved-changes guard (VF-02).
 *
 * Limitations (accepted, do not "fix"):
 * - Browser back/forward cannot be cancelled in App Router — popstate fires after the
 *   history entry has changed. Sentinel history entries break the back button.
 * - beforeunload wording is browser-owned (reload, tab close, external navigation).
 * - Programmatic navigation is guarded only at call sites using useGuardedRouter().
 * - A form that saves and then navigates the whole page releases its own guard first
 *   (useLeaveAfterSave), or the browser warns about work that is already saved (BUG-326).
 *
 * Excluded surface: RunsScreen.tsx (V1) — keyboard-driven execution flow; notes use a disabled
 * Save button as the honest signal. Do not register V1 execution-screen drafts here.
 * V2 (`RunsScreenV2`) registers unsaved result notes and uses this same prompt.
 */

import Link from 'next/link'
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react'
import { useRouter } from 'next/navigation'
import { useDialog } from '@/fresh/components/useDialog'

export interface UnsavedRegistration {
  id: string
  label: string
  dirty: boolean
}

interface PendingDiscard {
  message: string
  onConfirm: () => void
  confirmLabel?: string
  cancelLabel?: string
  title?: string
  subMessage?: string
}

interface UnsavedChangesApi {
  register(reg: UnsavedRegistration): void
  unregister(id: string): void
  dirtyIds(scopeId?: string | string[]): string[]
  /**
   * When nothing is dirty (optionally scoped), returns true without invoking proceed —
   * callers rely on their own default navigation/close behaviour on the clean path.
   * When dirty, opens the prompt, returns false, and runs proceed only on confirm.
   * scopeId: one registration id, or several (any of them dirty counts).
   */
  confirmDiscard(proceed: () => void, opts?: {
    scopeId?: string | string[]
    confirmLabel?: string
    cancelLabel?: string
    message?: string
    title?: string
    subMessage?: string
  }): boolean
  /** Drops these registrations (and keeps them out) before a deliberate full-page navigation. */
  leaveAfterSave(href: string, releaseIds: string[]): void
}

const UnsavedChangesContext = createContext<UnsavedChangesApi | null>(null)

function useUnsavedChanges(): UnsavedChangesApi {
  const ctx = useContext(UnsavedChangesContext)
  if (!ctx) throw new Error('useUnsavedChanges must be used within UnsavedChangesProvider')
  return ctx
}

export function isDirtyValue(draft: unknown, original: unknown): boolean {
  return JSON.stringify(draft) !== JSON.stringify(original)
}

function buildMessage(regs: UnsavedRegistration[]): string {
  const labels = regs.map((r) => r.label)
  if (labels.length === 1) return `Discard unsaved changes to ${labels[0]}?`
  return `Discard unsaved changes to ${labels.length} forms?`
}

function UnsavedChangesPrompt({
  pending,
  onCancel,
}: {
  pending: PendingDiscard | null
  onCancel: () => void
}) {
  const dialog = useDialog({ open: pending !== null, onClose: onCancel, resizable: false })
  if (!pending) return null
  return (
    <div className="unsaved-prompt-backdrop" {...dialog.getBackdropProps()}>
      <div className="unsaved-prompt" {...dialog.getDialogProps()}>
        <div className="unsaved-prompt-hd" id={dialog.titleId}>{pending.title ?? 'Unsaved changes'}</div>
        <div className="unsaved-prompt-body">
          <p>{pending.message}</p>
          {pending.subMessage !== '' ? (
            <p className="unsaved-prompt-sub">{pending.subMessage ?? 'Your changes will be lost.'}</p>
          ) : null}
        </div>
        <div className="unsaved-prompt-foot">
          <button type="button" className="btn" autoFocus onClick={onCancel}>
            {pending.cancelLabel ?? 'Keep editing'}
          </button>
          <button
            type="button"
            className="btn btn-p unsaved-prompt-discard"
            onClick={() => {
              pending.onConfirm()
              onCancel()
            }}
          >
            {pending.confirmLabel ?? 'Discard changes'}
          </button>
        </div>
      </div>
    </div>
  )
}

export function UnsavedChangesProvider({ children }: { children: ReactNode }) {
  const registry = useRef(new Map<string, UnsavedRegistration>())
  /** Ids released by leaveAfterSave: a re-render before the page unloads can't register them again. */
  const released = useRef(new Set<string>())
  const [pending, setPending] = useState<PendingDiscard | null>(null)

  const dirtyIds = useCallback((scopeId?: string | string[]) => {
    const ids: string[] = []
    const scope = !scopeId ? null : Array.isArray(scopeId) ? scopeId : [scopeId]
    registry.current.forEach((r, id) => {
      if (!r.dirty) return
      if (scope && !scope.includes(id)) return
      ids.push(id)
    })
    return ids
  }, [])

  const register = useCallback((reg: UnsavedRegistration) => {
    if (released.current.has(reg.id)) return
    registry.current.set(reg.id, reg)
  }, [])

  const unregister = useCallback((id: string) => {
    registry.current.delete(id)
    released.current.delete(id)
  }, [])

  const confirmDiscard = useCallback((proceed: () => void, opts?: {
    scopeId?: string | string[]
    confirmLabel?: string
    cancelLabel?: string
    message?: string
    title?: string
    subMessage?: string
  }): boolean => {
    const dirty = dirtyIds(opts?.scopeId)
    if (dirty.length === 0) return true
    const regs = dirty.map((id) => registry.current.get(id)!).filter(Boolean)
    setPending({
      message: opts?.message ?? buildMessage(regs),
      onConfirm: proceed,
      confirmLabel: opts?.confirmLabel,
      cancelLabel: opts?.cancelLabel,
      title: opts?.title,
      subMessage: opts?.subMessage,
    })
    return false
  }, [dirtyIds])

  useEffect(() => {
    function onBeforeUnload(e: BeforeUnloadEvent) {
      if (registry.current.size === 0) return
      let anyDirty = false
      registry.current.forEach((r) => { if (r.dirty) anyDirty = true })
      if (!anyDirty) return
      e.preventDefault()
      e.returnValue = ''
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [])

  // BUG-326: only the saved form is released; any other dirty registration still makes the
  // browser warn, because the navigation would lose it.
  const leaveAfterSave = useCallback((href: string, releaseIds: string[]) => {
    for (const id of releaseIds) {
      registry.current.delete(id)
      released.current.add(id)
    }
    window.location.assign(href)
  }, [])

  const api = useMemo(
    () => ({ register, unregister, dirtyIds, confirmDiscard, leaveAfterSave }),
    [register, unregister, dirtyIds, confirmDiscard, leaveAfterSave],
  )

  return (
    <UnsavedChangesContext.Provider value={api}>
      {children}
      <UnsavedChangesPrompt pending={pending} onCancel={() => setPending(null)} />
    </UnsavedChangesContext.Provider>
  )
}

/** Confirm-or-proceed helper for call sites that do not go through GuardedLink / useGuardedRouter. */
export function useConfirmUnsaved(): UnsavedChangesApi['confirmDiscard'] {
  return useUnsavedChanges().confirmDiscard
}

/** Full-page navigation after a successful save that first releases the saved form's own guard. */
export function useLeaveAfterSave(): UnsavedChangesApi['leaveAfterSave'] {
  return useUnsavedChanges().leaveAfterSave
}

export function useUnsavedGuard(opts: { id: string; label: string; dirty: boolean }): void {
  const { register, unregister } = useUnsavedChanges()
  const { id, label, dirty } = opts

  useEffect(() => {
    register({ id, label, dirty })
    return () => unregister(id)
  }, [id, label, dirty, register, unregister])
}

/** Wrap dialog/modal close handlers — prompts only for this registration's scope. */
export function useGuardedClose(
  onClose: () => void,
  scopeId: string,
  labels?: {
    confirmLabel?: string
    cancelLabel?: string
    message?: string
    title?: string
    subMessage?: string
  },
): () => void {
  const guard = useUnsavedChanges()
  const confirmLabel = labels?.confirmLabel
  const cancelLabel = labels?.cancelLabel
  const message = labels?.message
  const title = labels?.title
  const subMessage = labels?.subMessage
  return useCallback(() => {
    if (guard.confirmDiscard(onClose, { scopeId, confirmLabel, cancelLabel, message, title, subMessage })) onClose()
  }, [guard, onClose, scopeId, confirmLabel, cancelLabel, message, title, subMessage])
}

export function GuardedLink({ children, onNavigate, ...props }: ComponentProps<typeof Link>) {
  const guard = useUnsavedChanges()
  const router = useRouter()
  return (
    <Link
      {...props}
      onNavigate={(e) => {
        onNavigate?.(e)
        if ('defaultPrevented' in e && e.defaultPrevented) return
        const href = typeof props.href === 'string' ? props.href : undefined
        if (!href) return
        if (!guard.confirmDiscard(() => router.push(href))) e.preventDefault()
      }}
    >
      {children}
    </Link>
  )
}

/**
 * BUG-232: the guarded router where a provider exists, else the plain router. For UI that also
 * renders outside UnsavedChangesProvider (the profile menu on FreshProvider's boot screen), where
 * there is nothing unsaved to guard.
 */
export function useOptionalGuardedRouter() {
  const guard = useContext(UnsavedChangesContext)
  const router = useRouter()
  return useMemo(() => ({
    push: (href: string) => {
      if (!guard || guard.confirmDiscard(() => router.push(href))) router.push(href)
    },
  }), [guard, router])
}

export function useGuardedRouter() {
  const guard = useUnsavedChanges()
  const router = useRouter()
  return useMemo(() => ({
    push: (href: string) => {
      if (guard.confirmDiscard(() => router.push(href))) router.push(href)
    },
    replace: (href: string) => {
      if (guard.confirmDiscard(() => router.replace(href))) router.replace(href)
    },
    back: () => {
      if (guard.confirmDiscard(() => router.back())) router.back()
    },
  }), [guard, router])
}
