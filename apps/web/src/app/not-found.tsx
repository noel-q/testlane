/**
 * XCUT-01/02/03: root not-found boundary — unknown routes/projectKeys/
 * entities. Deliberately self-contained (inline styles, no fresh.css
 * classes), matching error.tsx's reasoning: this can render before/without
 * the (app) layout that owns fresh.css ever mounting.
 */
export default function NotFound() {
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
      <h1 style={{ fontSize: 20, fontWeight: 700, margin: 0 }}>Page not found</h1>
      <p style={{ fontSize: 13.5, color: '#5C707E', maxWidth: 420, margin: 0 }}>
        The page, project, or item you're looking for doesn't exist or may have
        been moved.
      </p>
      <a
        href="/login"
        style={{
          height: 32,
          padding: '0 14px',
          borderRadius: 6,
          border: '1px solid #186FC6',
          background: '#186FC6',
          color: '#fff',
          fontSize: 12.5,
          fontWeight: 600,
          textDecoration: 'none',
          display: 'inline-flex',
          alignItems: 'center',
          marginTop: 4,
        }}
      >
        Back to Testlane
      </a>
    </div>
  )
}
