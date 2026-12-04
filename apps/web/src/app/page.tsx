import { HomeLanding } from '@/fresh/components/HomeLanding'
import { DEFAULT_PROJECT_KEY } from '@/fresh/lib/project-routes'

export default function HomePage() {
  return (
    <>
      {/* No-JS / first-paint fallback — matches pre-VF-14 server redirect. */}
      <noscript>
        <meta httpEquiv="refresh" content={`0;url=/${DEFAULT_PROJECT_KEY}/dashboard`} />
      </noscript>
      <HomeLanding />
    </>
  )
}
