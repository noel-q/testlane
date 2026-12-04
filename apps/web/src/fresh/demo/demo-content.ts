// Public /demo page copy. The walkthrough video is not published in this repository: set `video.src`
// (and, optionally, `poster`, `captions` and `durationLabel`) to a file under apps/web/public/demo/ to show the
// player. Chapter starts are in seconds from the start of that video.

export type DemoChapter = { start: number /* seconds */; title: string; summary?: string }
export type DemoFeature = { icon: string /* lucide-react export name */; title: string; body: string }

export const DEMO_CONTENT = {
  title: 'See Testlane in action',
  intro:
    'A tour of the main screens: live dashboards, folder-based test cases, query-built plans, keyboard-first execution and Jira-linked traceability.',
  video: {
    src: null as string | null,
    poster: null as string | null,
    captions: null as string | null,
    durationLabel: null as string | null,
  },
  chapters: [
    { start: 0, title: 'Sign-in', summary: 'Every session starts with a real sign-in.' },
    { start: 8, title: 'Live dashboard', summary: 'Server-calculated pass rates and coverage, rearrangeable panels.' },
    { start: 30, title: 'Test cases and folders', summary: 'Folders, row density and instant bulk actions.' },
    { start: 46, title: 'CSV import', summary: 'Map columns and keep the folder hierarchy, with live progress.' },
    { start: 71, title: 'Creating and editing cases', summary: 'Full form or Quick create, resizable panes.' },
    { start: 100, title: 'Run history on a case', summary: 'Past results, with the run each one came from.' },
    { start: 107, title: 'Test plans', summary: 'Plans built from live queries that resolve as you build.' },
    { start: 135, title: 'Keyboard-first execution', summary: 'One keypress per result, auto-advance, closed runs.' },
    { start: 155, title: 'Requirements and defects', summary: 'Jira issues linked or created straight from Testlane.' },
    { start: 189, title: 'Reports and sharing', summary: 'Pass rate, coverage and failures by module, shareable by link.' },
    { start: 200, title: 'Projects and administration', summary: 'Project switching, users, roles, integrations and custom fields.' },
    { start: 215, title: 'Audit Trail', summary: 'Every action logged across the whole team.' },
  ] as DemoChapter[],
  features: [
    { icon: 'LayoutDashboard', title: 'Live dashboard', body: 'Pass rates, coverage and trends calculated on the server and updated live. Drag panels into the layout you want.' },
    { icon: 'FolderTree', title: 'Real folders, fast import', body: 'Cases live in nested folders. Bulk-import a CSV, map the columns and keep the folder hierarchy intact.' },
    { icon: 'ListFilter', title: 'Query-built test plans', body: 'Combine conditions on any field and watch the case list resolve as you build the plan.' },
    { icon: 'Keyboard', title: 'Keyboard-first execution', body: 'Pass, fail, block or skip in one keypress, with auto-advance. Sealing a run locks the results.' },
    { icon: 'Link2', title: 'Jira traceability', body: 'Requirements and defects are Jira issues, linked or created from Testlane and shown on every case.' },
    { icon: 'ShieldCheck', title: 'Reports and audit trail', body: 'Shareable reports by plan and date range, and an append-only log of every action.' },
  ] as DemoFeature[],
  cta: { label: 'Return to Testlane', href: '/' },
} as const
