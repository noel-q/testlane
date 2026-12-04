'use client'

import { CreateCaseModal } from './CreateCaseModal'
import { CreateRunModal } from './CreateRunModal'
import { SearchModal } from './SearchModal'
import { useFreshUI } from '../hooks/useFreshUI'
import { HelpKeyListener } from '../hooks/useOpenHelp'

export function GlobalModals() {
  const { createRunOpen, closeCreateRun } = useFreshUI()

  return (
    <>
      <SearchModal />
      <CreateCaseModal />
      {/* BUG-303: each mounted CreateRunModal needs its own guard id; Test Runs' own instance keeps the default. */}
      <CreateRunModal open={createRunOpen} onClose={closeCreateRun} guardId="create-run-modal-global" />
      {/* N-WI-12: `?` opens Help on every screen (the shortcuts list is Help's Shortcuts tab). */}
      <HelpKeyListener />
    </>
  )
}
