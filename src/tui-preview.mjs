// What the live preview shows of a file. Pure functions over the answer of safeReadPreview(): nothing here opens a file,
// so nothing here can see a value that the redaction gate has hidden.
import { REDACTED } from './redact.mjs'

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/
const HEADING = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/

export const isMarkdown = file => /\.(?:md|markdown)$/i.test(file)

// Index of the first line after the block of settings at the top, or 0 when there is none (or it never ends).
function bodyStart(lines) {
  if (lines[0]?.trimEnd() !== '---') return 0
  const end = lines.findIndex((l, i) => i > 0 && l.trimEnd() === '---')
  return end + 1
}

// The description in that block. It can be on one line, quoted, or on the indented lines below its name.
function readDescription(lines) {
  const at = lines.findIndex(l => /^description:/.test(l))
  if (at < 0) return ''
  const first = lines[at].slice('description:'.length).trim(), parts = /^[|>][+-]?\d*$/.test(first) ? [] : [first]
  for (const l of lines.slice(at + 1)) {
    if (l.trim() && !/^\s/.test(l)) break
    parts.push(l.trim())
  }
  return parts.filter(Boolean).join(' ').replace(/^(["'])([\s\S]*)\1$/, '$2')
}

/**
 * The parts of a Markdown file: { description, headings, body }.
 * headings: [{ level, text, line, count, open }]. line starts at 1. count = its lines up to the next heading.
 * open: the file was cut off inside this one, so it is at least that long.
 * body: [{ text, heading, code }], one entry per line after the settings, with the marks of headings and code taken off.
 */
export function parseMarkdown({ lines, truncated = false }) {
  const start = bodyStart(lines), headings = [], body = []
  let fence = null
  for (let i = start; i < lines.length; i++) {
    const mark = FENCE.exec(lines[i])
    if (fence) {
      if (mark && mark[1][0] === fence[0] && mark[1].length >= fence.length && !mark[2].trim()) fence = null
      else body.push({ text: lines[i], heading: false, code: true })
      continue
    }
    if (mark && !(mark[1][0] === '`' && mark[2].includes('`'))) { fence = mark[1]; continue }
    const h = HEADING.exec(lines[i])
    if (h?.[2]) headings.push({ level: h[1].length, text: h[2], line: i + 1 })
    body.push({ text: h?.[2] || lines[i], heading: !!h?.[2], code: false })
  }
  headings.forEach((h, i) => {
    const next = headings[i + 1]
    h.count = (next ? next.line : lines.length + 1) - h.line
    h.open = !next && truncated
  })
  return { description: readDescription(lines.slice(1, Math.max(1, start - 1))), headings, body }
}

// ---- settings files ----
const HIDDEN = JSON.stringify(REDACTED)
const JSON_TOKEN = /"(?:[^"\\]|\\.)*"?|[{}[\],:]|[^\s{}[\],:"]+/g
const unquote = s => { try { return JSON.parse(s) } catch { return s.replace(/^"|"$/g, '') } }

/**
 * The names directly inside a JSON object, or inside its entry `focus`. Reads tokens, not a whole document, so a file that was cut off,
 * or one with comments, still says what it can. Of a value only its kind and its number of entries come out.
 */
function jsonEntries(lines, focus) {
  const out = [], open = [], level = focus ? 2 : 1 // open: the brackets around the current token, each with the name it belongs to
  let want = 'value', name = null, entry = null
  const inside = () => open.length >= level && open[level - 1].t === '{' && (!focus || open[1].name === focus)
  const add = () => { if (inside() && open.length === level + 1 && entry) entry.count++ }
  for (const [i, line] of lines.entries()) {
    const tokens = line.match(JSON_TOKEN) || []
    for (const [j, t] of tokens.entries()) {
      if (t === '}' || t === ']') { open.pop(); want = 'comma'; if (open.length === level && entry) entry.open = false; continue }
      if (t === ',') { want = open.at(-1)?.t === '{' ? 'name' : 'value'; continue }
      if (t === ':' || !open.length && t !== '{' && t !== '[') continue // comments can stand before the document
      const bracket = t === '{' || t === '['
      if (want === 'name') {
        if (bracket || tokens[j + 1] !== ':' || t === HIDDEN) break // a comment, whose words the gate has hidden
        name = unquote(t); want = 'value'; add()
        if (inside() && open.length === level) out.push(entry = { name, line: i + 1, count: 0, group: false, open: false })
      } else if (want === 'comma') break // a comment after a value
      else {
        if (open.at(-1)?.t === '[') add()
        if (bracket) {
          if (inside() && open.length === level && entry) Object.assign(entry, { group: true, open: true })
          open.push({ t, name }); want = t === '{' ? 'name' : 'value'
        } else want = 'comma'
      }
    }
  }
  return out
}

const TOML_NAME = /"(?:[^"\\]|\\.)*"|'[^']*'|[^.\s]+/g
const tomlName = text => (text.match(TOML_NAME) || []).map(p => p.replace(/^(["'])([\s\S]*)\1$/, '$2'))

/** The same for TOML: [a.b] and [a.c] are the 2 entries of a. A name inside a text or list over several lines is not one. */
function tomlEntries(lines) {
  const found = new Map(), out = []
  let quote = null, depth = 0, table = []
  const at = (name, line) => { if (!found.has(name)) { const e = { name, line, count: 0, group: false, open: false, names: new Set() }; found.set(name, e); out.push(e) } return found.get(name) }
  function put(path, line, list = false) { // one more name below the first one
    const e = at(path[0], line)
    if (path.length === 1 && list) { e.count++; e.list = true } // each [[a]] is one more entry of a
    else if (path.length > 1 && !e.list) { e.group = true; e.count = e.names.add(path[1]).size }
    return e
  }
  for (const [i, line] of lines.entries()) {
    let text = line
    if (quote) { const end = text.indexOf(quote); if (end < 0) continue; text = text.slice(end + 3); quote = null; if (!depth) continue }
    text = text.replace(/("""|''')[\s\S]*?\1/g, '""')
    const long = /"""|'''/.exec(text)
    if (long) { quote = long[0]; text = text.slice(0, long.index) }
    const bare = text.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, s => 'x'.repeat(s.length)).replace(/#.*$/, ''), code = text.slice(0, bare.length)
    if (!depth) {
      const head = /^\s*(\[\[?)(.+?)\]\]?\s*$/.exec(code), eq = bare.indexOf('=')
      if (head && !/=/.test(bare)) { table = tomlName(head[2]); if (table.length) put(table, i + 1, head[1] === '[[').group = true; continue }
      if (eq > 0) { const path = [...table, ...tomlName(code.slice(0, eq))]; if (path.length) put(path, i + 1) }
    }
    depth = Math.max(0, depth + (bare.match(/[[{]/g) || []).length - (bare.match(/[\]}]/g) || []).length)
  }
  return out.map(({ names, list, ...e }) => e)
}

/** What a settings file is made of: { groups, singles }, each [{ name, line, count, open }]. Names and numbers only, never a value. open: cut off inside this one. */
export function parseSections({ lines, truncated = false }, { toml = false, focus = null } = {}) {
  const all = toml ? tomlEntries(lines) : jsonEntries(lines, focus)
  if (toml && truncated && all.length) all.at(-1).open = true
  return { groups: all.filter(e => e.group), singles: all.filter(e => !e.group) }
}

// ---- scripts ----
const FUNCTION = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\b\s*\*?\s*([\w$-]+)|def\s+(\w+)|class\s+(\w+)|(?:const|let|var)\s+([\w$]+)\s*=\s*(?:async\s*)?(?:function\b|\([^()]*\)\s*=>|\w+\s*=>)|([\w-]+)\s*\(\)\s*\{?\s*$)/
const REMARK = /^\s*(?:#(?!!)|\/\/|\/\*+|\*(?!\/))\s?(.*?)(?:\*\/)?\s*$/

/** The parts of a script: { about, functions, code }. about: the remark it opens with. functions: names only, each up to the next one. code: its first lines that do something. */
export function parseScript({ lines, truncated = false }) {
  const start = lines[0]?.startsWith('#!') ? 1 : 0, about = [], functions = [], code = []
  let i = start
  while (i < lines.length && !lines[i].trim()) i++
  for (let m; i < lines.length && (m = REMARK.exec(lines[i])); i++) about.push(m[1].trim())
  for (; i < lines.length; i++) {
    const m = FUNCTION.exec(lines[i])
    if (m) functions.push({ name: m.slice(1).find(Boolean), line: i + 1 })
    if (lines[i].trim() && !REMARK.test(lines[i])) code.push({ text: lines[i], line: i + 1 })
  }
  functions.forEach((f, n) => { f.count = (functions[n + 1]?.line ?? lines.length + 1) - f.line; f.open = truncated && n === functions.length - 1 })
  return { about: about.filter(Boolean).join(' '), functions, code }
}

/**
 * Where the script of a hook is, or null. Looked up in what the gate returned for the settings file, so in a command whose secrets are hidden.
 * null too when two commands for this event name different files that are called the same.
 */
export function findScript({ lines }, event, script) {
  let doc
  try { doc = JSON.parse(lines.join('\n')) } catch { return null }
  const groups = (doc.hooks || doc)[event], found = new Set()
  for (const g of Array.isArray(groups) ? groups : []) for (const h of Array.isArray(g?.hooks) ? g.hooks : []) {
    for (const [, a, b, c] of (typeof h?.command === 'string' ? h.command : '').matchAll(/"([^"]+)"|'([^']+)'|([^\s"']+)/g)) {
      const word = a ?? b ?? c
      if (/^(?:[/~]|\$)/.test(word) && word.endsWith('/' + script) && !word.includes(REDACTED)) found.add(word)
    }
  }
  return found.size === 1 ? [...found][0] : null
}

/** One shape for what any file is made of: { kind, about, items: [{ text, line, count, open, level }], singles, code, body }. Without a known structure, null. */
export function outline(file, preview, focus = null) {
  const none = { about: '', items: [], singles: [], code: [], body: [] }, item = e => ({ text: e.name, line: e.line, count: e.count, open: e.open, level: 1 })
  if (isMarkdown(file)) { const { description, headings, body } = parseMarkdown(preview); return { ...none, kind: 'headings', about: description, items: headings, body } }
  if (/\.(?:jsonc?|toml)$/i.test(file)) { const { groups, singles } = parseSections(preview, { toml: /toml$/i.test(file), focus }); return { ...none, kind: 'sections', items: groups.map(item), singles: singles.map(e => e.name) } }
  if (/\.(?:sh|bash|zsh|[cm]?[jt]s|py)$/i.test(file)) { const { about, functions, code } = parseScript(preview); return { ...none, kind: 'script', about, items: functions.map(item), code } }
  return null
}

/** Where one size stands among others: { rank, of, share }. Equal sizes share a rank. share is 0 to 1. */
export function rankOf(bytes, all) {
  const total = all.reduce((sum, b) => sum + b, 0)
  return { rank: 1 + all.filter(b => b > bytes).length, of: all.length, share: total ? bytes / total : 0 }
}
