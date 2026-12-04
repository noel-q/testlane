'use client'

import { useEffect } from 'react'

export function useResizablePanes() {
  useEffect(() => {
    function onMouseDown(e: MouseEvent) {
      const handle = (e.target as HTMLElement).closest('.resizer-v, .resizer-h') as HTMLElement | null
      if (!handle) return
      const resizeHandle = handle
      e.preventDefault()

      const type = resizeHandle.dataset.resize
      const min = Number(resizeHandle.dataset.min || 180)
      const maxAttr = resizeHandle.dataset.max
      const maxHalf = resizeHandle.dataset.maxHalf === 'true'
      const startX = e.clientX
      const startY = e.clientY
      let start = 0

      if (type === 'suite-tree') {
        start = document.querySelector('.suite-tree')?.getBoundingClientRect().width ?? 0
      } else if (type === 'case-detail') {
        const raw = getComputedStyle(document.documentElement).getPropertyValue('--case-detail-width').trim()
        start = raw ? parseFloat(raw) : (document.querySelector('.dp.open')?.getBoundingClientRect().width ?? 360)
        document.querySelector('.dp.open')?.classList.add('no-transition')
      } else if (type === 'plan-list') {
        start = document.querySelector('.pl-list-pane')?.getBoundingClientRect().width ?? 0
      } else if (type === 'run-list') {
        start = document.querySelector('.ec-pane')?.getBoundingClientRect().width ?? 0
      } else if (type === 'issue-detail') {
        const raw = getComputedStyle(document.documentElement).getPropertyValue('--issue-detail-width').trim()
        start = raw ? parseFloat(raw) : (document.querySelector('.issue-catalog-detail')?.getBoundingClientRect().width ?? 380)
        document.querySelector('.issue-catalog-detail')?.classList.add('no-transition')
      } else if (type === 'run-summary') {
        const root = document.documentElement
        const raw = getComputedStyle(root).getPropertyValue('--run-summary-height').trim()
        const summary = resizeHandle.parentElement?.querySelector('.ec-summary-section')
        start = raw ? parseFloat(raw) : (summary?.getBoundingClientRect().height ?? 0)
      }

      function paneMax(): number {
        if (type === 'run-summary') {
          const pane = resizeHandle.parentElement?.closest('.ec-pane')
          const height = pane?.getBoundingClientRect().height ?? window.innerHeight
          return Math.max(min, Math.floor(height * 0.7))
        }
        if (maxHalf && type === 'run-list') {
          const lay = document.querySelector('.runs-v12 .tr-lay') ?? document.querySelector('.tr-lay')
          const w = lay?.getBoundingClientRect().width ?? window.innerWidth
          return Math.max(min, Math.floor(w * 0.5))
        }
        return Number(maxAttr || 600)
      }

      function onMove(ev: MouseEvent) {
        const root = document.documentElement
        const max = paneMax()
        if (type === 'run-summary') {
          const dy = ev.clientY - startY
          const val = Math.max(min, Math.min(max, start + dy))
          root.style.setProperty('--run-summary-height', `${val}px`)
          return
        }

        const dx = ev.clientX - startX
        if (type === 'case-detail') {
          const val = Math.max(min, Math.min(max, start - dx))
          root.style.setProperty('--case-detail-width', `${val}px`)
        } else if (type === 'issue-detail') {
          const val = Math.max(min, Math.min(max, start - dx))
          root.style.setProperty('--issue-detail-width', `${val}px`)
        } else {
          const val = Math.max(min, Math.min(max, start + dx))
          if (type === 'suite-tree') root.style.setProperty('--suite-tree-width', `${val}px`)
          if (type === 'plan-list') root.style.setProperty('--plan-list-width', `${val}px`)
          if (type === 'run-list') root.style.setProperty('--run-list-width', `${val}px`)
        }
      }

      function onUp() {
        document.removeEventListener('mousemove', onMove)
        document.removeEventListener('mouseup', onUp)
        if (type === 'case-detail') {
          document.querySelector('.dp.open')?.classList.remove('no-transition')
        }
        if (type === 'issue-detail') {
          document.querySelector('.issue-catalog-detail')?.classList.remove('no-transition')
        }
      }

      document.addEventListener('mousemove', onMove)
      document.addEventListener('mouseup', onUp)
    }

    document.addEventListener('mousedown', onMouseDown)
    return () => document.removeEventListener('mousedown', onMouseDown)
  }, [])
}
