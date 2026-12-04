'use client'

/**
 * XCUT-01: root error boundary. Deliberately self-contained (inline styles,
 * no fresh.css classes) — this can render after the (app) layout that owns
 * fresh.css has already unmounted due to the error it's catching.
 */
export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string }
  reset: () => void
}) {
  return (
    <div
      style={{
        minHeight: '100dvh',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 16,
        padding: 24,
        textAlign: 'center',
        fontFamily:
          'Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif',
        color: '#0B1821',
        background: '#F6F7F9',
      }}
    >
      <div style={{ fontSize: 15, fontWeight: 700, color: '#003B71' }}>Testlane</div>
      <h1 style={{ fontSize: 20, fontWeight: 700, margin: 0 }}>
        Something went wrong
      </h1>
      <p style={{ fontSize: 13.5, color: '#5C707E', maxWidth: 420, margin: 0 }}>
        An unexpected error occurred while loading this page. You can try again,
        or head back to the dashboard.
      </p>
      {error.digest ? (
        <p style={{ fontSize: 11.5, color: '#5C707E', margin: 0 }}>
          Reference: {error.digest}
        </p>
      ) : null}
      <div style={{ display: 'flex', gap: 10, marginTop: 4 }}>
        <button
          type="button"
          onClick={reset}
          style={{
            height: 32,
            padding: '0 14px',
            borderRadius: 6,
            border: '1px solid #186FC6',
            background: '#186FC6',
            color: '#fff',
            fontSize: 12.5,
            fontWeight: 600,
            cursor: 'pointer',
          }}
        >
          Try again
        </button>
        <a
          href="/login"
          style={{
            height: 32,
            padding: '0 14px',
            borderRadius: 6,
            border: '1px solid #DBE1E5',
            background: '#FFFFFF',
            color: '#324553',
            fontSize: 12.5,
            fontWeight: 600,
            textDecoration: 'none',
            display: 'inline-flex',
            alignItems: 'center',
          }}
        >
          Back to Testlane
        </a>
      </div>
      {/* N-WI-22: outside the app's providers, so a plain link to Help's form, not the dialog. */}
      <a href="/help?tab=tickets&report=1" style={{ fontSize: 12.5, color: '#186FC6', fontWeight: 600 }}>
        Report this problem
      </a>
    </div>
  )
}
