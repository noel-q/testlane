'use client'

/**
 * Server data behind the bell (F8): notifications and your own background
 * jobs. Nothing here is persisted in the browser; every list comes from
 * GET /api/notifications and GET /api/bulk-jobs.
 *
 * Polling is kept small on purpose:
 * - the unread count every 60 seconds while the page is visible, on window
 *   focus, and on demand (limit=1, never the list);
 * - lists only while the panel is open;
 * - jobs every 3 seconds only while the Background Jobs tab is open and a job
 *   is queued or running.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { fetchMyBulkJobs, type BulkJobListItem } from '@/lib/testlane/bulk-job-client'
import {
  fetchNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  type ServerNotification,
} from '@/lib/testlane/notification-client'
import { useFreshUI } from './useFreshUI'

export type NotificationsTab = 'notifications' | 'jobs'
export type NotificationsPill = 'unread' | 'read'

const COUNT_POLL_MS = 60_000
const JOBS_POLL_MS = 3_000
const SETTLE_MS = 3_000
const LIST_LIMIT = 50
const JOBS_LIMIT = 20

interface NotificationsContextValue {
  unreadCount: number
  readCount: number
  tab: NotificationsTab
  setTab: (tab: NotificationsTab) => void
  pill: NotificationsPill
  setPill: (pill: NotificationsPill) => void
  items: ServerNotification[]
  itemsLoaded: boolean
  jobs: BulkJobListItem[]
  jobsLoaded: boolean
  activeJobCount: number
  markRead: (id: string) => Promise<void>
  markAllRead: () => Promise<void>
  /**
   * Re-read the unread count (and the open list). A caller that saw a job
   * finish passes `settle: true`: the server writes the row just after the
   * status changes, so it reads again 3 seconds later.
   */
  refreshNotifications: (opts?: { settle?: boolean }) => void
  /** Re-read the jobs list when the panel shows it (started or finished work). */
  refreshJobs: () => void
}

const NotificationsContext = createContext<NotificationsContextValue | null>(null)

export function NotificationsProvider({ children }: { children: ReactNode }) {
  const { notificationsOpen } = useFreshUI()
  const [unreadCount, setUnreadCount] = useState(0)
  const [readCount, setReadCount] = useState(0)
  const [tab, setTab] = useState<NotificationsTab>('notifications')
  const [pill, setPill] = useState<NotificationsPill>('unread')
  const [items, setItems] = useState<ServerNotification[]>([])
  const [itemsLoaded, setItemsLoaded] = useState(false)
  const [jobs, setJobs] = useState<BulkJobListItem[]>([])
  const [jobsLoaded, setJobsLoaded] = useState(false)
  const [activeJobCount, setActiveJobCount] = useState(0)

  // Latest view state for callbacks that outlive a render.
  const viewRef = useRef({ open: notificationsOpen, tab, pill })
  viewRef.current = { open: notificationsOpen, tab, pill }
  // Drop responses that a newer request has overtaken (tab or pill switched).
  const listSeq = useRef(0)
  const jobsSeq = useRef(0)

  const loadCounts = useCallback(async () => {
    try {
      const res = await fetchNotifications({ state: 'unread', limit: 1 })
      setUnreadCount(res.unreadCount)
      setReadCount(res.readCount)
    } catch {
      // Keep the last known counts; the next poll retries.
    }
  }, [])

  const loadList = useCallback(async (state: NotificationsPill) => {
    const seq = ++listSeq.current
    try {
      const res = await fetchNotifications({ state, limit: LIST_LIMIT })
      if (seq !== listSeq.current) return
      setItems(res.items)
      setUnreadCount(res.unreadCount)
      setReadCount(res.readCount)
      setItemsLoaded(true)
    } catch {
      if (seq === listSeq.current) setItemsLoaded(true)
    }
  }, [])

  const loadJobs = useCallback(async () => {
    const seq = ++jobsSeq.current
    try {
      const res = await fetchMyBulkJobs({ limit: JOBS_LIMIT })
      if (seq !== jobsSeq.current) return
      setJobs(res.items)
      setActiveJobCount(res.activeCount)
      setJobsLoaded(true)
    } catch {
      if (seq === jobsSeq.current) setJobsLoaded(true)
    }
  }, [])

  // Unread count: on mount, every 60 seconds while visible, and on focus.
  useEffect(() => {
    void loadCounts()
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void loadCounts()
    }, COUNT_POLL_MS)
    const onFocus = () => void loadCounts()
    const onVisible = () => {
      if (document.visibilityState === 'visible') void loadCounts()
    }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [loadCounts])

  // Each opening starts on the Unread pill.
  useEffect(() => {
    if (notificationsOpen) setPill('unread')
  }, [notificationsOpen])

  // Opening the panel, or switching tab in it, loads the jobs (for the tab count).
  useEffect(() => {
    if (!notificationsOpen) return
    void loadJobs()
  }, [notificationsOpen, tab, loadJobs])

  useEffect(() => {
    if (!notificationsOpen || tab !== 'notifications') return
    void loadList(pill)
  }, [notificationsOpen, tab, pill, loadList])

  // Jobs poll: only while the Background Jobs tab is open and work is running.
  const hasActiveJob = jobs.some((j) => j.status === 'queued' || j.status === 'running')
  useEffect(() => {
    if (!notificationsOpen || tab !== 'jobs' || !hasActiveJob) return
    const timer = window.setInterval(() => void loadJobs(), JOBS_POLL_MS)
    return () => window.clearInterval(timer)
  }, [notificationsOpen, tab, hasActiveJob, loadJobs])

  // A job that finished while the jobs poll ran may have written a notification.
  const prevActive = useRef(hasActiveJob)
  useEffect(() => {
    if (prevActive.current && !hasActiveJob) void loadCounts()
    prevActive.current = hasActiveJob
  }, [hasActiveJob, loadCounts])

  const settleTimer = useRef<number | null>(null)
  useEffect(() => () => {
    if (settleTimer.current !== null) window.clearTimeout(settleTimer.current)
  }, [])

  const refreshNotifications = useCallback(
    (opts?: { settle?: boolean }) => {
      const run = () => {
        const view = viewRef.current
        if (view.open && view.tab === 'notifications') void loadList(view.pill)
        else void loadCounts()
      }
      run()
      if (opts?.settle) {
        if (settleTimer.current !== null) window.clearTimeout(settleTimer.current)
        settleTimer.current = window.setTimeout(() => {
          settleTimer.current = null
          run()
        }, SETTLE_MS)
      }
    },
    [loadCounts, loadList],
  )

  const refreshJobs = useCallback(() => {
    if (viewRef.current.open) void loadJobs()
  }, [loadJobs])

  const markRead = useCallback(
    async (id: string) => {
      const target = items.find((n) => n.id === id)
      if (!target || target.readAt) return
      // Optimistic: the item leaves Unread and the counts move straight away.
      const now = new Date().toISOString()
      setItems((prev) =>
        viewRef.current.pill === 'unread'
          ? prev.filter((n) => n.id !== id)
          : prev.map((n) => (n.id === id ? { ...n, readAt: now } : n)),
      )
      setUnreadCount((n) => Math.max(0, n - 1))
      setReadCount((n) => n + 1)
      try {
        await markNotificationRead(id)
      } finally {
        void loadCounts()
      }
    },
    [items, loadCounts],
  )

  const markAllRead = useCallback(async () => {
    try {
      await markAllNotificationsRead()
    } finally {
      const view = viewRef.current
      if (view.open && view.tab === 'notifications') void loadList(view.pill)
      else void loadCounts()
    }
  }, [loadCounts, loadList])

  const changePill = useCallback((next: NotificationsPill) => {
    if (next === viewRef.current.pill) return
    setPill(next)
    setItemsLoaded(false)
  }, [])

  const value = useMemo(
    () => ({
      unreadCount,
      readCount,
      tab,
      setTab,
      pill,
      setPill: changePill,
      items,
      itemsLoaded,
      jobs,
      jobsLoaded,
      activeJobCount,
      markRead,
      markAllRead,
      refreshNotifications,
      refreshJobs,
    }),
    [
      unreadCount,
      readCount,
      tab,
      pill,
      changePill,
      items,
      itemsLoaded,
      jobs,
      jobsLoaded,
      activeJobCount,
      markRead,
      markAllRead,
      refreshNotifications,
      refreshJobs,
    ],
  )

  return <NotificationsContext.Provider value={value}>{children}</NotificationsContext.Provider>
}

export function useNotifications() {
  const ctx = useContext(NotificationsContext)
  if (!ctx) throw new Error('useNotifications must be used within NotificationsProvider')
  return ctx
}
