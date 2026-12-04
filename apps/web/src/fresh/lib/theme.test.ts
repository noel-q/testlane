import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import {
  currentAppliedTheme,
  DEFAULT_PREFERRED,
  flipThemeKind,
  parsePreferredThemes,
  parseThemeChoice,
  profileThemeFor,
  readPreferredThemes,
  readThemeChoice,
  resolveTheme,
  THEME_BOOT_SCRIPT,
  THEME_CHANGE_EVENT,
  THEMES,
  type ThemeId,
} from './theme'

const ids = THEMES.map((theme) => theme.id)
const darkIds = THEMES.filter((theme) => theme.kind === 'dark').map((theme) => theme.id)
const lightIds = THEMES.filter((theme) => theme.kind === 'light').map((theme) => theme.id)

type Stub = { cookie: string; dark: boolean | null; pathname: string }

/** A browser-like global scope for the module's functions: document, window and matchMedia. */
function installGlobals({ cookie, dark }: Stub) {
  const g = globalThis as Record<string, unknown>
  g.document = { cookie, documentElement: { getAttribute: () => null, setAttribute: () => {} } }
  g.window = dark === null ? {} : { matchMedia: () => ({ matches: dark }) }
}

function clearGlobals() {
  const g = globalThis as Record<string, unknown>
  delete g.document
  delete g.window
}

/** Runs the boot script against stubs and returns the two attributes it set. */
function runBootScript({ cookie, dark, pathname }: Stub): Record<string, string> {
  const set: Record<string, string> = {}
  const document = { cookie, documentElement: { setAttribute: (name: string, value: string) => (set[name] = value) } }
  const matchMedia = dark === null ? undefined : () => ({ matches: dark })
  new Function('document', 'location', 'matchMedia', THEME_BOOT_SCRIPT)(document, { pathname }, matchMedia)
  return set
}

function cookieString(values: Record<string, string | undefined>): string {
  return Object.entries(values)
    .filter(([, value]) => value !== undefined)
    .map(([name, value]) => `${name}=${value}`)
    .join('; ')
}

afterEach(clearGlobals)

describe('resolveTheme (WI-123 themes)', () => {
  const preferred = { light: 'light' as ThemeId, dark: 'black' as ThemeId }

  it('treats no choice as Light, whatever the system says', () => {
    assert.equal(resolveTheme(null, false, preferred), 'light')
    assert.equal(resolveTheme(null, true, preferred), 'light')
  })

  it('returns a chosen theme id itself, whatever the system says', () => {
    for (const id of ids) {
      assert.equal(resolveTheme(id, false, preferred), id)
      assert.equal(resolveTheme(id, true, preferred), id)
    }
  })

  it('maps System to the preferred theme of the system kind, for every preferred pair', () => {
    for (const light of lightIds) {
      for (const dark of darkIds) {
        assert.equal(resolveTheme('system', true, { light, dark }), dark)
        assert.equal(resolveTheme('system', false, { light, dark }), light)
      }
    }
  })
})

describe('cookie parsing', () => {
  it('reads a valid choice, and ignores an unknown or missing one', () => {
    for (const id of ids) assert.equal(parseThemeChoice(id), id)
    assert.equal(parseThemeChoice('system'), 'system')
    for (const junk of ['purple', '', 'Dark', 'constructor', '__proto__']) assert.equal(parseThemeChoice(junk), null)
    assert.equal(parseThemeChoice(null), null)
  })

  it('reads preferred themes of the right kind, and defaults an unknown, wrong-kind or missing one', () => {
    assert.deepEqual(parsePreferredThemes('light', 'hc-dark'), { light: 'light', dark: 'hc-dark' })
    for (const dark of darkIds) assert.equal(parsePreferredThemes(null, dark).dark, dark)
    assert.deepEqual(parsePreferredThemes('dimmed', 'light'), DEFAULT_PREFERRED)
    assert.deepEqual(parsePreferredThemes('purple', 'purple'), DEFAULT_PREFERRED)
    assert.deepEqual(parsePreferredThemes(null, null), DEFAULT_PREFERRED)
  })

  it('reads the cookies from document.cookie', () => {
    installGlobals({ cookie: 'a=1; testlane-theme=dimmed; testlane-theme-dark=black; testlane-theme-light=dark', dark: false, pathname: '/' })
    assert.equal(readThemeChoice(), 'dimmed')
    assert.deepEqual(readPreferredThemes(), { light: 'light', dark: 'black' })
  })
})

describe('profileThemeFor', () => {
  it('mirrors the kind of the choice', () => {
    assert.equal(profileThemeFor('system'), 'System')
    assert.equal(profileThemeFor('light'), 'Light')
    for (const id of darkIds) assert.equal(profileThemeFor(id), 'Dark')
  })
})

/**
 * A cookie jar behind `document.cookie` (writes replace by name, attributes dropped), a recording
 * `<html>` and `window` with matchMedia and dispatchEvent, for the functions that write.
 */
function installJar(initial: Record<string, string>, dark: boolean) {
  const jar = new Map(Object.entries(initial))
  const attributes: Record<string, string> = {}
  const events: string[] = []
  const g = globalThis as Record<string, unknown>
  g.document = {
    get cookie() {
      return [...jar].map(([name, value]) => `${name}=${value}`).join('; ')
    },
    set cookie(line: string) {
      const [pair] = line.split(';')
      const at = pair!.indexOf('=')
      jar.set(pair!.slice(0, at).trim(), pair!.slice(at + 1).trim())
    },
    documentElement: {
      getAttribute: (name: string) => attributes[name] ?? null,
      setAttribute: (name: string, value: string) => (attributes[name] = value),
    },
  }
  g.window = { matchMedia: () => ({ matches: dark }), dispatchEvent: (event: Event) => events.push(event.type) }
  return { jar, attributes, events }
}

describe('flipThemeKind (N-WI-6, the profile drop-down switch)', () => {
  it('goes from Light to the preferred dark theme, applies it and announces it', () => {
    const { jar, attributes, events } = installJar({ 'testlane-theme': 'light', 'testlane-theme-dark': 'black' }, false)
    assert.equal(flipThemeKind('/DP/dashboard'), 'black')
    assert.equal(jar.get('testlane-theme'), 'black')
    assert.equal(jar.get('testlane-theme-light'), 'light')
    assert.deepEqual(attributes, { 'data-theme': 'black', 'data-theme-kind': 'dark' })
    assert.deepEqual(events, [THEME_CHANGE_EVENT])
  })

  it('uses the default dark theme when none was picked', () => {
    installJar({ 'testlane-theme': 'light' }, false)
    assert.equal(flipThemeKind('/'), DEFAULT_PREFERRED.dark)
  })

  it('remembers the dark theme in use: Dimmed, flipped to light and back, is Dimmed again', () => {
    const { jar } = installJar({ 'testlane-theme': 'dimmed' }, false)
    assert.equal(flipThemeKind('/'), 'light')
    assert.equal(jar.get('testlane-theme-dark'), 'dimmed')
    assert.equal(flipThemeKind('/'), 'dimmed')
    assert.equal(jar.get('testlane-theme'), 'dimmed')
  })

  it('returns to whichever dark theme was in use last (True black)', () => {
    const { jar } = installJar({ 'testlane-theme': 'black', 'testlane-theme-light': 'light' }, false)
    assert.equal(flipThemeKind('/'), 'light')
    assert.equal(flipThemeKind('/'), 'black')
    assert.equal(jar.get('testlane-theme-dark'), 'black')
  })

  it('turns Follow my computer off and uses the other kind, remembering the one in use', () => {
    const dark = installJar({ 'testlane-theme': 'system', 'testlane-theme-dark': 'hc-dark' }, true)
    assert.equal(flipThemeKind('/'), 'light')
    assert.equal(dark.jar.get('testlane-theme'), 'light')
    assert.equal(dark.jar.get('testlane-theme-dark'), 'hc-dark')
    const light = installJar({ 'testlane-theme': 'system', 'testlane-theme-dark': 'dimmed' }, false)
    assert.equal(flipThemeKind('/'), 'dimmed')
    assert.equal(light.jar.get('testlane-theme'), 'dimmed')
  })

  it('treats unknown cookies as Light and never stores a wrong-kind preferred theme', () => {
    const { jar } = installJar({ 'testlane-theme': 'Dark', 'testlane-theme-light': 'black', 'testlane-theme-dark': 'nope' }, true)
    assert.equal(flipThemeKind('/'), DEFAULT_PREFERRED.dark)
    assert.equal(jar.get('testlane-theme-light'), 'light')
    assert.equal(jar.get('testlane-theme'), DEFAULT_PREFERRED.dark)
  })
})

describe('THEME_BOOT_SCRIPT agrees with currentAppliedTheme', () => {
  const choices: (string | undefined)[] = [undefined, ...ids, 'system', 'purple', 'constructor', '']
  const lightPrefs: (string | undefined)[] = [undefined, 'light', 'dark', 'purple']
  const darkPrefs: (string | undefined)[] = [undefined, ...darkIds, 'light', 'purple']
  const systems: (boolean | null)[] = [true, false, null]
  const paths = ['/DP/dashboard', '/admin/users', '/login', '/share/abc', '/demo', '/demonstration', '/account/profile']
  it('sets the same id and kind for every cookie, system and path combination', () => {
    let cases = 0
    {
      for (const choice of choices) {
        for (const light of lightPrefs) {
          for (const dark of darkPrefs) {
            for (const system of systems) {
              for (const pathname of paths) {
                const stub = {
                  cookie: cookieString({
                    'testlane-theme': choice,
                    'testlane-theme-light': light,
                    'testlane-theme-dark': dark,
                  }),
                  dark: system,
                  pathname,
                }
                const boot = runBootScript(stub)
                installGlobals(stub)
                const expected = currentAppliedTheme(pathname)
                const kind = THEMES.find((theme) => theme.id === expected)!.kind
                assert.deepEqual(boot, { 'data-theme': expected, 'data-theme-kind': kind }, JSON.stringify(stub))
                cases++
              }
            }
          }
        }
      }
    }
    assert.ok(cases > 1000)
  })

  it('applies the stored theme (the switch is on), and no cookie means Light', () => {
    const stored = { cookie: 'testlane-theme=black', dark: false, pathname: '/DP/dashboard' }
    assert.deepEqual(runBootScript(stored), { 'data-theme': 'black', 'data-theme-kind': 'dark' })
    const none = { ...stored, cookie: '' }
    assert.deepEqual(runBootScript(none), { 'data-theme': 'light', 'data-theme-kind': 'light' })
  })

  it('keeps light-only paths light and uses the default dark theme for a wrong-kind preferred id', () => {
    const login = { cookie: 'testlane-theme=hc-dark', dark: true, pathname: '/login' }
    assert.deepEqual(runBootScript(login), { 'data-theme': 'light', 'data-theme-kind': 'light' })
    const wrongKind = { cookie: 'testlane-theme=system; testlane-theme-dark=light', dark: true, pathname: '/DP/plans' }
    assert.deepEqual(runBootScript(wrongKind), { 'data-theme': 'dark', 'data-theme-kind': 'dark' })
  })

  it('stays small', () => {
    assert.ok(THEME_BOOT_SCRIPT.length < 1200, `${THEME_BOOT_SCRIPT.length} characters`)
  })
})
