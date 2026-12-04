/**
 * WI-118: a short "Chrome on macOS" from a user-agent string, for My Account's Recent sign-ins.
 * Pure and small on purpose: the common desktop and mobile browsers only, no dependency.
 */
export function describeUserAgent(ua: string | null | undefined): string {
  if (!ua) return 'Unknown browser'
  // Order matters: Edge and Chrome both say "Chrome", Chrome and Safari both say "Safari".
  const browser = /Edg(e|A|iOS)?\//.test(ua)
    ? 'Edge'
    : /(Firefox|FxiOS)\//.test(ua)
      ? 'Firefox'
      : /(Chrome|CriOS|Chromium)\//.test(ua)
        ? 'Chrome'
        : /Safari\//.test(ua) && /Version\//.test(ua)
          ? 'Safari'
          : null
  if (!browser) return 'Unknown browser'
  const system = /iPhone|iPad|iPod/.test(ua)
    ? 'iOS'
    : /Android/.test(ua)
      ? 'Android'
      : /Windows/.test(ua)
        ? 'Windows'
        : /Mac OS X|Macintosh/.test(ua)
          ? 'macOS'
          : /Linux|X11/.test(ua)
            ? 'Linux'
            : null
  return system ? `${browser} on ${system}` : browser
}
