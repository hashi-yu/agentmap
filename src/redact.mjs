// The one gate between files on disk and the TUI screen. Raw files go through safeReadPreview(), every other string
// through redactInline(). Fail-closed: when a value might be a secret, or a file cannot be parsed, it is hidden.
// Four layers: 1. credential files are never opened  2. structure (JSON, TOML)  3. secret-looking names and flags
// 4. token shapes. An opaque value in plain prose, with no telling name next to it, cannot be recognised.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { piAgentDir } from './config-roots.mjs'

export const REDACTED = '<REDACTED>'
const MAX_READ_BYTES = 256 * 1024
const MAX_FOCUS_BYTES = 8 * 1024 * 1024 // one part of a JSON file can only be cut out of the whole file

// ---- layer 1: files that are never opened ----
const BLOCKED_FILE = /(?:^|\/)(?:\.?credentials(?:\.[^/]+)?|auth\.(?:json|lock|toml|ya?ml)(?:\.[^/]+)?|\.netrc|\.npmrc|\.pypirc|\.pgpass|\.git-credentials|\.envrc|\.env(?:\.[^/]+)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?|[^/]*\.(?:pem|key|p8|p12|pfx|enc|jks|keystore|gpg|asc)|secrets?\.[^/]+)$|\/\.(?:ssh|gnupg)\//i
const MCP_CREDENTIALS = /(?:^|\/)(?:mcp-auth|mcp_oauth_tokens)\.json$/i
const normalizeForMatch = input => {
  let text = String(input).replaceAll('\\', '/')
  if (text === '~') text = os.homedir()
  else if (text.startsWith('~/')) text = path.join(os.homedir(), text.slice(2))
  const normalized = path.posix.normalize(text)
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized
}
const blockedName = name => BLOCKED_FILE.test(name) || MCP_CREDENTIALS.test(name) ||
  (/\/models\.json$/i.test(name) && /(?:^|\/)\.pi\//i.test(name))
const modelsUnderRoot = (candidate, root) => {
  const file = candidate.toLowerCase(), base = root.toLowerCase()
  if (!file.endsWith('/models.json')) return false
  const prefix = base === '/' ? '/' : base + '/'
  return file.startsWith(prefix) && file.slice(prefix.length).split('/').pop() === 'models.json'
}
const realPathOrNull = p => { try { return fs.realpathSync(p) } catch { return null } }
const MAX_SYMLINK_HOPS = 40
export function isBlockedCredentialFile(file) {
  const raw = String(file)
  const name = normalizeForMatch(raw)
  // Credential stores under $PI_CODING_AGENT_DIR, even when that folder has no .pi segment.
  const roots = [normalizeForMatch(piAgentDir())]
  const rootReal = realPathOrNull(piAgentDir())
  if (rootReal) roots.push(normalizeForMatch(rootReal))
  const blockedPath = candidate => {
    const normalized = normalizeForMatch(candidate)
    return blockedName(normalized) || roots.some(root => modelsUnderRoot(normalized, root))
  }
  if (blockedPath(name)) return true

  const expanded = raw === '~' ? os.homedir() : raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : raw
  let abs = null
  try { abs = path.resolve(expanded) } catch {}
  if (!abs) return false
  if (blockedPath(abs)) return true

  // Follow every symlink hop, including directory links, and check each intermediate path.
  let current = abs, hops = 0
  const visited = new Set()
  while (current) {
    if (blockedPath(current)) return true
    if (visited.has(current)) return false
    visited.add(current)
    const parsed = path.parse(current)
    if (!parsed.root) break
    const parts = current.slice(parsed.root.length).split(path.sep).filter(Boolean)
    let prefix = parsed.root, next = null
    for (let i = 0; i < parts.length; i++) {
      prefix = path.join(prefix, parts[i])
      if (blockedPath(prefix)) return true
      let stat = null
      try { stat = fs.lstatSync(prefix) } catch { continue }
      if (!stat.isSymbolicLink()) continue
      if (hops++ >= MAX_SYMLINK_HOPS) return false
      let target = null
      try { target = fs.readlinkSync(prefix) } catch { continue }
      const targetAbs = path.resolve(path.dirname(prefix), target)
      const rest = parts.slice(i + 1)
      next = rest.length ? path.join(targetAbs, ...rest) : targetAbs
      if (blockedPath(targetAbs) || blockedPath(next)) return true
      break
    }
    if (next === null) break
    current = next
  }
  const real = realPathOrNull(abs)
  return !!real && blockedPath(real)
}

// Escape sequences and control characters (all but tab and newline) could corrupt or drive the terminal;
// bidi overrides could make a line read as something else.
export function stripAnsiControls(text) {
  return String(text)
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[\]PX^_][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '')
}

// ---- layer 3: names ----
const PASS_NAME = /(?:^|[-_.])pass$/i
// Keep the uppercase environment heuristic for DBPASS and SMTP_PASS_1, skipping only whole public terms.
const PUBLIC_PASS_TERM = /(?:^|_)(?:COMPASS|BYPASS|PASSPORT|PASSAGE|PASSED|PASS_?THROUGH)(?=_|$)/g
function isPassName(name) {
  return PASS_NAME.test(name) || (/^[A-Z0-9_]+$/.test(name) && name.replace(PUBLIC_PASS_TERM, '_').includes('PASS'))
}
const SECRET_PART = /pass(?:wd|word|phrase|code)|secret|token|credential|cookie|(?:api|access|private|signing|encryption)[-_]?key/i
const SECRET_WORDS = new Set(['key', 'auth', 'authorization', 'pwd', 'bearer', 'jwt'])
function isSecretName(name) {
  if (isPassName(name) || SECRET_PART.test(name)) return true
  if (/^[A-Z0-9_]+$/.test(name) && /KEY|AUTH|PWD/.test(name)) return true
  return name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[^A-Za-z]+/).some(w => SECRET_WORDS.has(w.toLowerCase()))
}
// Tables whose every value is hidden, whatever the entries are called.
const CONTAINER = '(?:env|environment|headers|auth|oauth|oauthAccount|credentials|tokens|secrets|apiKeys)'
const CONTAINER_NAME = new RegExp(`^(?:[A-Za-z0-9_-]*[_-])?${CONTAINER}$|[a-z](?:Env|Headers)$`, 'i')

const QUOTED = `"(?:[^"\\\\]|\\\\.)*(?:"|$)|'(?:[^'\\\\]|\\\\.)*(?:'|$)|\`[^\`]*(?:\`|$)`
const VALUE = `(?:${QUOTED}|[^\\s"'\`]+)+` // a shell word may glue quoted and bare parts together
// name = value, name: value, "name": value, x["name"] = value, name: Type = value. Names are bounded to stay linear.
const ASSIGNMENT = new RegExp(`(?<![\\w.-])(["']?)([A-Za-z_][\\w.-]{0,120})\\1(\\]?\\s*(?::\\s*[A-Za-z_][\\w<>\\[\\]|. ]{0,60}?=(?![=>])|:=|={1,3}|:)\\s*)(${VALUE})`, 'g')
const FLAG = /(?<![\w-])(["']?)--?([A-Za-z][\w-]{0,80})\1(=|\s+)/g
const FLAG_VALUE = new RegExp(VALUE, 'y')
const FLAG_LITERAL = new RegExp(QUOTED, 'g')
const FLAG_ITEM = /(["'])--?([A-Za-z][\w-]{0,80})\1(\s*,\s*)(["'])(?:\\.|(?!\4)[^\\])*(?:\4|$)/g // ["--token", "value"]
const LONE_FLAG = /(["'])--?([A-Za-z][\w-]{0,80})\1\s*,?\s*$/ // its value is the next item, on the next line
const INLINE_TABLE = new RegExp(`(?<![\\w-])(["']?(?:[A-Za-z0-9_-]{0,60}[_-])?${CONTAINER}["']?\\s*[:=]\\s*\\{)[^}]*`, 'gi')
const FALLBACK = new RegExp(`(\\?\\?|\\|\\|)(\\s*)(?:${QUOTED})`, 'g') // process.env.API_KEY ?? "value"
const REFERENCE = /^["']?(?:\$\{?[A-Za-z_]\w*\}?|process\.env\.\w+|os\.environ|true|false|null|undefined|[01])["']?[;,)}\]]*$/

// ---- layer 4: token shapes ----
const SHAPES = [
  /-----BEGIN [^-]*PRIVATE KEY[^-]*-----[\s\S]*?(?:-----END [^-]*-----|$)/g,
  /\b(?:sk|pk|rk)[-_](?:ant|proj|live|test)[-_][A-Za-z0-9_-]{8,}/g,
  /\bsk-[A-Za-z0-9_-]{12,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}/g, /\bgithub_pat_[A-Za-z0-9_]{20,}/g, /\bglpat-[0-9A-Za-z_-]{10,}/g,
  /\bxox[a-z]-[A-Za-z0-9-]{10,}/g, /\bhooks\.slack\.com\/services\/[A-Za-z0-9/_-]+/g,
  /\bAIza[0-9A-Za-z_-]{20,}/g, /\bya29\.[0-9A-Za-z_-]{16,}/g, /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bnpm_[A-Za-z0-9]{20,}/g, /\bpypi-[A-Za-z0-9_-]{20,}/g, /\bhf_[A-Za-z0-9]{20,}/g, /\bgsk_[A-Za-z0-9]{20,}/g, /\bxai-[A-Za-z0-9]{20,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]*)?/g,
]

// Inspect decoded segments, but keep the original spelling of public routes.
// Mask the entire segment so an opaque JWT header cannot leave its payload visible.
function redactUrl(origin, rest, hide) {
  const opaque = /(?:^|[^\w-])(?=[\w-]*[a-z])(?=[\w-]*[A-Z])(?=[\w-]*\d)[\w-]{24,}/
  if (/(?:\/\/|@)hooks\.slack\.com(?::\d+)?$/i.test(origin)) {
    try { if (/^\/services\//i.test(decodeURIComponent(rest))) return origin + '/' + hide(REDACTED) }
    catch { return origin + '/' + hide(REDACTED) }
  }
  return origin + rest.replace(/([/?&#=])([^/?&#=]+)/g, (m, separator, raw) => {
    let value
    try { value = decodeURIComponent(raw) } catch { return separator + hide(REDACTED) }
    return opaque.test(value) || SHAPES.some(shape => value.search(shape) >= 0) ? separator + hide(REDACTED) : m
  })
}

function redactFlags(out, hide) {
  // Consume a value only for a secret flag. A switch like --verbose may precede --token.
  let start = 0, flags = ''
  const literals = out.matchAll(FLAG_LITERAL)
  let literal = literals.next().value
  for (const match of out.matchAll(FLAG)) {
    const from = match.index + match[0].length
    if (from <= start || !isSecretName(match[2])) continue
    // A quoted array item can have whitespace before its separator.
    if (match[1] && match[3] !== '=' && /^[,\]](?:\s|$|["'])/.test(out.slice(from, from + 2))) continue
    FLAG_VALUE.lastIndex = from
    if (!FLAG_VALUE.test(out)) continue
    let end = FLAG_VALUE.lastIndex
    // Keep the enclosing command or argument quote, unless the shell word continues.
    while (literal && literal.index + literal[0].length <= match.index) literal = literals.next().value
    if (literal && literal.index < match.index) {
      const close = literal.index + literal[0].length - 1
      if (close >= from && out[close] === out[literal.index] && /[\s,\]]/.test(out[close + 1] ?? ' ')) end = Math.min(end, close)
    }
    const value = out.slice(from, end)
    if (value === REDACTED) continue
    flags += out.slice(start, from) + hide(REDACTED)
    start = end
  }
  return flags + out.slice(start)
}

function scrub(text, { names = true } = {}) {
  let hits = 0
  const hide = (...keep) => { hits++; return keep.join('') }
  const done = value => value.includes(REDACTED)
  let out = stripAnsiControls(text)
    .replace(/(\bAuthorization["']?\s*[:=]\s*["']?)([^\r\n"']+)/gi, (m, head, value) => done(value) ? m : hide(head, REDACTED))
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, (m, scheme) => hide(scheme, ' ', REDACTED))
    .replace(/((?:^|\s)(?:-H|--header)(?:\s+|=)["'][^:"']+:\s*)([^"']*)/g, (m, head, value) => done(value) ? m : hide(head, REDACTED))
    .replace(/((?:^|\s)(?:-u|--user)(?:\s+|=)["']?)([^\s"':]+:[^\s"']+)/g, (m, head) => hide(head, REDACTED))
  if (names) {
    let named = false
    out = out
      .replace(INLINE_TABLE, (m, head) => m.slice(head.length).trim() && !done(m) ? hide(head, ' ', REDACTED, ' ') : m)
      .replace(FLAG_ITEM, (m, q, name, sep) => isSecretName(name) && !done(m) ? hide(m.slice(0, m.indexOf(sep, name.length)), sep, `"${REDACTED}"`) : m)
    out = redactFlags(out, hide)
      .replace(ASSIGNMENT, (m, q, name, sep, value) => {
        const last = /([\w.-]+)\s*=\s*$/.exec(sep)?.[1] || '' // "description: run with API_KEY=value" looks like a typed name
        if (!isSecretName(name) && !isSecretName(last)) return m
        named = true
        if (done(value) || (REFERENCE.test(value) && !isPassName(name) && !isPassName(last))) return m
        const quote = /^["']/.exec(value)?.[0] || ''
        return hide(q, name, q, sep, quote, REDACTED, quote)
      })
    if (named) out = out.replace(FALLBACK, (m, op, gap) => done(m) ? m : hide(op, gap, `"${REDACTED}"`))
  }
  // Mask whole values before URL segments so a partial marker cannot hide a secret suffix.
  out = out
    .replace(/(?<![a-z0-9+.-])([a-z][a-z0-9+.-]{0,30}:\/\/)([^/\s@"'<>]+)@/gi, (m, scheme) => hide(scheme, REDACTED, '@'))
    // An apostrophe inside a query value is data. Keep closing quotes at word boundaries.
    .replace(/[?&#;][\w.-]{1,60}=(?:[^&#\s"'<>]|'(?![,;)|}\]]*(?:[&#\s"<>]|$)))+/g, param => {
      // A semicolon may introduce a secret, but never ends a secret value.
      for (const m of param.matchAll(/(?:^[?&#;]|;)([\w.-]{1,60})=/g)) {
        if (isSecretName(m[1]) || /^(?:sig|signature|code|password)$/i.test(m[1])) return hide(param.slice(0, m.index + m[0].length), REDACTED)
      }
      return param
    })
    .replace(/\b((?:https?|wss?):\/\/(?:<REDACTED>@)?[^/?#\s"'<>]*)((?:[^\s"'<>]|<REDACTED>|'(?=\S))*)/gi, (m, origin, rest) => redactUrl(origin, rest, hide))
  for (const shape of SHAPES) out = out.replace(shape, () => hide(REDACTED))
  return { text: out, hits }
}

/** Any single string shown outside a file preview: hook commands, MCP targets, descriptions, names. */
export const redactInline = text => text == null ? '' : scrub(String(text)).text

// ---- layer 2: structure ----
function redactJson(value, secret) {
  if (Array.isArray(value)) {
    let hits = 0
    const out = value.map((item, i) => {
      const flag = typeof value[i - 1] === 'string' && /^--?([A-Za-z][\w-]*)$/.exec(value[i - 1]) // ["--token", "value"]
      const r = redactJson(item, secret || !!(flag && isSecretName(flag[1])))
      hits += r.hits
      return r.value
    })
    return { value: out, hits }
  }
  if (value && typeof value === 'object') {
    let hits = 0
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      const r = redactJson(v, secret || CONTAINER_NAME.test(k) || isSecretName(k))
      out[k] = r.value
      hits += r.hits
    }
    return { value: out, hits }
  }
  if (secret) return { value: REDACTED, hits: 1 }
  if (typeof value !== 'string') return { value, hits: 0 }
  const r = scrub(value)
  return { value: r.text, hits: r.hits }
}

// JSON that does not parse has no trustworthy structure: keep key names and punctuation, hide every value.
function redactBrokenJson(lines) {
  let hits = 0
  const out = lines.map(line => line.replace(/"(?:[^"\\]|\\.)*(?:"(\s*:)?|$)|[^\s{}[\],:"]+/g, (m, colon) => {
    if (colon || /^(?:true|false|null)$/.test(m)) return m
    hits++
    return `"${REDACTED}"`
  }))
  return { lines: out, hits }
}

const tomlPath = text => (text.match(/"[^"]*"|'[^']*'|[^.\s]+/g) || []).map(p => p.replace(/^["']|["']$/g, ''))
const secretPath = parts => parts.some(p => CONTAINER_NAME.test(p) || isSecretName(p)) || /^shell_environment_policy\.set$/.test(parts.join('.'))
const depth = text => { const bare = text.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '').replace(/#.*$/, ''); return (bare.match(/[[{]/g) || []).length - (bare.match(/[\]}]/g) || []).length }

// Read array arguments before the line scrubber can split a multiline string.
const TOML_STRING = /#[^\n]*|"""(?:[^"\\]|\\[\s\S]|"(?!""))*"{3,5}|'''[\s\S]*?'{3,5}|"(?:[^"\\\n]|\\.)*"|'[^'\n]*'/g

function redactTomlStrings(text) {
  let flagEnd = null, hits = 0
  const clean = text.replace(TOML_STRING, (literal, offset) => {
    if (literal.startsWith('#')) return literal
    const quote = literal.startsWith(literal[0].repeat(3)) ? literal.slice(0, 3) : literal[0]
    const value = literal.slice(quote.length, -quote.length)
    const previous = flagEnd
    // TOML drops one newline immediately after a multiline opening delimiter.
    const argument = quote.length === 3 ? value.replace(/^\r?\n/, '') : value
    const flag = /^--?([\w-]+)$/.exec(argument)
    flagEnd = flag && isSecretName(flag[1]) ? offset + literal.length : null
    if (previous !== null && /^\s*,\s*$/.test(text.slice(previous, offset).replace(/#[^\n]*/g, ''))) {
      hits++
      return JSON.stringify(REDACTED)
    }
    const r = scrub(value)
    hits += r.hits
    return quote + r.text + quote
  })
  return { lines: clean.split('\n'), hits }
}

function redactToml(lines) {
  const strings = redactTomlStrings(lines.join('\n'))
  let hits = strings.hits, secretTable = false, until = null, open = 0 // until/open: still inside a hidden multi-line value
  const out = []
  let plain = []
  const flush = () => { const r = redactText(plain, { structuredArgs: true }); hits += r.hits; out.push(...r.lines); plain = [] }
  const hide = text => { flush(); hits++; out.push(text) }
  for (const line of strings.lines) {
    if (until) { if (line.includes(until)) until = null; hide(`  # ${REDACTED}`); continue }
    if (open > 0) { open += depth(line); hide(`  # ${REDACTED}`); continue }
    const table = /^\s*\[{1,2}([^[\]=]+|.*"[^"]*".*)\]{1,2}\s*(?:#.*)?$/.exec(line)
    if (table) { secretTable = secretPath(tomlPath(table[1])); plain.push(line); continue }
    const kv = /^(\s*((?:"[^"]*"|'[^']*'|[\w-]+)(?:\s*\.\s*(?:"[^"]*"|'[^']*'|[\w-]+))*)\s*=\s*)(.*)$/.exec(line)
    if (kv && (secretTable || secretPath(tomlPath(kv[2])))) {
      const triple = /^("""|''')/.exec(kv[3])?.[1]
      if (triple) { if (!kv[3].slice(3).includes(triple)) until = triple } else open = Math.max(0, depth(kv[3]))
      hide(`${kv[1]}"${REDACTED}"`)
    } else if (secretTable && line.trim()) hide(`# ${REDACTED}`)
    else plain.push(line)
  }
  flush()
  return { lines: out, hits }
}

function redactText(lines, { structuredArgs = false } = {}) {
  let hits = 0, afterFlag = false, inTable = false
  const literal = new RegExp(QUOTED, 'g')
  const out = lines.map(line => {
    let text = line
    if (afterFlag) text = text.replace(literal, () => { hits++; return `"${REDACTED}"` })
    else if (inTable) text = text.replace(/([:=]\s*)(.*\S)/, (m, sep) => { hits++; return `${sep}"${REDACTED}"` })
    if (inTable && line.includes('}')) inTable = false
    const flag = !structuredArgs && LONE_FLAG.exec(line)
    afterFlag = !!flag && isSecretName(flag[2])
    if (/[:=]\s*\{\s*$/.test(line)) { const name = /([\w-]+)["']?\s*[:=]\s*\{\s*$/.exec(line); if (name && CONTAINER_NAME.test(name[1])) inTable = true }
    const r = scrub(text)
    hits += r.hits
    return r.text
  })
  return { lines: out, hits }
}

function hideKeyBlocks(lines) {
  let inside = false, hits = 0
  const out = []
  for (const line of lines) {
    if (!inside && /-----BEGIN [^-]*PRIVATE KEY/.test(line)) { inside = true; hits++; out.push(REDACTED) }
    else if (!inside) out.push(line)
    if (inside && /-----END /.test(line)) inside = false
  }
  return { lines: out, hits }
}

// ---- the gate ----
function resolvePath(input) {
  if (input === '~') return os.homedir()
  return input.startsWith('~/') ? path.join(os.homedir(), input.slice(2)) : path.resolve(input)
}

/**
 * Read a file for display. Returns { ok, blocked, lines, totalLines, truncated, redactedCount }.
 * ok: false = cannot be read. blocked: true = its contents are withheld and `lines` says why.
 */
export function safeReadPreview(input, { maxLines = 400, jsonFocusKey = null } = {}) {
  const missing = { ok: false, blocked: false, lines: [], totalLines: 0, truncated: false, redactedCount: 0 }
  const withheld = why => ({ ok: true, blocked: true, lines: [why], totalLines: 1, truncated: false, redactedCount: 0 })
  if (!input || typeof input !== 'string') return missing
  const asked = resolvePath(input)
  if (isBlockedCredentialFile(asked)) return withheld('This file holds private keys or passwords, so it is never opened here.')
  const ext = path.extname(asked).toLowerCase()
  const limit = jsonFocusKey && ext === '.json' ? MAX_FOCUS_BYTES : MAX_READ_BYTES
  let raw, cut
  try {
    const real = fs.realpathSync(asked) // a harmless name may be a link to a credential file
    if (isBlockedCredentialFile(real)) return withheld('This file holds private keys or passwords, so it is never opened here.')
    const st = fs.statSync(real)
    if (!st.isFile()) return missing
    const fd = fs.openSync(real, 'r')
    try {
      const buf = Buffer.alloc(Math.min(st.size, limit))
      const n = fs.readSync(fd, buf, 0, buf.length, 0)
      if (buf.subarray(0, n).includes(0)) return withheld('This is not a text file.')
      raw = buf.toString('utf8', 0, n)
      cut = st.size > limit
    } finally { fs.closeSync(fd) }
  } catch { return missing }

  let source = raw.split(/\r\n|\r|\n/)
  if (cut) source.pop() // half a line could be half a secret, too short to recognise
  if (cut && !source.length) return withheld('This file is too long to show.')
  let result
  if (/^\.json/.test(ext)) {
    let doc = null
    if (!cut) try { doc = JSON.parse(raw) } catch {}
    if (doc && typeof doc === 'object') {
      const r = redactJson(!jsonFocusKey ? doc : Object.hasOwn(doc, jsonFocusKey) ? { [jsonFocusKey]: doc[jsonFocusKey] } : {}, false)
      result = { lines: JSON.stringify(r.value, null, 2).split('\n'), hits: r.hits }
    } else result = redactBrokenJson(source)
    result.lines = result.lines.map(line => { const r = scrub(line, { names: false }); result.hits += r.hits; return r.text }) // keys can hold tokens too
  } else {
    const keys = hideKeyBlocks(source.map(stripAnsiControls))
    result = ext === '.toml' ? redactToml(keys.lines) : redactText(keys.lines)
    result.hits += keys.hits
  }
  const totalLines = result.lines.length
  return { ok: true, blocked: false, lines: result.lines.slice(0, maxLines), totalLines, truncated: cut || totalLines > maxLines, redactedCount: result.hits }
}
