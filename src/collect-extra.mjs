// Extended collect layer: here, worktrees, plugins, mcp, bloat, audit, diff, status.
// Read-only. The only thing ever written is the diff snapshot under os.tmpdir().
// Secret values are never returned: only the names of keys that hold them.
// Plain data out: English keys, no ANSI colour, no display prose, no dependencies.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { tilde, AGENTS, collectSkills, collectHooks, collectApps, collectUnused, repoRoots } from './collect.mjs'
import { isBlockedCredentialFile } from './redact.mjs'

const HOME = os.homedir()
const home = (...parts) => path.join(HOME, ...parts)
const fromTilde = p => (typeof p === 'string' && p.startsWith('~') ? path.join(HOME, p.slice(1)) : p)
const exists = p => { try { return fs.existsSync(p) } catch { return false } }
const statSafe = p => { try { return fs.statSync(p) } catch { return null } }
const lstatSafe = p => { try { return fs.lstatSync(p) } catch { return null } }
const isDir = p => { const st = statSafe(p); return !!st && st.isDirectory() }
const isFile = p => { const st = statSafe(p); return !!st && st.isFile() }
const list = dir => { try { return fs.readdirSync(dir).filter(n => n !== '.DS_Store').sort() } catch { return [] } }
const readText = file => { try { return fs.readFileSync(file, 'utf8') } catch { return '' } }
const readJson = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null } }
const unique = values => [...new Set(values)]
const preview = (values, max = 8) => values.length <= max ? values.join(', ') : `${values.slice(0, max).join(', ')}, +${values.length - max} more`

// Disk size for directories, exact byte length for files.
function duBytes(p) {
  const r = spawnSync('du', ['-sk', p], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  if (r.error || r.status !== 0) return 0
  const kb = parseInt(String(r.stdout || '').split(/\s+/)[0] || '0', 10)
  return Number.isFinite(kb) ? kb * 1024 : 0
}
function sizeOf(p) {
  const st = statSafe(p)
  if (!st) return 0
  return st.isDirectory() ? duBytes(p) : st.size
}

const GIT_ENV = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' }
function git(args, { timeout = 3000 } = {}) {
  const r = spawnSync('git', ['-c', 'core.fsmonitor=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout, maxBuffer: 4 * 1024 * 1024, env: GIT_ENV })
  if (r.error || r.status !== 0) return { ok: false, stdout: '' }
  return { ok: true, stdout: r.stdout || '' }
}
function projectRoot(cwd) {
  const abs = path.resolve(cwd)
  const r = git(['-C', abs, 'rev-parse', '--show-toplevel'], { timeout: 2000 })
  return { abs, repoRoot: r.ok && r.stdout.trim() ? r.stdout.trim() : null }
}

// Shared conventions from collect.mjs (SKILL_DIRS is not exported there).
const SKILL_DIRS = ['.agents/skills', '.claude/skills', '.codex/skills', '.pi/agent/skills', '.config/opencode/skills', '.gemini/skills', '.gemini/config/skills']

// ---- frontmatter ----
function parseFrontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)
  if (!m) return { fields: {}, block: '' }
  const fields = {}
  const lines = m[1].split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(lines[i])
    if (!kv) continue
    let value = kv[2].trim()
    if (/^[|>][+-]?$/.test(value)) {
      const folded = value.startsWith('>')
      const parts = []
      while (i + 1 < lines.length && !/^[A-Za-z0-9_-]+:/.test(lines[i + 1]) && (/^\s/.test(lines[i + 1]) || lines[i + 1] === '')) {
        parts.push(lines[++i].replace(/^\s+/, ''))
      }
      value = parts.join(folded ? ' ' : '\n').trim()
    } else if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    fields[kv[1]] = value
  }
  return { fields, block: m[0] }
}

// Measured size of a skill's per-turn catalog entry: name plus description.
// Falls back to the frontmatter block (or first line) when fields are missing.
function catalogEntryBytes(file) {
  const st = statSafe(file)
  if (!st || !st.isFile()) return 0
  let buf
  try {
    if (isBlockedCredentialFile(fs.realpathSync(file))) return 0 // SKILL.md may be a link to anything
    buf = fs.readFileSync(file)
  } catch { return 0 }
  const text = buf.toString('utf8')
  const { fields, block } = parseFrontmatter(text)
  const name = (fields.name || '').trim()
  const description = (fields.description || '').replace(/\s+/g, ' ').trim()
  if (name && description) return Buffer.byteLength(`${name}: ${description}`, 'utf8')
  if (block) return Buffer.byteLength(block, 'utf8')
  const firstLine = text.split(/\r?\n/).find(line => line.trim()) || text.slice(0, 400)
  return Buffer.byteLength(firstLine, 'utf8')
}

// ---- minimal TOML readers (no dependencies; key names only where values are sensitive) ----
function parseTomlSections(text) {
  const sections = []
  let current = null
  for (const line of String(text || '').split(/\r?\n/)) {
    const head = /^\s*\[([^\[\]]+)\]\s*(?:#.*)?$/.exec(line)
    if (head) {
      current = { name: head[1].trim(), lines: [] }
      sections.push(current)
    } else if (current) {
      current.lines.push(line)
    }
  }
  return sections
}

function tomlString(lines, key) {
  for (const line of lines) {
    const m = new RegExp(`^\\s*${key}\\s*=\\s*(.*)$`).exec(line)
    if (!m) continue
    const raw = m[1].trim()
    if (raw.startsWith('"')) {
      let out = ''
      for (let i = 1; i < raw.length; i++) {
        const ch = raw[i]
        if (ch === '\\' && i + 1 < raw.length) {
          i++
          out += raw[i] === 'n' ? '\n' : raw[i] === 't' ? '\t' : raw[i]
          continue
        }
        if (ch === '"') break
        out += ch
      }
      return out
    }
    if (raw.startsWith("'")) {
      const end = raw.indexOf("'", 1)
      return end > 0 ? raw.slice(1, end) : raw.slice(1)
    }
    const bare = /^[^\s#]+/.exec(raw)
    return bare ? bare[0] : ''
  }
  return null
}

function tomlBool(lines, key) {
  for (const line of lines) {
    const m = new RegExp(`^\\s*${key}\\s*=\\s*(true|false)\\b`).exec(line)
    if (m) return m[1] === 'true'
  }
  return null
}

// Returns ONLY the key names on `key = value` lines. Values are never captured or returned.
function tomlKeyNames(lines) {
  const keys = []
  let inMulti = null
  for (const line of lines) {
    if (inMulti) {
      if (line.includes(inMulti)) inMulti = null
      continue
    }
    const head = /^\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))\s*=\s*/.exec(line)
    if (!head) continue
    keys.push(head[1] || head[2] || head[3])
    const rest = line.slice(head[0].length)
    const triple = /^("""|''')/.exec(rest)
    if (triple && !rest.slice(3).includes(triple[1])) inMulti = triple[1]
  }
  return keys
}

function mcpSection(header) {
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

const splitPluginName = full => {
  const text = String(full)
  const at = text.lastIndexOf('@')
  if (at <= 0) return { name: text, marketplace: null }
  return { name: text.slice(0, at), marketplace: text.slice(at + 1) }
}

// ---- here ----
const PROJECT_INSTRUCTIONS = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', '.cursorrules', '.claude/CLAUDE.md', '.codex/AGENTS.md']
const GLOBAL_INSTRUCTIONS = ['~/.claude/CLAUDE.md', '~/.codex/AGENTS.md', '~/.gemini/GEMINI.md', '~/.pi/agent/AGENTS.md', '~/.config/opencode/AGENTS.md']
const PROJECT_CONFIGS = [
  ['.claude', 'claude-code'],
  ['.agents', 'shared'],
  ['.codex', 'codex'],
  ['.cursor', 'cursor'],
  ['.pi', 'pi'],
  ['.omp', 'omp'],
  ['.opencode', 'opencode'],
  ['.mcp.json', 'mcp'],
]
const LOCAL_SKILL_DIRS = ['.claude/skills', '.agents/skills']

function countFiles(dir, { max = 20000, budgetMs = 250 } = {}) {
  const started = Date.now()
  let count = 0
  const stack = [dir]
  while (stack.length) {
    if (count >= max || Date.now() - started > budgetMs) break
    const current = stack.pop()
    let entries
    try { entries = fs.readdirSync(current, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (entry.name === '.git') continue
      if (entry.isDirectory()) { if (entry.name !== 'node_modules') stack.push(path.join(current, entry.name)) }
      else count++
    }
  }
  return count
}

export function collectHere({ cwd = process.cwd() } = {}) {
  const { abs, repoRoot } = projectRoot(cwd)
  const root = repoRoot || abs

  const candidates = [
    ...PROJECT_INSTRUCTIONS.map(name => ({ scope: 'project', name, file: path.join(root, name) })),
    ...GLOBAL_INSTRUCTIONS.map(spec => ({ scope: 'global', name: spec, file: fromTilde(spec) })),
  ]
  const instructions = []
  for (const item of candidates) {
    if (!isFile(item.file)) continue
    const linkStat = lstatSafe(item.file)
    const isLink = !!linkStat && linkStat.isSymbolicLink()
    let realPath = item.file
    try { realPath = fs.realpathSync(item.file) } catch {}
    const buf = fs.readFileSync(item.file)
    const text = buf.toString('utf8')
    const lines = text === '' ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
    instructions.push({
      scope: item.scope,
      name: item.name,
      path: tilde(item.file),
      realPath: tilde(realPath),
      isLink,
      linkTarget: isLink ? tilde(fs.readlinkSync(item.file)) : null,
      bytes: buf.length,
      lines,
      sha1: crypto.createHash('sha1').update(buf).digest('hex'),
      sameAs: [],
    })
  }
  for (const row of instructions) row.sameAs = instructions.filter(other => other !== row && other.sha1 === row.sha1).map(other => other.path)

  const configs = []
  for (const [name, agent] of PROJECT_CONFIGS) {
    const p = path.join(root, name)
    const st = statSafe(p)
    if (!st) continue
    const dirEntry = st.isDirectory()
    configs.push({
      name,
      agent,
      path: tilde(p),
      isDir: dirEntry,
      fileCount: dirEntry ? countFiles(p) : 1,
      bytes: dirEntry ? duBytes(p) : st.size,
      entries: dirEntry ? list(p).slice(0, 10) : [],
    })
  }

  const localSkills = []
  for (const rel of LOCAL_SKILL_DIRS) {
    const base = path.join(root, rel)
    for (const name of list(base)) {
      const p = path.join(base, name)
      const md = path.join(p, 'SKILL.md')
      if (!exists(md)) continue
      const linkStat = lstatSafe(p)
      const fields = parseFrontmatter(readText(md)).fields
      localSkills.push({
        name,
        dir: rel,
        path: tilde(p),
        mode: fields['disable-model-invocation'] === 'true' ? 'user' : 'auto',
        isLink: !!linkStat && linkStat.isSymbolicLink(),
      })
    }
  }

  const rows = [
    ...instructions.map(row => ({
      kind: 'instruction',
      scope: row.scope,
      name: row.name,
      path: row.path,
      bytes: row.bytes,
      detail: `${row.lines} lines${row.isLink ? ' | symlink' : ''}${row.sameAs.length ? ` | same sha1 as ${row.sameAs.length} other` : ''}`,
    })),
    ...configs.map(row => ({
      kind: 'config',
      scope: 'project',
      name: row.name,
      path: row.path,
      bytes: row.bytes,
      detail: `${row.agent} | ${row.isDir ? `${row.fileCount} files` : 'file'}`,
    })),
    ...localSkills.map(row => ({
      kind: 'skill',
      scope: 'project',
      name: row.name,
      path: row.path,
      bytes: sizeOf(fromTilde(row.path)),
      detail: `${row.dir} | ${row.mode}${row.isLink ? ' | symlink' : ''}`,
    })),
  ]

  return {
    cwd: tilde(abs),
    repoRoot: repoRoot ? tilde(repoRoot) : null,
    rows,
    instructions,
    configs,
    localSkills,
  }
}

// ---- worktrees ----
const WORKTREE_SKIP = new Set(['node_modules', '.git', 'Library', '.Trash'])
const MAX_DISCOVERY_DEPTH = 2

function discoverRepos() {
  const found = []
  const visit = (dir, depth) => {
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (!entry.isDirectory() || WORKTREE_SKIP.has(entry.name)) continue
      const p = path.join(dir, entry.name)
      if (exists(path.join(p, '.git'))) found.push(p)
      if (depth < MAX_DISCOVERY_DEPTH) visit(p, depth + 1)
    }
  }
  for (const root of repoRoots()) visit(root, 1)
  return found
}

function codexProjectPaths() {
  const text = readText(home('.codex/config.toml'))
  return [...text.matchAll(/^\[projects\."([^"]+)"\]/gm)].map(m => fromTilde(m[1]))
}

function claudeProjectPaths() {
  const doc = readJson(home('.claude.json'))
  const projects = doc && doc.projects && typeof doc.projects === 'object' && !Array.isArray(doc.projects) ? doc.projects : null
  return projects ? Object.keys(projects).map(fromTilde) : []
}

function parseWorktreePorcelain(text) {
  const entries = []
  let current = null
  const flush = () => {
    if (!current || !current.path) return
    entries.push({
      path: current.path,
      head: current.head || null,
      branch: current.branch ? current.branch.replace(/^refs\/heads\//, '') : null,
      isBare: !!current.isBare,
      detached: !!current.detached,
      locked: !!current.locked,
      prunable: !!current.prunable,
    })
  }
  for (const line of String(text || '').split('\n')) {
    if (line.trim() === '') { flush(); current = null; continue }
    const gap = line.indexOf(' ')
    const key = gap < 0 ? line : line.slice(0, gap)
    const value = gap < 0 ? '' : line.slice(gap + 1)
    if (key === 'worktree') { flush(); current = { path: value }; continue }
    if (!current) continue
    if (key === 'HEAD') current.head = value
    else if (key === 'branch') current.branch = value
    else if (key === 'bare') current.isBare = true
    else if (key === 'detached') current.detached = true
    else if (key === 'locked') current.locked = true
    else if (key === 'prunable') current.prunable = true
  }
  flush()
  return entries
}

function countDirty(wtPath) {
  const r = spawnSync('git', ['-c', 'core.fsmonitor=false', '-C', wtPath, 'status', '--porcelain'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 1200, maxBuffer: 2 * 1024 * 1024, env: GIT_ENV })
  if (r.error || r.status !== 0) return null
  const out = r.stdout || ''
  if (!out) return 0
  let count = 0
  for (const line of out.split('\n')) {
    if (!line.trim()) continue
    count++
    if (count >= 500) break
  }
  return count
}

export function collectWorktrees({ cwd = process.cwd() } = {}) {
  const abs = path.resolve(cwd)
  const { repoRoot } = projectRoot(cwd)
  const candidates = [...discoverRepos(), ...codexProjectPaths().filter(p => exists(p)), ...claudeProjectPaths().filter(p => exists(p))]
  if (repoRoot && exists(repoRoot)) candidates.push(repoRoot)
  if (exists(abs)) candidates.push(abs)

  // Deduplicate by realpath of the shared git common dir.
  const repos = new Map()
  for (const candidate of candidates) {
    const r = git(['-C', candidate, 'rev-parse', '--git-common-dir'], { timeout: 2000 })
    if (!r.ok) continue
    const raw = r.stdout.trim()
    if (!raw) continue
    let common
    try { common = fs.realpathSync(path.resolve(candidate, raw)) } catch { common = path.resolve(candidate, raw) }
    if (!repos.has(common)) repos.set(common, candidate)
  }

  const rows = []
  let repoCount = 0
  for (const probe of repos.values()) {
    const listing = git(['-C', probe, 'worktree', 'list', '--porcelain'], { timeout: 4000 })
    if (!listing.ok) continue
    const entries = parseWorktreePorcelain(listing.stdout)
    if (!entries.length) continue
    repoCount++
    const mainPath = entries[0].path
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]
      const wtExists = exists(entry.path)
      const dirtyCount = wtExists && !entry.isBare ? countDirty(entry.path) : null
      rows.push({
        repo: path.basename(mainPath),
        repoPath: tilde(mainPath),
        path: tilde(entry.path),
        exists: wtExists,
        branch: entry.branch,
        head: entry.head,
        isMain: i === 0,
        isBare: entry.isBare,
        detached: entry.detached,
        locked: entry.locked,
        prunable: entry.prunable,
        dirtyCount,
      })
    }
  }

  const totals = {
    repos: repoCount,
    worktrees: rows.length,
    linked: rows.filter(r => !r.isMain).length,
    dirty: rows.filter(r => typeof r.dirtyCount === 'number' && r.dirtyCount > 0).length,
    prunable: rows.filter(r => r.prunable).length,
    missing: rows.filter(r => !r.exists).length,
  }
  return { rows, totals }
}

// ---- plugins ----
export function collectPlugins() {
  const rows = []

  // Claude Code: enabledPlugins + installed_plugins.json.
  const settings = readJson(home('.claude/settings.json')) || {}
  const enabledMap = settings.enabledPlugins && typeof settings.enabledPlugins === 'object' ? settings.enabledPlugins : {}
  const installedDoc = readJson(home('.claude/plugins/installed_plugins.json')) || {}
  const installedMap = installedDoc.plugins && typeof installedDoc.plugins === 'object' ? installedDoc.plugins : {}
  const installedNames = new Set()
  const seenEntries = new Set()
  for (const [full, rawEntries] of Object.entries(installedMap)) {
    installedNames.add(full)
    const { name, marketplace } = splitPluginName(full)
    const entries = Array.isArray(rawEntries) ? rawEntries : (rawEntries && typeof rawEntries === 'object' ? [rawEntries] : [])
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue
      const scope = entry.scope || null
      const installPath = entry.installPath || null
      const key = [full, scope || '', installPath || ''].join('|')
      if (seenEntries.has(key)) continue
      seenEntries.add(key)
      const onDisk = !!installPath && exists(installPath)
      rows.push({
        agent: 'claude-code',
        name,
        marketplace,
        enabled: enabledMap[full] === true,
        scope,
        version: entry.version || null,
        installedAt: entry.installedAt || null,
        path: installPath ? tilde(installPath) : null,
        size: onDisk ? sizeOf(installPath) : 0,
        onDisk,
      })
    }
  }
  for (const [full, enabled] of Object.entries(enabledMap)) {
    if (installedNames.has(full)) continue
    const { name, marketplace } = splitPluginName(full)
    rows.push({
      agent: 'claude-code',
      name,
      marketplace,
      enabled: enabled === true,
      scope: null,
      version: null,
      installedAt: null,
      path: null,
      size: 0,
      onDisk: false,
    })
  }

  // Codex: [plugins."name@marketplace"] sections in config.toml.
  const codexCache = home('.codex/plugins/cache')
  for (const section of parseTomlSections(readText(home('.codex/config.toml')))) {
    const m = /^plugins\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))$/.exec(section.name)
    if (!m) continue
    const full = m[1] || m[2] || m[3]
    const { name, marketplace } = splitPluginName(full)
    const enabled = tomlBool(section.lines, 'enabled')
    let cachePath = null
    let version = null
    if (marketplace) {
      const candidate = path.join(codexCache, marketplace, name)
      if (exists(candidate)) {
        cachePath = candidate
        const versions = list(candidate).filter(v => isDir(path.join(candidate, v)))
        if (versions.length) version = versions[versions.length - 1]
      }
    }
    rows.push({
      agent: 'codex',
      name,
      marketplace,
      enabled: enabled === true,
      scope: 'user',
      version,
      installedAt: null,
      path: cachePath ? tilde(cachePath) : null,
      size: cachePath ? sizeOf(cachePath) : 0,
      onDisk: !!cachePath,
    })
  }

  // pi: extension files and folders.
  const piExt = home('.pi/agent/extensions')
  for (const name of list(piExt)) {
    const p = path.join(piExt, name)
    if (!exists(p)) continue
    rows.push({
      agent: 'pi',
      name,
      marketplace: null,
      enabled: true,
      scope: 'user',
      version: null,
      installedAt: null,
      path: tilde(p),
      size: sizeOf(p),
      onDisk: true,
    })
  }

  // opencode: plugin files and folders.
  const ocExt = home('.config/opencode/plugins')
  for (const name of list(ocExt)) {
    const p = path.join(ocExt, name)
    if (!exists(p)) continue
    rows.push({
      agent: 'opencode',
      name,
      marketplace: null,
      enabled: true,
      scope: 'user',
      version: null,
      installedAt: null,
      path: tilde(p),
      size: sizeOf(p),
      onDisk: true,
    })
  }

  const claudeStore = home('.claude/plugins')
  const totals = {
    total: rows.length,
    enabled: rows.filter(r => r.enabled).length,
    disabled: rows.filter(r => !r.enabled).length,
    storeSize: exists(claudeStore) ? sizeOf(claudeStore) : rows.reduce((sum, r) => sum + (r.size || 0), 0),
  }
  return { rows, totals }
}

// ---- mcp ----
const transportOf = def => {
  if (typeof def.type === 'string' && def.type) {
    const type = def.type.toLowerCase()
    if (type === 'local' || type === 'stdio') return 'stdio'
    if (type === 'remote') return 'http'
    return type
  }
  if (def.url || def.httpUrl) return 'http'
  if (def.command) return 'stdio'
  return 'unknown'
}
const SECRET_ARG = /(?:^|[-_])(key|token|secret|password|passwd|auth|bearer|credential)(?:$|[-_])/i
function redactTarget(raw) {
  if (typeof raw !== 'string' || !raw) return null
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    try {
      const u = new URL(raw)
      if (u.username || u.password) { u.username = ''; u.password = '' }
      const base = `${u.protocol}//${u.host}${u.pathname}`
      return u.search ? `${base}?<redacted>` : base
    } catch {
      return raw.split('?')[0]
    }
  }
  const parts = raw.split(/\s+/)
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i], eq = p.indexOf('=')
    if (eq > 0 && SECRET_ARG.test(p.slice(0, eq))) parts[i] = p.slice(0, eq + 1) + '<redacted>'
    else if (p.startsWith('-') && SECRET_ARG.test(p.replace(/^-+/, '')) && i + 1 < parts.length && !parts[i + 1].startsWith('-')) {
      parts[i + 1] = '<redacted>'
      i++
    }
  }
  return parts.join(' ')
}
const targetOf = def => {
  if (typeof def.url === 'string' && def.url) return redactTarget(def.url)
  if (typeof def.httpUrl === 'string' && def.httpUrl) return redactTarget(def.httpUrl)
  if (Array.isArray(def.command)) return redactTarget(def.command.join(' '))
  if (typeof def.command === 'string' && def.command) return redactTarget(def.command)
  return null
}
// Key names only: values are never copied out.
const envKeysOf = def => {
  const keys = []
  for (const field of ['env', 'environment']) {
    const obj = def[field]
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      for (const key of Object.keys(obj)) if (!keys.includes(key)) keys.push(key)
    }
  }
  return keys
}

function addMcpRows(agent, scope, defs, file, rows) {
  if (!defs || typeof defs !== 'object' || Array.isArray(defs)) return
  for (const [name, def] of Object.entries(defs)) {
    if (name.startsWith('$') || !def || typeof def !== 'object' || Array.isArray(def)) continue
    rows.push({
      agent,
      scope,
      name,
      transport: transportOf(def),
      target: targetOf(def),
      enabled: typeof def.enabled === 'boolean' ? def.enabled : true,
      envKeys: envKeysOf(def),
      file: tilde(file),
    })
  }
}

export function collectMcp({ cwd = process.cwd() } = {}) {
  const rows = []
  const invalid = []
  // Strict MCP configs: a parse failure is reported by path only, never with the parser message.
  const readStrictJson = file => {
    if (!isFile(file)) return null
    try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { invalid.push(tilde(file)); return null }
  }

  // Claude Code: ~/.claude.json global and project-scoped servers.
  const claudeFile = home('.claude.json')
  const claude = readStrictJson(claudeFile)
  if (claude && typeof claude === 'object') {
    addMcpRows('claude-code', 'global', claude.mcpServers, claudeFile, rows)
    if (claude.projects && typeof claude.projects === 'object') {
      for (const projectPath of Object.keys(claude.projects).sort()) {
        const project = claude.projects[projectPath]
        if (project && typeof project === 'object') addMcpRows('claude-code', 'project', project.mcpServers, claudeFile, rows)
      }
    }
  }

  // Project .mcp.json at the repo root (or cwd).
  const { abs, repoRoot } = projectRoot(cwd)
  const projectMcpFile = path.join(repoRoot || abs, '.mcp.json')
  const projectMcp = readStrictJson(projectMcpFile)
  if (projectMcp && typeof projectMcp === 'object') {
    const defs = projectMcp.mcpServers && typeof projectMcp.mcpServers === 'object' ? projectMcp.mcpServers : projectMcp
    addMcpRows('claude-code', 'project', defs, projectMcpFile, rows)
  }

  // Codex: [mcp_servers.<name>] and [mcp_servers.<name>.env] (key names only).
  const codexFile = home('.codex/config.toml')
  const codexServers = new Map()
  for (const section of parseTomlSections(readText(codexFile))) {
    const parsed = mcpSection(section.name)
    if (!parsed) continue
    if (!codexServers.has(parsed.name)) codexServers.set(parsed.name, { lines: [], envKeys: [] })
    const server = codexServers.get(parsed.name)
    if (parsed.sub === 'env') server.envKeys.push(...tomlKeyNames(section.lines))
    else if (!parsed.sub) server.lines = section.lines
  }
  for (const [name, server] of codexServers) {
    const command = tomlString(server.lines, 'command')
    const url = tomlString(server.lines, 'url')
    const enabled = tomlBool(server.lines, 'enabled')
    const type = tomlString(server.lines, 'type')
    rows.push({
      agent: 'codex',
      scope: 'global',
      name,
      transport: transportOf({ type: type || undefined, command: command || undefined, url: url || undefined }),
      target: redactTarget(url || command || null),
      enabled: enabled === null ? true : enabled,
      envKeys: unique(server.envKeys),
      file: tilde(codexFile),
    })
  }

  // opencode: mcp / mcpServers keys in JSON config files.
  for (const file of [home('.config/opencode/opencode.json'), home('.config/opencode/cli.json')]) {
    const json = readJson(file)
    if (!json || typeof json !== 'object') continue
    for (const key of ['mcp', 'mcpServers']) addMcpRows('opencode', 'global', json[key], file, rows)
  }

  // Antigravity / Gemini and Cursor JSON configs.
  for (const file of [home('.gemini/settings.json'), home('.gemini/antigravity/mcp_config.json')]) {
    const json = readJson(file)
    if (json && typeof json === 'object') addMcpRows('antigravity', 'global', json.mcpServers, file, rows)
  }
  const cursorFile = home('.cursor/mcp.json')
  const cursor = readStrictJson(cursorFile)
  if (cursor && typeof cursor === 'object') addMcpRows('cursor', 'global', cursor.mcpServers, cursorFile, rows)

  const byAgent = {}
  for (const row of rows) byAgent[row.agent] = (byAgent[row.agent] || 0) + 1
  return { rows, invalid, totals: { total: rows.length, byAgent } }
}

// ---- bloat ----
const GLOBAL_INSTRUCTION_LOADS = [
  { agent: 'claude-code', scope: 'global', name: '~/.claude/CLAUDE.md', file: '~/.claude/CLAUDE.md' },
  { agent: 'codex', scope: 'global', name: '~/.codex/AGENTS.md', file: '~/.codex/AGENTS.md' },
  { agent: 'antigravity', scope: 'global', name: '~/.gemini/GEMINI.md', file: '~/.gemini/GEMINI.md' },
]
const PROJECT_INSTRUCTION_LOADS = [
  { agent: 'claude-code', scope: 'project', name: 'CLAUDE.md' },
  { agent: 'codex', scope: 'project', name: 'AGENTS.md' },
]

// With skills, mcp and root given it only reads files: no subprocess, no Codex.
export function collectBloat({ cwd = process.cwd(), skills: sharedSkills = null, mcp: sharedMcp = null, root: knownRoot = null } = {}) {
  const skills = sharedSkills || collectSkills()
  const rows = []

  // Per-turn skill catalog entries for every agent with a loaded skill list.
  const catalogBytes = new Map()
  const entryBytesFor = skill => {
    if (!catalogBytes.has(skill.path)) {
      catalogBytes.set(skill.path, catalogEntryBytes(path.join(fromTilde(skill.path), 'SKILL.md')))
    }
    return catalogBytes.get(skill.path)
  }
  const agentOrder = AGENTS.map(a => a.id)
  const ensureAgent = id => { if (!agentOrder.includes(id)) agentOrder.push(id) }
  for (const agent of skills.agents) {
    if (!Array.isArray(agent.skills)) continue
    ensureAgent(agent.id)
    for (const skill of skills.rows) {
      if (skill.loaded[agent.id] !== true) continue
      const bytes = entryBytesFor(skill)
      rows.push({
        kind: 'skill',
        agent: agent.id,
        name: skill.name,
        bytes,
        tokens: Math.ceil(bytes / 4),
        status: skill.mode === 'user' ? 'leak' : 'expected',
        mode: skill.mode,
        path: skill.path,
      })
    }
  }

  // Exact instruction file bytes (global and current-project).
  let root = knownRoot
  if (!root) { const { abs, repoRoot } = projectRoot(cwd); root = repoRoot || abs }
  const instructionFiles = [
    ...GLOBAL_INSTRUCTION_LOADS.map(item => ({ ...item, path: fromTilde(item.file) })),
    ...PROJECT_INSTRUCTION_LOADS.map(item => ({ ...item, path: path.join(root, item.name) })),
  ]
  for (const item of instructionFiles) {
    const st = statSafe(item.path)
    if (!st || !st.isFile()) continue
    ensureAgent(item.agent)
    const bytes = st.size
    rows.push({
      kind: 'instruction',
      agent: item.agent,
      scope: item.scope,
      name: item.name,
      path: tilde(item.path),
      bytes,
      tokens: Math.ceil(bytes / 4),
    })
  }

  // MCP server counts are unmeasured: bytes and tokens stay null and estimated is true.
  const mcp = sharedMcp || collectMcp({ cwd })
  for (const [agent, count] of Object.entries(mcp.totals.byAgent)) {
    ensureAgent(agent)
    rows.push({
      kind: 'mcp',
      agent,
      name: 'MCP servers',
      count,
      bytes: null,
      tokens: null,
      estimated: true,
    })
  }

  const agents = agentOrder.map(id => {
    const mine = rows.filter(r => r.agent === id)
    const skillRows = mine.filter(r => r.kind === 'skill')
    const leaked = skillRows.filter(r => r.status === 'leak')
    const expected = skillRows.filter(r => r.status === 'expected')
    const measured = mine.filter(r => typeof r.bytes === 'number')
    return {
      agent: id,
      totalBytes: measured.reduce((sum, r) => sum + r.bytes, 0),
      totalTokens: measured.reduce((sum, r) => sum + r.tokens, 0),
      leakedBytes: leaked.reduce((sum, r) => sum + r.bytes, 0),
      leakedTokens: leaked.reduce((sum, r) => sum + r.tokens, 0),
      leakedSkills: leaked.length,
      expectedSkills: expected.length,
      instructionBytes: mine.filter(r => r.kind === 'instruction').reduce((sum, r) => sum + r.bytes, 0),
      mcpCount: mcp.totals.byAgent[id] || 0,
    }
  })

  const measured = rows.filter(r => typeof r.bytes === 'number')
  const leakedRows = rows.filter(r => r.status === 'leak')
  const totals = {
    totalBytes: measured.reduce((sum, r) => sum + r.bytes, 0),
    totalTokens: measured.reduce((sum, r) => sum + r.tokens, 0),
    leakedBytes: leakedRows.reduce((sum, r) => sum + r.bytes, 0),
    leakedTokens: leakedRows.reduce((sum, r) => sum + r.tokens, 0),
    leakedSkills: leakedRows.length,
  }
  return { rows, agents, totals }
}

// ---- audit ----
const SECRET_KEY = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i
const JSON_CONFIG_FILES = [
  '~/.claude/settings.json',
  '~/.claude/settings.local.json',
  '~/.claude.json',
  '~/.codex/hooks.json',
  '~/.agents/.skill-lock.json',
  '~/.claude/plugins/installed_plugins.json',
  '~/.cursor/mcp.json',
]
const RISK_PATTERNS = [
  { label: 'curl piped to sh/bash', re: /\bcurl\b[^\n|]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b/i },
  { label: 'wget piped to sh/bash', re: /\bwget\b[^\n|]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b/i },
  { label: 'rm -rf on home', re: /\brm\s+-(?=[a-z]*r)(?=[a-z]*f)[a-z]+\s+(?:~|\$HOME|\$\{HOME\})(?:\/|\s|$)/i },
]

function auditSecrets(root, rows) {
  const add = (key, file, location) => {
    const where = tilde(file)
    rows.push({
      severity: 'bad',
      category: 'secret',
      target: where,
      summary: `plaintext env key ${key} in ${where}${location ? ` (${location})` : ''}`,
      hint: `remove the value from ${where} and export ${key} in your shell`,
    })
  }
  for (const file of [home('.claude/settings.json'), home('.claude/settings.local.json')]) {
    const json = readJson(file)
    const env = json && json.env && typeof json.env === 'object' ? json.env : null
    if (env) for (const key of Object.keys(env).sort()) if (SECRET_KEY.test(key)) add(key, file)
  }
  const codexFile = home('.codex/config.toml')
  for (const section of parseTomlSections(readText(codexFile))) {
    const parsed = mcpSection(section.name)
    if (!parsed || parsed.sub !== 'env') continue
    for (const key of tomlKeyNames(section.lines)) {
      if (SECRET_KEY.test(key)) add(key, codexFile, `mcp_servers.${parsed.name}.env`)
    }
  }
  const mcpFile = path.join(root, '.mcp.json')
  const mcpJson = readJson(mcpFile)
  if (mcpJson && typeof mcpJson === 'object') {
    const defs = mcpJson.mcpServers && typeof mcpJson.mcpServers === 'object' ? mcpJson.mcpServers : mcpJson
    for (const [server, def] of Object.entries(defs)) {
      if (!def || typeof def !== 'object' || Array.isArray(def)) continue
      for (const field of ['env', 'environment']) {
        const obj = def[field]
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue
        for (const key of Object.keys(obj).sort()) if (SECRET_KEY.test(key)) add(key, mcpFile, `${server}.${field}`)
      }
    }
  }
}

function auditSymlinks(rows) {
  for (const rel of SKILL_DIRS) {
    const base = home(rel)
    for (const name of list(base)) {
      const p = path.join(base, name)
      const linkStat = lstatSafe(p)
      if (!linkStat || !linkStat.isSymbolicLink() || exists(p)) continue
      let target = ''
      try { target = fs.readlinkSync(p) } catch {}
      rows.push({
        severity: 'warn',
        category: 'symlink',
        target: tilde(p),
        summary: `broken symlink ${name} in ~/${rel} -> ${tilde(target)}`,
        hint: `relink or remove ~/${rel}/${name}`,
      })
    }
  }
}

function auditDuplicates(rows) {
  const byName = new Map()
  for (const rel of SKILL_DIRS) {
    const base = home(rel)
    for (const name of list(base)) {
      const p = path.join(base, name)
      if (!exists(path.join(p, 'SKILL.md'))) continue
      let real
      try { real = fs.realpathSync(p) } catch { continue }
      if (!byName.has(name)) byName.set(name, new Map())
      if (!byName.get(name).has(real)) byName.get(name).set(real, tilde(p))
    }
  }
  for (const [name, copies] of byName) {
    if (copies.size <= 1) continue
    rows.push({
      severity: 'warn',
      category: 'duplicate',
      target: name,
      summary: `skill ${name} has ${copies.size} distinct copies: ${[...copies.values()].join(', ')}`,
      hint: 'keep one copy and remove or link the others',
    })
  }
}

function auditConfigs(rows, root) {
  const projectFile = path.join(root, '.mcp.json')
  const configs = [
    ...JSON_CONFIG_FILES.map(spec => ({ spec, file: fromTilde(spec) })),
    { spec: tilde(projectFile), file: projectFile },
  ]
  const seen = new Set()
  for (const { spec, file } of configs) {
    if (seen.has(file)) continue
    seen.add(file)
    if (!isFile(file)) continue
    let valid = true
    try { JSON.parse(fs.readFileSync(file, 'utf8')) } catch { valid = false }
    if (valid) continue
    rows.push({
      severity: 'bad',
      category: 'config',
      target: spec,
      summary: `malformed JSON in ${spec}`,
      hint: 'fix the JSON syntax or restore the file from a backup',
    })
  }
}

function auditLeaks(skills, rows) {
  for (const agent of skills.agents) {
    if (!Array.isArray(agent.skills)) continue
    const leaked = skills.rows.filter(s => s.mode === 'user' && s.loaded[agent.id] === true).map(s => s.name)
    if (!leaked.length) continue
    rows.push({
      severity: 'bad',
      category: 'leak',
      target: agent.id,
      summary: `${agent.id} loads ${leaked.length} user-only skill${leaked.length === 1 ? '' : 's'}: ${preview(leaked)}`,
      hint: 'agentmap skills --leak',
    })
  }
}

function auditOrphans(hooks, rows) {
  const stateOf = Object.fromEntries(hooks.apps.map(a => [a.app, a.state]))
  const groups = new Map()
  for (const hook of hooks.rows) {
    if (!hook.by) continue
    const state = stateOf[hook.by] || 'missing'
    if (state === 'installed') continue
    const key = `${hook.by}|${hook.agent}|${state}`
    if (!groups.has(key)) groups.set(key, { by: hook.by, agent: hook.agent, state, count: 0, files: [] })
    const group = groups.get(key)
    group.count++
    if (!group.files.includes(hook.file)) group.files.push(hook.file)
  }
  for (const group of groups.values()) {
    rows.push({
      severity: 'warn',
      category: 'orphan',
      target: `${group.by} -> ${group.agent}`,
      summary: `${group.by} left ${group.count} hook${group.count === 1 ? '' : 's'} in ${group.agent} but the app is ${group.state === 'running-no-app' ? 'running without an app' : 'not installed'} (${group.files.join(', ')})`,
      hint: `agentmap hooks --by ${group.by.toLowerCase()}`,
    })
  }
}

function auditSkillRisks(skills, rows) {
  const seen = new Set()
  for (const skill of skills.rows) {
    if (seen.has(skill.path)) continue
    seen.add(skill.path)
    const file = path.join(fromTilde(skill.path), 'SKILL.md')
    if (!isFile(file)) continue
    let text = ''
    try { text = fs.readFileSync(file, 'utf8') } catch { continue }
    const hits = RISK_PATTERNS.filter(pattern => pattern.re.test(text)).map(pattern => pattern.label)
    if (!hits.length) continue
    rows.push({
      severity: 'warn',
      category: 'skill-risk',
      target: skill.name,
      summary: `SKILL.md contains high-risk shell pattern (${hits.join('; ')})`,
      hint: `review ${tilde(file)} before invoking this skill`,
      heuristic: true,
    })
  }
}

export function collectAudit({ cwd = process.cwd(), skills: sharedSkills = null, hooks: sharedHooks = null } = {}) {
  const rows = []
  const { abs, repoRoot } = projectRoot(cwd)
  auditSecrets(repoRoot || abs, rows)
  const skills = sharedSkills || collectSkills()
  auditLeaks(skills, rows)
  auditConfigs(rows, repoRoot || abs)
  auditSymlinks(rows)
  auditDuplicates(rows)
  auditOrphans(sharedHooks || collectHooks(), rows)
  auditSkillRisks(skills, rows)
  const totals = {
    bad: rows.filter(r => r.severity === 'bad').length,
    warn: rows.filter(r => r.severity === 'warn').length,
    info: rows.filter(r => r.severity === 'info').length,
    total: rows.length,
  }
  return { rows, totals }
}

// ---- diff ----
function snapshotState() {
  const skills = collectSkills()
  const skillMap = {}
  for (const skill of [...skills.rows].sort((a, b) => a.name.localeCompare(b.name))) {
    skillMap[skill.name] = {
      mode: skill.mode,
      sourceKind: skill.source.kind,
      sourceRef: skill.source.ref,
      links: [...skill.links].sort(),
    }
  }

  const hooks = collectHooks()
  const hookKeys = unique(hooks.rows.map(h => `${h.agent}|${h.by || ''}|${h.file}|${h.what}`)).sort()

  // collectHooks exposes the same app rows without the slow `du` size scan.
  const apps = {}
  for (const app of [...hooks.apps].sort((a, b) => a.app.localeCompare(b.app))) {
    apps[app.app] = { state: app.state, hooks: app.hooks, dirs: [...app.dirs].sort() }
  }

  const plugins = {}
  for (const plugin of collectPlugins().rows) plugins[`${plugin.agent}|${plugin.name}`] = plugin.enabled

  const mcp = {}
  for (const server of collectMcp().rows) mcp[`${server.agent}|${server.scope}|${server.name}`] = server.target

  const projectPaths = codexProjectPaths()
  const codexProjectsCount = {
    total: projectPaths.length,
    missing: projectPaths.filter(p => !exists(p)).length,
  }

  return { skills: skillMap, hooks: hookKeys, apps, plugins, mcp, codexProjectsCount }
}

function diffMap(kind, beforeMap, afterMap, rows) {
  const before = beforeMap && typeof beforeMap === 'object' ? beforeMap : {}
  const after = afterMap && typeof afterMap === 'object' ? afterMap : {}
  const keys = unique([...Object.keys(before), ...Object.keys(after)]).sort()
  for (const name of keys) {
    const inBefore = Object.prototype.hasOwnProperty.call(before, name)
    const inAfter = Object.prototype.hasOwnProperty.call(after, name)
    if (!inBefore && inAfter) rows.push({ kind, change: 'added', name, before: null, after: after[name] })
    else if (inBefore && !inAfter) rows.push({ kind, change: 'removed', name, before: before[name], after: null })
    else if (JSON.stringify(before[name]) !== JSON.stringify(after[name])) rows.push({ kind, change: 'changed', name, before: before[name], after: after[name] })
  }
}

function diffSet(kind, beforeList, afterList, rows) {
  const before = new Set(Array.isArray(beforeList) ? beforeList : [])
  const after = new Set(Array.isArray(afterList) ? afterList : [])
  for (const name of unique([...before, ...after]).sort()) {
    if (!before.has(name) && after.has(name)) rows.push({ kind, change: 'added', name, before: null, after: name })
    else if (before.has(name) && !after.has(name)) rows.push({ kind, change: 'removed', name, before: name, after: null })
  }
}

function diffProjects(beforeCount, afterCount, rows) {
  const before = beforeCount && typeof beforeCount === 'object' ? beforeCount : { total: 0, missing: 0 }
  const after = afterCount && typeof afterCount === 'object' ? afterCount : { total: 0, missing: 0 }
  if (before.total === after.total && before.missing === after.missing) return
  rows.push({
    kind: 'project',
    change: 'changed',
    name: 'codexProjectsCount',
    before: { total: before.total, missing: before.missing },
    after: { total: after.total, missing: after.missing },
  })
}

export function collectDiff({ save = false } = {}) {
  const dir = path.join(os.tmpdir(), 'agentmap-cache')
  const file = path.join(dir, 'snapshot.json')
  const currentAt = new Date().toISOString()
  const state = snapshotState()

  if (!lstatSafe(dir)?.isDirectory()) throw new Error('Invalid snapshot directory')
  fs.chmodSync(dir, 0o700)
  const stat = lstatSafe(file)
  const raw = stat?.isFile() ? readJson(file) : null
  const previous = raw?.state && typeof raw.state === 'object' ? raw : null
  const migrate = previous && !previous.redactedHooks
  if (migrate) {
    // Old hook keys may end mid-credential. Keep directory baselines even if a hook now names the same app.
    previous.state.hooks = state.hooks
    previous.state.apps = Object.fromEntries([
      ...Object.entries(state.apps).filter(([, app]) => !app.dirs.length),
      ...Object.entries(previous.state.apps || {}).filter(([, app]) => app?.dirs?.length),
    ])
  }

  const rows = []
  let initialized = false
  if (!previous) {
    initialized = true
  } else {
    diffMap('skill', previous.state.skills, state.skills, rows)
    diffSet('hook', previous.state.hooks, state.hooks, rows)
    diffMap('app', previous.state.apps, state.apps, rows)
    diffMap('plugin', previous.state.plugins, state.plugins, rows)
    diffMap('mcp', previous.state.mcp, state.mcp, rows)
    diffProjects(previous.state.codexProjectsCount, state.codexProjectsCount, rows)
  }

  let saved = false
  if (initialized || save || migrate || (stat.mode & 0o777) !== 0o600) {
    const baseline = initialized || save ? { at: currentAt, state } : previous
    const temp = file + '.' + crypto.randomUUID()
    try {
      fs.writeFileSync(temp, JSON.stringify({ ...baseline, redactedHooks: true }, null, 1), { flag: 'wx', mode: 0o600 })
      fs.renameSync(temp, file)
      saved = initialized || save
    } catch {
      fs.rmSync(temp, { force: true })
    }
  }

  const totals = {
    added: rows.filter(r => r.change === 'added').length,
    removed: rows.filter(r => r.change === 'removed').length,
    changed: rows.filter(r => r.change === 'changed').length,
    total: rows.length,
  }
  return {
    baselineAt: previous ? (previous.at || null) : null,
    currentAt,
    initialized,
    saved,
    rows,
    totals,
  }
}

// ---- status ----
export function collectStatus({ cwd = process.cwd() } = {}) {
  const skills = collectSkills()
  const hooks = collectHooks()
  const appRows = hooks.apps
  const worktrees = collectWorktrees({ cwd })
  const plugins = collectPlugins()
  const mcp = collectMcp({ cwd })
  const bloat = collectBloat({ cwd, skills, mcp })
  const audit = collectAudit({ cwd, skills, hooks })
  const here = collectHere({ cwd })

  const userOnlySkills = skills.rows.filter(r => r.mode === 'user').length
  const unusedSkills = skills.rows.filter(r => !r.uses).length
  const leakedNames = new Set()
  for (const agent of skills.agents) {
    if (!Array.isArray(agent.skills)) continue
    for (const row of skills.rows) if (row.mode === 'user' && row.loaded[agent.id] === true) leakedNames.add(row.name)
  }
  const leakedSkills = leakedNames.size

  const deadProjects = codexProjectPaths().filter(p => !exists(p)).length
  const claudeSettings = readJson(home('.claude/settings.json')) || {}
  const claudeDisabledPlugins = Object.values(claudeSettings.enabledPlugins || {}).filter(v => !v).length
  const claudeSecrets = Object.keys(claudeSettings.env || {}).filter(k => /KEY|TOKEN|SECRET/.test(k)).length
  const secrets = audit.rows.filter(r => r.category === 'secret').length
  const installedApps = appRows.filter(a => a.state === 'installed').length
  const appsNonInstalled = appRows.length - installedApps
  const unusedCount = unusedSkills + appsNonInstalled + claudeDisabledPlugins + deadProjects + claudeSecrets
  const enabledPlugins = plugins.rows.filter(p => p.enabled).length
  const disabledPlugins = plugins.rows.length - enabledPlugins
  const dirtyWorktrees = worktrees.rows.filter(r => typeof r.dirtyCount === 'number' && r.dirtyCount > 0).length
  const appState = Object.fromEntries(appRows.map(a => [a.app, a.state]))
  const orphanHooks = hooks.rows.filter(h => h.by && (appState[h.by] || 'missing') !== 'installed').length
  const mcpDisabled = mcp.rows.filter(r => !r.enabled).length

  const summary = {
    skills: skills.rows.length,
    userOnlySkills,
    unusedSkills,
    leakedSkills,
    hooks: hooks.rows.length,
    apps: appRows.length,
    appsNonInstalled,
    plugins: plugins.rows.length,
    disabledPlugins,
    mcp: mcp.rows.length,
    worktrees: worktrees.rows.length,
    dirtyWorktrees,
    deadProjects,
    secrets,
    auditBad: audit.totals.bad,
    auditWarn: audit.totals.warn,
    cwd: here.cwd,
    repoRoot: here.repoRoot,
  }

  const rows = [
    { area: 'skills', count: skills.rows.length, issues: leakedSkills, detail: `${userOnlySkills} user-only, ${unusedSkills} unused, ${leakedSkills} leaked` },
    { area: 'hooks', count: hooks.rows.length, issues: orphanHooks, detail: `${appRows.length} apps, ${orphanHooks} orphan hooks` },
    { area: 'apps', count: appRows.length, issues: appsNonInstalled, detail: `${installedApps} installed, ${appsNonInstalled} without app` },
    { area: 'unused', count: unusedCount, issues: deadProjects + claudeDisabledPlugins, detail: `${unusedSkills} unused skills, ${deadProjects} dead projects, ${claudeDisabledPlugins} disabled Claude plugins` },
    { area: 'here', count: here.rows.length, issues: 0, detail: `${here.instructions.length} instructions, ${here.configs.length} configs, ${here.localSkills.length} local skills` },
    { area: 'worktrees', count: worktrees.rows.length, issues: dirtyWorktrees + worktrees.totals.prunable + worktrees.totals.missing, detail: `${worktrees.totals.repos} repos, ${worktrees.totals.linked} linked, ${dirtyWorktrees} dirty, ${worktrees.totals.missing} missing` },
    { area: 'plugins', count: plugins.rows.length, issues: disabledPlugins, detail: `${enabledPlugins} enabled, ${disabledPlugins} disabled` },
    { area: 'mcp', count: mcp.rows.length, issues: mcpDisabled, detail: Object.entries(mcp.totals.byAgent).map(([agent, count]) => `${agent}: ${count}`).join(', ') || 'none' },
    { area: 'bloat', count: bloat.rows.length, issues: bloat.totals.leakedSkills, detail: `${bloat.totals.totalBytes} bytes, ${bloat.totals.totalTokens} tokens, ${bloat.totals.leakedBytes} leaked bytes` },
    { area: 'audit', count: audit.totals.total, issues: audit.totals.bad + audit.totals.warn, detail: `${audit.totals.bad} bad, ${audit.totals.warn} warn, ${audit.totals.info} info` },
  ]

  const findings = []
  const push = (level, area, text, hint) => findings.push({ level, area, text, hint })
  for (const row of audit.rows) {
    if (row.severity === 'bad') push('bad', row.category, row.summary, row.hint)
    else if (row.severity === 'warn') push('warn', row.category, row.summary, row.hint)
  }
  if (dirtyWorktrees) push('warn', 'worktrees', `${dirtyWorktrees} worktree${dirtyWorktrees === 1 ? '' : 's'} with uncommitted changes`, 'agentmap worktrees --dirty')
  if (worktrees.totals.prunable) push('warn', 'worktrees', `${worktrees.totals.prunable} worktree${worktrees.totals.prunable === 1 ? '' : 's'} can be pruned`, 'git worktree prune')
  if (worktrees.totals.missing) push('warn', 'worktrees', `${worktrees.totals.missing} worktree path${worktrees.totals.missing === 1 ? '' : 's'} missing`, 'agentmap worktrees --missing')
  if (deadProjects) push('warn', 'projects', `codex remembers ${deadProjects} project${deadProjects === 1 ? '' : 's'} that no longer exist`, 'agentmap unused --kind project')
  if (disabledPlugins) push('warn', 'plugins', `${disabledPlugins} disabled plugin${disabledPlugins === 1 ? '' : 's'} still on disk`, 'agentmap plugins --disabled')
  if (appsNonInstalled) push('warn', 'apps', `${appsNonInstalled} app${appsNonInstalled === 1 ? '' : 's'} have folders or hooks but no app`, 'agentmap apps --state missing')
  if (unusedSkills) push('warn', 'skills', `${unusedSkills} of ${skills.rows.length} skills never invoked`, 'agentmap skills --unused')

  if (!findings.length) {
    push('ok', 'all', 'nothing to flag', '')
  } else {
    const rank = { bad: 0, warn: 1, ok: 2 }
    findings.sort((a, b) => rank[a.level] - rank[b.level])
    findings.splice(12)
  }

  return { summary, rows, findings }
}
