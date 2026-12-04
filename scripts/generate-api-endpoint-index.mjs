/**
 * One-off docs helper: walk Next.js App Router API routes and emit a Markdown
 * table of Method / Path / Route file / Purpose.
 *
 * Usage (from repo root):
 *   node scripts/generate-api-endpoint-index.mjs
 *   node scripts/generate-api-endpoint-index.mjs --dump
 *
 * `--dump` prints compact METHOD|PATH|comment|calls rows for hand-annotating
 * purposes. Default mode prints grouped Markdown tables. Purpose text comes
 * from scripts/api-endpoint-purposes.json (METHOD PATH → one-line purpose).
 *
 * Not wired into CI or `pnpm build`.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const API_ROOT = path.join(ROOT, 'apps/web/src/app/api')
const APP_ROOT = path.join(ROOT, 'apps/web/src/app')
const PURPOSES_PATH = path.join(ROOT, 'scripts/api-endpoint-purposes.json')

const METHOD_FN =
  /^export\s+(?:async\s+)?function\s+(GET|POST|PUT|PATCH|DELETE)\b/gm
const METHOD_REEXPORT =
  /^export\s*\{[^}]*\bas\s+(GET|POST|PUT|PATCH|DELETE)\b/gm

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else if (entry.name === 'route.ts') out.push(full)
  }
  return out
}

function fileToPath(file) {
  const rel = path.relative(APP_ROOT, file).split(path.sep).join('/')
  return '/' + rel.replace(/\/route\.ts$/, '')
}

function extractMethods(source) {
  const methods = new Set()
  METHOD_FN.lastIndex = 0
  let m
  while ((m = METHOD_FN.exec(source))) methods.add(m[1])
  METHOD_REEXPORT.lastIndex = 0
  while ((m = METHOD_REEXPORT.exec(source))) {
    const innerRe = /\bas\s+(GET|POST|PUT|PATCH|DELETE)\b/g
    let n
    while ((n = innerRe.exec(m[0]))) methods.add(n[1])
  }
  return [...methods]
}

function commentBefore(source, method) {
  const fn = new RegExp(
    String.raw`(?:^|\n)((?:[ \t]*(?://[^\n]*|/\*(?:(?!\*/)[\s\S])*\*/)\s*)*)export\s+(?:async\s+)?function\s+${method}\b`,
  )
  const m = fn.exec(source)
  if (!m) return ''
  return m[1]
    .replace(/\/\*+|\*+\//g, '')
    .split('\n')
    .map((l) => l.replace(/^\s*(?:\/\/|\*)\s?/, '').trim())
    .filter(Boolean)
    .join(' ')
    .slice(0, 240)
}

function handlerCalls(source, method) {
  const start = source.search(
    new RegExp(String.raw`export\s+(?:async\s+)?function\s+${method}\b`),
  )
  if (start < 0) return []
  const rest = source.slice(start)
  const next = rest.search(
    /\nexport\s+(?:async\s+)?function\s+(GET|POST|PUT|PATCH|DELETE)\b/,
  )
  const body = next >= 0 ? rest.slice(0, next) : rest
  const calls = new Set()
  const re = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g
  const skip = new Set([
    'export',
    'async',
    'function',
    'await',
    'if',
    'for',
    'while',
    'switch',
    'catch',
    'try',
    'return',
    'void',
    'typeof',
    'Number',
    'String',
    'Boolean',
    'Date',
    'JSON',
    'URL',
    'Error',
    'Buffer',
    'Promise',
    'parseInt',
    'parseFloat',
    'isNaN',
    'encodeURIComponent',
    'decodeURIComponent',
  ])
  let m
  while ((m = re.exec(body))) {
    if (!skip.has(m[1])) calls.add(m[1])
  }
  return [...calls].slice(0, 12)
}

function familyOf(apiPath) {
  const rest = apiPath.replace(/^\/api\//, '')
  const first = rest.split('/')[0]
  if (first === 'projects') return 'projects'
  if (first === 'admin') return 'admin'
  if (first === 'auth') return 'auth'
  if (first === 'custom-fields') return 'custom-fields'
  if (first === 'mail') return 'mail'
  if (first === 'runs') return 'runs'
  if (first === 'users') return 'users'
  return 'misc'
}

const FAMILY_ORDER = [
  'admin',
  'auth',
  'custom-fields',
  'mail',
  'projects',
  'runs',
  'users',
  'misc',
]

const FAMILY_HEADING = {
  admin: 'admin/',
  auth: 'auth/',
  'custom-fields': 'custom-fields/',
  mail: 'mail/',
  projects: 'projects/',
  runs: 'runs/',
  users: 'users/',
  misc: 'misc',
}

function loadPurposes() {
  if (!fs.existsSync(PURPOSES_PATH)) return {}
  return JSON.parse(fs.readFileSync(PURPOSES_PATH, 'utf8'))
}

function collect() {
  const files = walk(API_ROOT).sort()
  const rows = []
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8')
    const apiPath = fileToPath(file)
    const rel = path.relative(ROOT, file).split(path.sep).join('/')
    const methods = extractMethods(source)
    for (const method of methods) {
      rows.push({
        method,
        path: apiPath,
        file: rel,
        comment: commentBefore(source, method),
        calls: handlerCalls(source, method),
        family: familyOf(apiPath),
      })
    }
  }
  rows.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method))
  return { files: files.length, rows }
}

function mdEscape(s) {
  return String(s).replace(/\|/g, '\\|').replace(/\n/g, ' ')
}

function emitMarkdown({ files, rows }) {
  const purposes = loadPurposes()
  const missing = []
  const lines = []
  lines.push(
    `<!-- Regenerated by: node scripts/generate-api-endpoint-index.mjs — ${files} route.ts files, ${rows.length} method+path rows. -->`,
  )
  lines.push('')
  for (const family of FAMILY_ORDER) {
    const group = rows.filter((r) => r.family === family)
    if (group.length === 0) continue
    lines.push(`### ${FAMILY_HEADING[family]}`)
    lines.push('')
    lines.push('| Method | Path | Route file | Purpose |')
    lines.push('|--------|------|------------|---------|')
    for (const r of group) {
      const key = `${r.method} ${r.path}`
      const purpose = purposes[key] || r.comment || ''
      if (!purposes[key]) missing.push(key)
      lines.push(
        `| ${r.method} | \`${r.path}\` | \`${r.file}\` | ${mdEscape(purpose)} |`,
      )
    }
    lines.push('')
  }
  return { markdown: lines.join('\n'), missing }
}

function emitDump({ files, rows }) {
  const lines = [`# ${files} files, ${rows.length} method+path rows`]
  for (const r of rows) {
    lines.push(
      `${r.method}\t${r.path}\t${r.comment || '-'}\t${r.calls.join(', ')}`,
    )
  }
  return lines.join('\n')
}

const dump = process.argv.includes('--dump')
const collected = collect()
if (dump) {
  process.stdout.write(emitDump(collected) + '\n')
} else {
  const { markdown, missing } = emitMarkdown(collected)
  process.stdout.write(markdown)
  if (missing.length) {
    process.stderr.write(
      `\n[warn] ${missing.length} rows have no purpose in scripts/api-endpoint-purposes.json\n`,
    )
  }
}
