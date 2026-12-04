'use client'

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { shouldOpenSearch } from '../lib/search-open'

interface FreshUIContextValue {
  searchOpen: boolean
  openSearch: () => void
  closeSearch: () => void
  createCaseOpen: boolean
  createCaseFolderId: string | null
  openCreateCase: (folderId?: string | null) => void
  closeCreateCase: () => void
  createRunOpen: boolean
  openCreateRun: () => void
  closeCreateRun: () => void
  notificationsOpen: boolean
  openNotifications: () => void
  closeNotifications: () => void
  importResumeRequest: { nonce: number; jobId?: string } | null
  requestOpenImport: (jobId?: string) => void
  clearImportResume: () => void
  /** BUG-231: ask Test Cases (of `projectKey`, when given) to select a folder once its folders have loaded. */
  openFolderRequest: OpenFolderRequest | null
  requestOpenFolder: (folderId: string, projectKey?: string) => void
  clearOpenFolder: () => void
}

export type OpenFolderRequest = { nonce: number; folderId: string; projectKey?: string }

/**
 * BUG-231: the admin area has no FreshUIProvider, so its Open link hands the folder to Test
 * Cases through this one-shot sessionStorage key (as PlansScreen's Recycle Bin flag does).
 */
export const OPEN_FOLDER_HANDOFF_KEY = 'testlane-open-folder'
/** BUG-280: Test Cases' query parameter for a folder to open, carried across an org switch. */
export const OPEN_FOLDER_PARAM = 'openFolder'

const FreshUIContext = createContext<FreshUIContextValue | null>(null)

export function FreshUIProvider({ children }: { children: ReactNode }) {
  const [searchOpen, setSearchOpen] = useState(false)
  const [createCaseOpen, setCreateCaseOpen] = useState(false)
  const [createCaseFolderId, setCreateCaseFolderId] = useState<string | null>(null)
  const [createRunOpen, setCreateRunOpen] = useState(false)
  const [notificationsOpen, setNotificationsOpen] = useState(false)
  const [importResumeRequest, setImportResumeRequest] = useState<{ nonce: number; jobId?: string } | null>(null)
  const [openFolderRequest, setOpenFolderRequest] = useState<OpenFolderRequest | null>(null)

  const openSearch = useCallback(() => setSearchOpen(true), [])
  const closeSearch = useCallback(() => setSearchOpen(false), [])
  const openCreateCase = useCallback((folderId?: string | null) => {
    setCreateCaseFolderId(folderId ?? null)
    setCreateCaseOpen(true)
  }, [])
  const closeCreateCase = useCallback(() => setCreateCaseOpen(false), [])
  const openCreateRun = useCallback(() => setCreateRunOpen(true), [])
  const closeCreateRun = useCallback(() => setCreateRunOpen(false), [])
  const openNotifications = useCallback(() => setNotificationsOpen(true), [])
  const closeNotifications = useCallback(() => setNotificationsOpen(false), [])
  const requestOpenImport = useCallback((jobId?: string) => {
    setImportResumeRequest({ nonce: Date.now(), ...(jobId ? { jobId } : {}) })
  }, [])
  const clearImportResume = useCallback(() => setImportResumeRequest(null), [])
  const requestOpenFolder = useCallback((folderId: string, projectKey?: string) => {
    setOpenFolderRequest({ nonce: Date.now(), folderId, ...(projectKey ? { projectKey } : {}) })
  }, [])
  const clearOpenFolder = useCallback(() => setOpenFolderRequest(null), [])
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        // BUG-421: not over an open dialog (a popup, the unsaved prompt, the search itself): the page behind it is inert,
        // and a result's Discard prompt would name work that a navigation doesn't drop.
        if (shouldOpenSearch(document)) setSearchOpen(true)
      }
      if (e.key === 'Escape') {
        setSearchOpen(false)
        setCreateCaseOpen(false)
        setCreateRunOpen(false)
        setNotificationsOpen(false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const value = useMemo(
    () => ({
      searchOpen,
      openSearch,
      closeSearch,
      createCaseOpen,
      createCaseFolderId,
      openCreateCase,
      closeCreateCase,
      createRunOpen,
      openCreateRun,
      closeCreateRun,
      notificationsOpen,
      openNotifications,
      closeNotifications,
      importResumeRequest,
      requestOpenImport,
      clearImportResume,
      openFolderRequest,
      requestOpenFolder,
      clearOpenFolder,
    }),
    [
      searchOpen,
      createCaseOpen,
      createCaseFolderId,
      createRunOpen,
      notificationsOpen,
      openSearch,
      closeSearch,
      openCreateCase,
      closeCreateCase,
      openCreateRun,
      closeCreateRun,
      openNotifications,
      closeNotifications,
      importResumeRequest,
      requestOpenImport,
      clearImportResume,
      openFolderRequest,
      requestOpenFolder,
      clearOpenFolder,
    ],
  )

  return <FreshUIContext.Provider value={value}>{children}</FreshUIContext.Provider>
}

export function useFreshUI() {
  const ctx = useContext(FreshUIContext)
  if (!ctx) throw new Error('useFreshUI must be used within FreshUIProvider')
  return ctx
}
