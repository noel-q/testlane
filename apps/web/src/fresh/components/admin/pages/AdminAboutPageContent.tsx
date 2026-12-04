'use client'

import { Info, LifeBuoy, Tag } from 'lucide-react'
import { useState } from 'react'
import { appBuildVersionLabel } from '@/fresh/lib/build-version'
import { AdminPageShell } from '../AdminPageShell'
import { AdminSection } from '../admin-ui'

/** WI-27 / NEW-20: what Testlane is, and the build to copy onto a bug report. */
export function AdminAboutPageContent() {
  const version = appBuildVersionLabel()
  const [copied, setCopied] = useState<'yes' | 'failed' | null>(null)

  async function copyVersion() {
    try {
      await navigator.clipboard.writeText(version)
      setCopied('yes')
    } catch {
      setCopied('failed')
    }
    window.setTimeout(() => setCopied(null), 2000)
  }

  return (
    <AdminPageShell title="About">
      <AdminSection icon={<Info size={16} />} title="Testlane">
        <p className="admin-desc">
          Testlane is a test management tool for planning, running and tracking QA: test cases, plans,
          runs, requirements and defects in one place, with Jira linking.
        </p>
      </AdminSection>

      <AdminSection icon={<Tag size={16} />} title="Version">
        <div className="admin-inp-row">
          <input className="admin-inp" value={version} readOnly aria-label="Build version" />
          <button type="button" className="btn admin-btn-fit" onClick={() => void copyVersion()}>
            Copy
          </button>
          {copied === 'yes' ? <span className="admin-saved" role="status">Copied</span> : null}
          {copied === 'failed' ? <span className="admin-form-error" role="status">Couldn&apos;t copy</span> : null}
        </div>
        <p className="admin-field-desc" style={{ marginTop: 8 }}>Include this version when you report a bug.</p>
      </AdminSection>

      <AdminSection icon={<LifeBuoy size={16} />} title="Support">
        <p className="admin-desc">Questions or problems: contact the Testlane team.</p>
      </AdminSection>
    </AdminPageShell>
  )
}
