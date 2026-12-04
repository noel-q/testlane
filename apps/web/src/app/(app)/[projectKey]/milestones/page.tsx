import { redirect } from 'next/navigation'

/**
 * VF-32 / SN-20 — Milestones is hidden for MVP, not deleted. The screen lives on
 * in fresh/screens/MilestonesScreen.tsx; this route redirects so the page cannot
 * be reached directly. Restore by rendering <MilestonesScreen /> again and
 * re-adding the FreshShell TESTING_NAV entry.
 */
export default async function ProjectMilestonesPage({
  params,
}: { params: Promise<{ projectKey: string }> }) {
  const { projectKey } = await params
  redirect(`/${projectKey}/dashboard`)
}
