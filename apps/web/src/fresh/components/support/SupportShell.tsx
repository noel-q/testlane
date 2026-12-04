'use client'

import { Suspense, type ReactNode } from 'react'
import { usePathname, useSearchParams } from 'next/navigation'
import { ArrowLeft } from 'lucide-react'
import { GuardedLink } from '@/fresh/components/UnsavedChangesGuard'
import { UserMenu } from '@/fresh/components/UserMenu'
import { useFresh } from '@/fresh/data/FreshProvider'
import { DEFAULT_PROJECT_KEY, projectPath } from '@/fresh/lib/project-routes'
import { QUEUES } from './desk-rules'
import { useSupportCounts } from './useSupportCounts'

function QueueNav() {
  const pathname = usePathname()
  const params = useSearchParams()
  const counts = useSupportCounts(true)
  const onList = pathname === '/support/tickets'
  const current = params.get('queue') ?? 'new'
  return (
    <div className="admin-sb-nav">
      <div className="support-sb-lbl">Queues</div>
      {QUEUES.map((q) => {
        const active = onList && current === q.id
        return (
          <GuardedLink
            key={q.id}
            href={`/support/tickets?queue=${q.id}`}
            className={`admin-sbi${active ? ' on' : ''}`}
            title={q.label}
            aria-current={active ? 'page' : undefined}
          >
            <span className="admin-sbi-icon">
              <i className={`ti ${q.icon}`} style={{ fontSize: 19 }} />
            </span>
            <span className="admin-sbi-text">{q.label}</span>
            <span className="support-count" data-queue={q.id}>
              {counts ? counts[q.id] : ''}
            </span>
          </GuardedLink>
        )
      })}
    </div>
  )
}

/**
 * N-WI-22: the shell for /support/*, built from the admin look (admin.css): a top bar with the way
 * back to the last project, the area's name and the user menu; the fixed queues on the left.
 */
export function SupportShell({ children }: { children: ReactNode }) {
  const { activeProject } = useFresh()
  const backHref = projectPath(activeProject?.key || DEFAULT_PROJECT_KEY, 'dashboard')
  return (
    <div className="admin-app support-app">
      <header className="admin-topbar">
        <GuardedLink href={backHref} className="admin-back">
          <ArrowLeft size={16} strokeWidth={2} />
          Back to {activeProject?.name || 'Testlane'}
        </GuardedLink>
        <div className="admin-topbar-div" />
        <span className="admin-org">
          <i className="ti ti-lifebuoy" aria-hidden /> Tickets
        </span>
        <div className="support-topbar-sp" />
        <UserMenu />
      </header>
      <div className="admin-body">
        <nav className="admin-sb" aria-label="Ticket queues">
          <Suspense fallback={null}>
            <QueueNav />
          </Suspense>
        </nav>
        <main className="admin-main support-main">{children}</main>
      </div>
    </div>
  )
}
