import type { Metadata } from 'next'
import { DEMO_CONTENT } from '@/fresh/demo/demo-content'
import { DemoPage } from '@/fresh/demo/DemoPage'
import '@/fresh/styles/demo.css'

const poster =
  typeof DEMO_CONTENT.video.poster === 'string' ? DEMO_CONTENT.video.poster : null

export const metadata: Metadata = {
  title: 'Testlane — Product walkthrough',
  description: DEMO_CONTENT.intro,
  robots: { index: false, follow: false },
  openGraph: {
    title: 'Testlane — Product walkthrough',
    description: DEMO_CONTENT.intro,
    ...(poster ? { images: [poster] } : {}),
  },
}

export default function DemoRoutePage() {
  return <DemoPage />
}
