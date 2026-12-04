'use client'

import { useEffect } from 'react'
import { installSupportRecorder } from '@/fresh/lib/support-context-recorder'

/** N-WI-22: installs the context recorder's window listeners once per tab. Renders nothing. */
export function SupportRecorderInstaller() {
  useEffect(() => {
    installSupportRecorder()
  }, [])
  return null
}
