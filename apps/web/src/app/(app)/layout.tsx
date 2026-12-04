import type { ReactNode } from 'react'
import { GlobalModals } from '@/fresh/components/GlobalModals'
import { EasterEgg } from '@/fresh/components/EasterEgg'
import { FreshShell } from '@/fresh/components/FreshShell'
import { ProjectRouteSync } from '@/fresh/components/ProjectRouteSync'
import { SupportRecorderInstaller } from '@/fresh/components/support/SupportRecorderInstaller'
import { ReportIssueHost } from '@/fresh/components/support/ReportIssueDialog'
import { UnsavedChangesProvider } from '@/fresh/components/UnsavedChangesGuard'
import { FreshProvider } from '@/fresh/data/FreshProvider'
import { FreshUIProvider } from '@/fresh/hooks/useFreshUI'
import { NotificationsProvider } from '@/fresh/hooks/useNotifications'
import '@/fresh/styles/fresh.css'
import '@/fresh/styles/support-report.css'

export default function AppLayout({ children }: { children: ReactNode }) {
  return (
    <FreshProvider>
      <FreshUIProvider>
        <NotificationsProvider>
          <UnsavedChangesProvider>
            <ProjectRouteSync />
            <SupportRecorderInstaller />
            <FreshShell>{children}</FreshShell>
            <GlobalModals />
            <ReportIssueHost />
            <EasterEgg />
          </UnsavedChangesProvider>
        </NotificationsProvider>
      </FreshUIProvider>
    </FreshProvider>
  )
}
