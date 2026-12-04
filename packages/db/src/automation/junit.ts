/**
 * VF-40 (Automated results ingestion API, AUT-02): JUnit XML → tests. Pure, no database imports.
 *
 * Root `<testsuites>` or a bare `<testsuite>`, nested suites allowed; each `<testcase>` is one test.
 * classname is the attribute, else the nearest enclosing suite's name. `<failure>`/`<error>` → fail,
 * `<skipped>` → skip, else pass. The same classname + name twice: the last sets the result and the
 * earlier ones are its tries (WI-158b).
 *
 * Entities: the parser runs with processEntities off, so a DOCTYPE entity ("billion laughs") is never
 * expanded and stays as text. Only XML's five predefined entities and numeric character references are
 * decoded here, so a failure message reads `expected "a"`, not `expected &quot;a&quot;`.
 */

import { XMLParser, XMLValidator } from 'fast-xml-parser'
import { ReportParseError, toDurationMs, withEarlierTry, type ParsedReport, type ParsedTest } from './formats'

/** A failure comment is cut to this many characters. */
export const JUNIT_COMMENT_MAX = 4000

type XmlNode = Record<string, unknown>

const ARRAY_TAGS = new Set(['testsuite', 'testcase', 'failure', 'error', 'skipped'])

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '',
  textNodeName: '#text',
  processEntities: false,
  allowBooleanAttributes: true,
  parseTagValue: false,
  parseAttributeValue: false,
  isArray: (tagName) => ARRAY_TAGS.has(tagName),
})

const PREDEFINED_ENTITIES: Record<string, string> = {
  lt: '<',
  gt: '>',
  amp: '&',
  quot: '"',
  apos: "'",
}

function decodeXmlText(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|lt|gt|amp|quot|apos);/g, (whole, ref: string) => {
    if (ref[0] !== '#') return PREDEFINED_ENTITIES[ref]
    const code = ref[1] === 'x' || ref[1] === 'X' ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10)
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
  })
}

/** An element as parsed: an object with attributes, a bare string (text only) or '' (empty element). */
function asNode(value: unknown): XmlNode {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as XmlNode
  if (typeof value === 'string' && value !== '') return { '#text': value }
  return {}
}

function attr(node: XmlNode, name: string): string {
  const value = node[name]
  return typeof value === 'string' ? decodeXmlText(value) : ''
}

function textOf(node: XmlNode): string {
  const value = node['#text']
  return typeof value === 'string' ? decodeXmlText(value).trim() : ''
}

function children(node: XmlNode, tag: string): XmlNode[] {
  const value = node[tag]
  if (value === undefined) return []
  return (Array.isArray(value) ? value : [value]).map(asNode)
}

/** ISO 8601; a value with no offset is read as UTC. Null when missing or unreadable. */
function parseTimestamp(value: string): Date | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  const hasOffset = /(Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)
  const date = new Date(hasOffset ? trimmed : `${trimmed}Z`)
  return Number.isNaN(date.getTime()) ? null : date
}

function failureComment(tag: 'failure' | 'error', node: XmlNode): string {
  const head = `[${attr(node, 'type').trim() || tag}] ${attr(node, 'message').trim()}`.trimEnd()
  const body = textOf(node)
  const comment = body ? `${head}\n${body}` : head
  return comment.length > JUNIT_COMMENT_MAX ? comment.slice(0, JUNIT_COMMENT_MAX) : comment
}

function testOf(testcase: XmlNode, classname: string, name: string): ParsedTest {
  // WI-158a (A14): `time` (seconds) is the result's duration.
  const durationMs = toDurationMs(attr(testcase, 'time'))
  const failure = children(testcase, 'failure')[0]
  const error = children(testcase, 'error')[0]
  if (failure || error) {
    return {
      classname,
      name,
      status: 'fail',
      comment: failure ? failureComment('failure', failure) : failureComment('error', error),
      durationMs,
    }
  }
  const skipped = children(testcase, 'skipped')[0]
  if (skipped) {
    const message = attr(skipped, 'message').trim()
    return { classname, name, status: 'skip', comment: message || null, durationMs }
  }
  return { classname, name, status: 'pass', comment: null, durationMs }
}

export function parseJunit(text: string): ParsedReport {
  const xml = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text

  const valid = XMLValidator.validate(xml, { allowBooleanAttributes: true })
  if (valid !== true) {
    throw new ReportParseError('INVALID_REPORT', `Not well-formed XML: ${valid.err.msg} (line ${valid.err.line}).`)
  }

  const doc = parser.parse(xml) as XmlNode
  let suites: XmlNode[]
  let startedAt: Date | null = null
  if (doc.testsuites !== undefined) {
    const root = asNode(doc.testsuites)
    startedAt = parseTimestamp(attr(root, 'timestamp'))
    suites = children(root, 'testsuite')
  } else if (doc.testsuite !== undefined) {
    suites = children(doc, 'testsuite')
  } else {
    throw new ReportParseError('INVALID_REPORT', 'The report has no <testsuites> or <testsuite> root element.')
  }

  const byKey = new Map<string, ParsedTest>()
  let duplicates = 0
  let unnamed = 0

  const walk = (suite: XmlNode, enclosingName: string) => {
    if (!startedAt) startedAt = parseTimestamp(attr(suite, 'timestamp'))
    const suiteName = attr(suite, 'name') || enclosingName
    for (const testcase of children(suite, 'testcase')) {
      const name = attr(testcase, 'name')
      if (!name.trim()) {
        unnamed += 1
        continue
      }
      const classname = attr(testcase, 'classname') || suiteName
      const key = `${classname}\u0000${name}`
      let test = testOf(testcase, classname, name)
      const earlier = byKey.get(key)
      if (earlier) {
        // WI-158b (C2): a rerun is a try; the last occurrence sets the result, in its own place.
        duplicates += 1
        byKey.delete(key)
        test = withEarlierTry(earlier, test)
      }
      byKey.set(key, test)
    }
    for (const nested of children(suite, 'testsuite')) walk(nested, suiteName)
  }
  for (const suite of suites) walk(suite, '')

  return { startedAt, tests: [...byKey.values()], duplicates, unnamed }
}
