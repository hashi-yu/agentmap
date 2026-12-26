// The one reader of MCP server settings, for every supported tool. Used by the CLI and the TUI.
// File reads only: no subprocess, no network. Rows hold no secret values: addresses go through redactInline(),
// and of environment settings only the names are kept. Arguments are compared in memory, and only the word "arguments" comes out.
import fs from 'node:fs'
import path from 'node:path'
import { isBlockedCredentialFile, redactInline, REDACTED } from './redact.mjs'
import { claudeConfigDir, codexHome, piAgentDir } from './config-roots.mjs'

// ---- minimal TOML readers (no dependencies; key names only where values are sensitive) ----
const TOML_TOKEN = /#[^\n]*|"""[^"\\]*(?:(?:\\[\s\S]?|"(?!""))[^"\\]*)*(?:"{3,5}|$)|'''[\s\S]*?(?:'{3,5}|$)|"(?:[^"\\\n]|\\.)*"?|'[^'\n]*'?|[[\]{}\n]/g
/**
 * One line per setting: a string or list written over several lines is joined, and comments go. Without this, text inside
 * a multi-line string would read as settings of its own. One that never ends takes the rest of the file with it.
 */
function tomlLines(text) {
  let depth = 0
  return text.replace(TOML_TOKEN, token => {
    if (token[0] === '#') return ''
    if (token === '\n') return depth ? ' ' : token
    if (token === '[' || token === '{') depth++
    else if (token === ']' || token === '}') depth = Math.max(0, depth - 1)
    const quote = /^(?:"""|''')/.exec(token)?.[0]
    if (!quote) return token
    const inner = token.slice(3).replace(/^\r?\n/, ''), body = inner.endsWith(quote) ? inner.slice(0, -3) : inner
    if (quote === "'''") return JSON.stringify(body)
    return `"${body.replace(/\\[ \t]*\r?\n\s*|\\[\s\S]?|"|\r?\n/g, m => /^\\[ \t]*\r?\n/.test(m) ? '' : m === '"' ? '\\"' : m[0] === '\\' ? m : '\\n')}"`
  }).split(/\r?\n/)
}

export function parseTomlSections(text) {
  const sections = []
  let current = null
  for (const line of tomlLines(String(text || ''))) {
    const head = /^\s*\[([^\[\]]+)\]\s*(?:#.*)?$/.exec(line) || /^\s*\[\[([^\[\]]+)\]\]\s*(?:#.*)?$/.exec(line) // [[name]] is one more entry of a list
    if (head) {
      current = { name: head[1].trim(), lines: [] }
      sections.push(current)
    } else if (current) {
      current.lines.push(line)
    }
  }
  return sections
}

/** The value that starts at `at`, and where it ends: a string, a list, or a table with its key names only. Anything else is given as text. */
function tomlValue(raw, at = 0) {
  const skip = chars => { while (at < raw.length && chars.includes(raw[at])) at++ }
  skip(' \t')
  const open = raw[at]
  if (open === '"') {
    let out = ''
    for (at++; at < raw.length && raw[at] !== '"'; at++) {
      if (raw[at] === '\\' && at + 1 < raw.length) { at++; out += raw[at] === 'n' ? '\n' : raw[at] === 't' ? '\t' : raw[at] } else out += raw[at]
    }
    return [out, at + 1]
  }
  if (open === "'") {
    const end = raw.indexOf("'", at + 1), to = end < 0 ? raw.length : end
    return [raw.slice(at + 1, to), to + 1]
  }
  if (open === '[' || open === '{') {
    const list = [], table = {}, close = open === '[' ? ']' : '}'
    for (at++; ;) {
      skip(' \t,')
      if (at >= raw.length || raw[at] === close) break
      if (open === '{') {
        const key = /^(?:"([^"]*)"|'([^']*)'|([^\s=,}]+))\s*=/.exec(raw.slice(at))
        if (!key) break
        table[key[1] ?? key[2] ?? key[3]] = null
        at += key[0].length
      }
      const [value, end] = tomlValue(raw, at)
      if (open === '[') list.push(value)
      at = Math.max(end, at + 1)
    }
    return [open === '[' ? list : table, at + 1]
  }
  const bare = /^[^\s#,\]}]*/.exec(raw.slice(at))[0]
  return [bare, at + bare.length]
}

export function tomlGet(lines, key) {
  for (const line of lines) {
    const m = new RegExp(`^\\s*${key}\\s*=\\s*(.*)$`).exec(line)
    if (m) return tomlValue(m[1])[0]
  }
  return null
}

export function tomlBool(lines, key) {
  for (const line of lines) {
    const m = new RegExp(`^\\s*${key}\\s*=\\s*(true|false)\\b`).exec(line)
    if (m) return m[1] === 'true'
  }
  return null
}

// Returns ONLY the key names on `key = value` lines. Values are never captured or returned.
export function tomlKeyNames(lines) {
  const keys = []
  for (const line of lines) {
    const head = /^\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))\s*=/.exec(line)
    if (head) keys.push(head[1] || head[2] || head[3])
  }
  return keys
}

export function mcpSection(header) {
  const m = /^mcp_servers\.(.+)$/.exec(header)
  if (!m) return null
  const rest = m[1].trim()
  let name = null
  let sub = null
  if (rest.startsWith('"') || rest.startsWith("'")) {
    const quote = rest[0]
    const end = rest.indexOf(quote, 1)
    if (end > 0) {
      name = rest.slice(1, end)
      const tail = rest.slice(end + 1)
      if (tail.startsWith('.')) sub = tail.slice(1)
    }
  } else {
    const dot = rest.indexOf('.')
    if (dot >= 0) { name = rest.slice(0, dot); sub = rest.slice(dot + 1) } else name = rest
  }
  return name ? { name, sub } : null
}

// ---- files ----
/** JSON with comments and trailing commas made plain. Strings are matched first, so "https://x" stays whole. */
export function stripJsonc(text) {
  const string = '"[^"\\\\]*(?:\\\\[\\s\\S][^"\\\\]*)*"'
  return text
    .replace(new RegExp(`${string}|//[^\\r\\n]*|/\\*[\\s\\S]*?\\*/`, 'g'), m => m[0] === '"' ? m : ' ')
    .replace(new RegExp(`${string}|,(?=\\s*[}\\]])`, 'g'), m => m[0] === '"' ? m : '')
}

const isObject = v => !!v && typeof v === 'object' && !Array.isArray(v)
const realOf = p => { try { return fs.realpathSync(p) } catch { return p } }
// Sign-in stores that sit next to these settings. A settings file could be a link to one.
const isPrivateStore = file => isBlockedCredentialFile(file) || /(?:^|\/)(?:mcp-auth|mcp_oauth_tokens)\.json$/i.test(file)

/** Reads each file once: { text, real }, or null when there is none to read. */
export function fileReader() {
  const seen = new Map()
  return file => {
    if (!seen.has(file)) {
      let found = null
      try {
        const real = fs.realpathSync(file)
        if (!isPrivateStore(real) && fs.statSync(real).isFile()) found = { text: fs.readFileSync(real, 'utf8'), real }
      } catch {}
      seen.set(file, found)
    }
    return seen.get(file)
  }
}
/** The same for JSON: adds doc (undefined = malformed) and plain (false = it only parses without its comments). */
export function jsonReader(read = fileReader()) {
  const seen = new Map()
  return (file, { comments = false } = {}) => {
    const key = `${comments}:${file}`
    if (!seen.has(key)) {
      const found = read(file), out = found && { ...found, plain: true }
      if (out) try { out.doc = JSON.parse(out.text) } catch {
        out.plain = false
        if (comments) try { out.doc = JSON.parse(stripJsonc(out.text)) } catch {}
      }
      seen.set(key, out)
    }
    return seen.get(key)
  }
}

// ---- one server ----
const ADDRESS = ['url', 'httpUrl', 'serverUrl']
const addressOf = def => ADDRESS.map(k => def[k]).find(v => typeof v === 'string' && v) || null
const commandOf = def => (Array.isArray(def.command) ? def.command : [def.command]).filter(v => typeof v === 'string' && v)
// An entry without these only changes a server that another file describes, such as { "enabled": false }.
const describesServer = def => !!addressOf(def) || commandOf(def).length > 0 || (typeof def.type === 'string' && !!def.type)
const hasSwitch = def => typeof def.enabled === 'boolean' || typeof def.disabled === 'boolean'
const isOn = def => def.enabled !== false && def.disabled !== true
function transportOf(def) {
  if (typeof def.type === 'string' && def.type) {
    const type = def.type.toLowerCase()
    return type === 'local' ? 'stdio' : type === 'remote' ? 'http' : type
  }
  return addressOf(def) ? 'http' : commandOf(def).length ? 'stdio' : 'unknown'
}
const SECRET_ARG = /(?:^|[-_])(key|token|secret|password|passwd|auth|bearer|credential)(?:$|[-_])/i
function redactTarget(raw) {
  if (typeof raw !== 'string' || !raw) return null
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    try {
      const u = new URL(raw)
      const base = redactInline(`${u.protocol}//${u.host}${u.pathname}`)
      return u.search ? `${base}?<redacted>` : base
    } catch {
      return REDACTED
    }
  }
  // A header can have any name, and its value any shape: hide everything from the first one on.
  const parts = raw.replace(/(\s["']?(?:--headers?(?![\w-])|-H))[\s\S]*$/, `$1 ${REDACTED}`).split(/\s+/)
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i], eq = p.indexOf('=')
    if (eq > 0 && SECRET_ARG.test(p.slice(0, eq))) parts[i] = p.slice(0, eq + 1) + '<redacted>'
    else if (p.startsWith('-') && SECRET_ARG.test(p.replace(/^-+/, '')) && i + 1 < parts.length && !parts[i + 1].startsWith('-')) {
      parts[i + 1] = '<redacted>'
      i++
    }
  }
  return redactInline(parts.join(' '))
}
// The program alone. Its arguments can hold anything, so they are cut off, unless the spaces belong to the path itself.
function programOf(def) {
  const [first = ''] = commandOf(def)
  return /\s/.test(first) && !(path.isAbsolute(first) && fs.existsSync(first)) ? first.trim().split(/\s+/)[0] : first
}
// Key names only: values are never copied out.
const envKeysOf = def => [...new Set(['env', 'environment'].flatMap(field => isObject(def[field]) ? Object.keys(def[field]) : []))]

// ---- the same server in several places ----
export const PARTS = ['program', 'arguments', 'address', 'environment', 'status']
/**
 * What is compared, one text per part. These hold raw values, so they never leave readMcp().
 * `base`: the parts of the entry that this one only changes. Without it, an entry that describes no server has a status and nothing else.
 */
function partsOf(def, enabled, base) {
  const status = String(enabled), args = def.args == null ? null : [def.args].flat()
  const environment = envKeysOf(def).sort()
  if (base?.program != null) return { ...base, ...(args && { arguments: JSON.stringify(args.map(String)) }), environment: JSON.stringify([...new Set([...JSON.parse(base.environment), ...environment])].sort()), status }
  if (!describesServer(def)) return { status }
  const [first = ''] = commandOf(def), program = programOf(def)
  const inFirst = program === first ? [] : first.trim().split(/\s+/).slice(1), rest = Array.isArray(def.command) ? def.command.slice(def.command.indexOf(first) + 1) : []
  return { program, arguments: JSON.stringify([...inFirst, ...rest, ...(args || [])].map(String)), address: addressOf(def) || '', environment: JSON.stringify(environment), status }
}
/** Adds to each row `others`, the rows with the same name as [{ at: index in rows, differs }], and `differs`, every part that is not the same in all of them. */
function compare(rows, parts, isHere) {
  const byName = new Map()
  rows.forEach((r, at) => {
    Object.assign(r, { differs: [], others: [] })
    if (!r.project || isHere(r.project)) byName.set(r.name, [...(byName.get(r.name) || []), at])
  })
  for (const same of byName.values()) for (const a of same) {
    rows[a].others = same.filter(b => b !== a).map(b => ({ at: b, differs: PARTS.filter(p => p in parts[a] && p in parts[b] && parts[a][p] !== parts[b][p]) }))
    rows[a].differs = PARTS.filter(p => rows[a].others.some(o => o.differs.includes(p)))
  }
}

// ---- where each format keeps its servers: [[key of the file, servers by name]] ----
const mcpServers = doc => isObject(doc.mcpServers) ? [['mcpServers', doc.mcpServers]] : []
const FORMATS = {
  mcpServers,
  // .mcp.json may also list the servers without a table around them.
  bare: doc => isObject(doc.mcpServers) ? mcpServers(doc) : [[null, doc]],
  // mcp.servers.<name>, the older mcp.<name>, or both. "servers" can also be the name of an older entry.
  opencode: doc => {
    const mcp = isObject(doc.mcp) ? doc.mcp : {}, nested = isObject(mcp.servers) && !describesServer(mcp.servers) && !hasSwitch(mcp.servers) ? mcp.servers : {}
    const older = Object.entries(mcp).filter(([name, def]) => isObject(def) && !Object.hasOwn(nested, name) && (describesServer(def) || hasSwitch(def)))
    return [['mcp', { ...nested, ...Object.fromEntries(older) }], ...mcpServers(doc)]
  },
  // Only the parts read here are turned into JSON's shape.
  codex: text => {
    const servers = Object.create(null)
    for (const section of parseTomlSections(text)) {
      const parsed = mcpSection(section.name)
      if (!parsed) continue
      const def = servers[parsed.name] ||= { env: {} }
      if (parsed.sub === 'env') for (const key of tomlKeyNames(section.lines)) def.env[key] = null
      else if (!parsed.sub) {
        for (const key of ['command', 'args', 'type', ...ADDRESS]) def[key] = tomlGet(section.lines, key)
        const env = tomlGet(section.lines, 'env')
        for (const key of [...(isObject(env) ? Object.keys(env) : []), ...tomlKeyNames(section.lines).filter(k => k.startsWith('env.')).map(k => k.slice(4))]) def.env[key] = null
        for (const key of ['enabled', 'disabled']) def[key] = tomlBool(section.lines, key)
      }
    }
    return [[null, servers]]
  },
}

// In the order the lists show them. `comments`: the tool itself accepts comments in this file.
const CLAUDE = { agent: 'claude-code', format: 'mcpServers' }, OPENCODE = { agent: 'opencode', format: 'opencode', comments: true }
const GLOBAL = [
  { ...CLAUDE, file: '.claude.json' },
  { ...CLAUDE, file: '.claude/settings.json' },
  { agent: 'codex', format: 'codex', file: '.codex/config.toml' },
  { agent: 'cursor', format: 'mcpServers', file: '.cursor/mcp.json' },
  ...['opencode.json', 'opencode.jsonc', 'cli.json'].map(name => ({ ...OPENCODE, file: `.config/opencode/${name}` })),
  { agent: 'antigravity', format: 'mcpServers', file: '.gemini/config/mcp_config.json', blankOk: true },
  { agent: 'antigravity', format: 'mcpServers', file: '.gemini/antigravity/mcp_config.json', blankOk: true, unless: '.gemini/config/mcp_config.json' }, // its older place
  { agent: 'antigravity', format: 'mcpServers', file: '.gemini/settings.json', comments: true },
  { agent: 'pi', format: 'mcpServers', file: '.pi/agent/mcp.json' },
]
const PROJECT = [
  { agent: 'claude-code', format: 'bare', file: '.mcp.json' },
  { ...CLAUDE, file: '.claude/settings.json' },
  { ...CLAUDE, file: '.claude/settings.local.json' },
  { agent: 'codex', format: 'codex', file: '.codex/config.toml' },
  { agent: 'cursor', format: 'mcpServers', file: '.cursor/mcp.json' },
  ...['opencode.json', 'opencode.jsonc', '.opencode/opencode.json', '.opencode/opencode.jsonc'].map(file => ({ ...OPENCODE, file })),
  { agent: 'antigravity', format: 'mcpServers', file: '.agents/mcp_config.json', blankOk: true },
  { agent: 'pi', format: 'mcpServers', file: '.pi/mcp.json' },
]
const LAYERED = new Set(['codex', 'opencode', 'pi']) // here a project entry can change a global server without repeating it
// Global files named in the default home layout, resolved through each tool's config root override.
const homeFile = (home, rel) => {
  if (rel === '.claude' || rel.startsWith('.claude/')) return rel === '.claude' ? claudeConfigDir(home) : path.join(claudeConfigDir(home), rel.slice('.claude/'.length))
  if (rel === '.codex' || rel.startsWith('.codex/')) return rel === '.codex' ? codexHome(home) : path.join(codexHome(home), rel.slice('.codex/'.length))
  if (rel === '.pi/agent' || rel.startsWith('.pi/agent/')) return rel === '.pi/agent' ? piAgentDir(home) : path.join(piAgentDir(home), rel.slice('.pi/agent/'.length))
  return path.join(home, rel)
}

/**
 * Every configured server: { rows, malformed: [file] }. All paths are absolute.
 * A row is { agent, scope: 'global'|'project', project, name, transport, target, connects, enabled, envKeys, file, key }.
 *   project:  the folder an entry of ~/.claude.json belongs to; null for every other row
 *   target:   the address, or the command as the CLI shows it (of a list, only the program); connects: the address, or the program
 *   key:      the part of the file that lists it, or null when that part cannot be shown on its own
 *   differs, others: see compare(). Entries of ~/.claude.json for projects that are not `isHere` are left out of it.
 */
export function readMcp({ home, root, isHere = dir => realOf(dir) === realOf(root), json = jsonReader(), read = fileReader() }) {
  const rows = [], parts = [], malformed = [], globalFiles = new Set()
  const add = (source, scope, file, key, defs, { project = null, off = [] } = {}) => {
    for (const [name, def] of Object.entries(isObject(defs) ? defs : {})) {
      if (name.startsWith('$') || !isObject(def)) continue
      const base = scope === 'project' && LAYERED.has(source.agent) && !describesServer(def) && rows.findLast(r => r.agent === source.agent && r.scope === 'global' && r.name === name)
      const address = addressOf(def), enabled = (base && !hasSwitch(def) ? base.enabled : isOn(def)) && !off.includes(name)
      parts.push(partsOf(def, enabled, base && parts[rows.indexOf(base)]))
      rows.push({
        agent: source.agent, scope, project, name,
        ...(base ? { transport: base.transport, target: base.target, connects: base.connects } : { transport: transportOf(def), target: redactTarget(address || (Array.isArray(def.command) ? programOf(def) : def.command)), connects: redactInline(address || programOf(def)) }),
        enabled, envKeys: envKeysOf(def), file, key,
      })
    }
  }
  const open = (source, scope) => {
    const file = scope === 'global' ? homeFile(home, source.file) : path.join(root, source.file)
    const found = source.format === 'codex' ? read(file) : json(file, source)
    // Started in the home folder, a project file can be the same file as a global one: then it is global.
    if (!found || (scope === 'project' && globalFiles.has(found.real))) return null
    if (scope === 'global') globalFiles.add(found.real)
    const doc = source.format === 'codex' ? found.text : found.doc
    if (doc === undefined && !(source.blankOk && !found.text.trim())) malformed.push(file)
    return { file, doc, plain: found.plain, ok: source.format === 'codex' || isObject(doc) }
  }

  for (const source of GLOBAL) {
    if (source.unless && fs.existsSync(homeFile(home, source.unless))) continue
    const { file, doc, plain, ok } = open(source, 'global') || {}
    if (!ok) continue
    for (const [key, defs] of FORMATS[source.format](doc)) add(source, 'global', file, plain ? key : null, defs)
    if (source.file !== '.claude.json' || !isObject(doc.projects)) continue
    for (const project of Object.keys(doc.projects).sort()) add(source, 'project', file, null, doc.projects[project]?.mcpServers, { project })
  }
  globalFiles.add(realOf(homeFile(home, '.claude/settings.local.json'))) // global too, though no servers are read from it

  const opened = PROJECT.map(source => [source, open(source, 'project')]).filter(([, found]) => found?.ok)
  const off = opened.filter(([source]) => source.file.startsWith('.claude/')).flatMap(([, { doc }]) => Array.isArray(doc.disabledMcpjsonServers) ? doc.disabledMcpjsonServers : [])
  for (const [source, { file, doc, plain }] of opened) {
    for (const [key, defs] of FORMATS[source.format](doc)) add(source, 'project', file, plain ? key : null, defs, { off: source.file === '.mcp.json' ? off : [] })
  }
  compare(rows, parts, isHere)
  return { rows, malformed }
}
