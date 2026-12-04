import { redirect } from 'next/navigation'

/** N-WI-12 (Help page): Help replaced AI Studio; an old AI Studio link opens Help. */
export default async function ProjectAiStudioPage({
  params,
}: { params: Promise<{ projectKey: string }> }) {
  const { projectKey } = await params
  redirect(`/${encodeURIComponent(projectKey)}/help`)
}
