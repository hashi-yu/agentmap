// Plan-then-apply mutation and backup engine for mamemop.
// Every function defaults to dry-run: zero writes happen unless `apply: true` is passed.
// Secret values are never logged, returned, or included in export backups.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { isBlockedCredentialFile, redactInline, safeReadPreview } from './redact.mjs'

export const CLEAN_KINDS = ['dead-project', 'broken-symlink', 'orphan-hook', 'disabled-plugin']
export const FIX_KINDS = ['missing-link', 'duplicate-skill', 'sync-instructions']
export const SKILL_DIRS = [
  '.agents/skills',
  '.claude/skills',
  '.codex/skills',
  '.pi/agent/skills',
  '.config/opencode/skills',
  '.gemini/skills',
  '.gemini/config/skills',
]
const LINK_TARGET_DIRS = ['.claude/skills', '.gemini/config/skills']
const HOOK_APPS = { orca: 'Orca', herdr: 'herdr', t3: 'T3 Code', bb: 'bb', paseo: 'paseo', takt: 'takt' }
function hookAppOf(name) {
  const low = String(name || '').toLowerCase()
  for (const key in HOOK_APPS) if (new RegExp(`(^|[^a-z])${key}([^a-z]|$)`).test(low)) return HOOK_APPS[key]
  return null
}

const lstatOrNull = p => { try { return fs.lstatSync(p) } catch { return null } }
// The same, but only a path that is known to be missing is null. One that cannot be looked at (EACCES, say) throws,
// so that a backup or a restore never takes "cannot tell" for "not there".
const isMissing = err => err.code === 'ENOENT' || err.code === 'ENOTDIR'
const lstatOrMissing = p => { try { return fs.lstatSync(p) } catch (err) { if (isMissing(err)) return null; throw err } }
const existsLstat = p => lstatOrNull(p) !== null
const realOf = p => { try { return fs.realpathSync(p) } catch { return p } }
// A settings file can be a link into a dotfiles folder. Edit the file behind it, so the link itself survives.
const editTarget = file => lstatOrNull(file)?.isSymbolicLink() ? realOf(file) : file
const GIT_ENV = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' }
const git = (dir, ...args) => execFileSync('git', ['-c', 'core.fsmonitor=false', '-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 1500, maxBuffer: 1 << 24, env: GIT_ENV }).trim()
const readJsonOrNull = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null } }

// A 1-line `@<relative-file>` include (as Claude Code reads from CLAUDE.md) is an
// intentional reference to another instruction file, not a diverged duplicate.
// The reference is kept unnormalized so the OS resolves it exactly as Claude Code would.
function includeRefOf(filePath) {
  let text = ''
  try { text = fs.readFileSync(filePath, 'utf8') } catch { return null }
  const trimmed = text.trim()
  if (!trimmed || /[\r\n]/.test(trimmed)) return null
  const match = /^@(\S+)$/.exec(trimmed)
  if (!match) return null
  const ref = match[1]
  return path.isAbsolute(ref) ? ref : path.dirname(filePath) + path.sep + ref
}

function isIncludeOf(fromPath, toPath) {
  const refPath = includeRefOf(fromPath)
  if (!refPath) return false
  let refStat, toStat
  try {
    refStat = fs.statSync(refPath)
    toStat = fs.statSync(toPath)
  } catch { return false }
  return refStat.isFile() && toStat.isFile() && refStat.dev === toStat.dev && refStat.ino === toStat.ino
}

function tilde(p, homeDir) {
  const home = String(homeDir || os.homedir()).replace(/[\\/]+$/, '')
  if (p === home) return '~'
  if (p.startsWith(home + path.sep)) return '~' + p.slice(home.length)
  return p
}

function normalizeKinds(kinds, allowed, label) {
  if (kinds == null) return [...allowed]
  const list = Array.isArray(kinds) ? kinds : [kinds]
  const wanted = new Set()
  for (const kind of list) {
    if (!allowed.includes(kind)) throw new Error(`unknown ${label} kind "${kind}" (use ${allowed.join(', ')})`)
    wanted.add(kind)
  }
  return allowed.filter(k => wanted.has(k))
}

function sha1File(file) {
  return crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex')
}

function bytesOfTree(p) {
  const st = lstatOrNull(p)
  if (!st) return 0
  if (st.isSymbolicLink()) return 0
  if (st.isFile()) return st.size
  if (!st.isDirectory()) return 0
  let total = 0
  let names = []
  try { names = fs.readdirSync(p) } catch { return 0 }
  for (const name of names) total += bytesOfTree(path.join(p, name))
  return total
}

function detectIndent(text) {
  const m = /\n([ \t]+)"/.exec(text)
  return m ? m[1] : '  '
}

function atomicWriteFile(file, content) {
  const st = lstatOrNull(file)
  const mode = st && st.isFile() ? (st.mode & 0o7777) : 0o600
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.mamemop-tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`)
  try {
    fs.writeFileSync(tmp, content, { mode: 0o600 })
    fs.chmodSync(tmp, mode)
    fs.renameSync(tmp, file)
  } catch (err) {
    try { fs.unlinkSync(tmp) } catch {}
    throw err
  }
}

// ---- TOML section parsing (line-based, preserves everything outside selected project blocks) ----

function tomlHeaderProjectPath(header) {
  const m = /^\[projects\.("(?:[^"\\]|\\.)*"|'[^']*'|[^\]\s]+)\]\s*(?:#.*)?$/.exec(header)
  if (!m) return null
  const raw = m[1]
  if (raw.startsWith('"')) {
    try { return JSON.parse(raw) } catch { return raw.slice(1, -1) }
  }
  if (raw.startsWith("'")) return raw.slice(1, -1)
  return raw
}

function parseTomlSections(text) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const hasTrailing = text.endsWith(eol)
  const body = hasTrailing ? text.slice(0, -eol.length) : text
  const lines = body === '' ? [] : body.split(eol)
  const sections = []
  let current = null
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const isHeader = /^\s*\[\[?.*\]\]?\s*(?:#.*)?$/.test(line) && !/^\s*#/.test(line)
    if (isHeader) {
      if (current) current.end = i
      const header = line.trim()
      current = { start: i, end: lines.length, header, projectPath: tomlHeaderProjectPath(header) }
      sections.push(current)
    }
  }
  return { eol, hasTrailing, lines, sections }
}

function removeProjectSections(text, projectSet) {
  const parsed = parseTomlSections(text)
  const drop = new Set()
  for (const sec of parsed.sections) {
    if (sec.projectPath != null && projectSet.has(sec.projectPath)) {
      for (let i = sec.start; i < sec.end; i++) drop.add(i)
    }
  }
  const kept = parsed.lines.filter((_, i) => !drop.has(i))
  let out = kept.join(parsed.eol)
  if (parsed.hasTrailing) out += parsed.eol
  return out
}

// ---- Action shape ----

export function publicAction(action) {
  const out = {}
  for (const [key, value] of Object.entries(action)) {
    if (key.startsWith('_')) continue
    out[key] = value
  }
  return out
}

function makeActionFactory(command, rows) {
  const counts = new Map()
  return (kind, fields) => {
    const n = (counts.get(kind) || 0) + 1
    counts.set(kind, n)
    const action = {
      id: `${kind}:${n}`,
      command,
      kind,
      target: fields.target,
      summary: fields.summary,
      detail: fields.detail ?? '',
      sizeBytes: fields.sizeBytes ?? null,
      reversible: fields.reversible !== false,
      blocked: fields.blocked ?? null,
      _op: fields._op ?? null,
    }
    rows.push(action)
    return action
  }
}

function totalsOf(rows, kinds) {
  const byKind = {}
  for (const kind of kinds) byKind[kind] = 0
  for (const row of rows) byKind[row.kind] = (byKind[row.kind] || 0) + 1
  const blocked = rows.filter(r => r.blocked).length
  return { total: rows.length, applicable: rows.length - blocked, blocked, byKind }
}

// ---- clean planning ----

export function planClean({ homeDir = os.homedir(), kinds = null, appsDir = '/Applications', backupRoot = path.join(homeDir, '.mamemop-backups'), cwd = process.cwd() } = {}) {
  void backupRoot
  void cwd
  const wanted = normalizeKinds(kinds, CLEAN_KINDS, 'clean')
  const rows = []
  const add = makeActionFactory('clean', rows)

  if (wanted.includes('dead-project')) {
    const configFile = path.join(homeDir, '.codex', 'config.toml')
    if (fs.existsSync(configFile)) {
      const text = fs.readFileSync(configFile, 'utf8')
      const parsed = parseTomlSections(text)
      for (const sec of parsed.sections) {
        if (sec.projectPath == null) continue
        if (fs.existsSync(sec.projectPath)) continue
        const block = parsed.lines.slice(sec.start, sec.end).join(parsed.eol)
        const shown = tilde(sec.projectPath, homeDir)
        add('dead-project', {
          target: shown,
          summary: 'remove dead Codex project entry',
          detail: `[projects."${shown}"] in ~/.codex/config.toml`,
          sizeBytes: Buffer.byteLength(block),
          reversible: true,
          blocked: null,
          _op: { type: 'remove-config-sections', file: editTarget(configFile), projects: [sec.projectPath] },
        })
      }
    }
  }

  if (wanted.includes('broken-symlink')) {
    for (const dirRel of SKILL_DIRS) {
      const dir = path.join(homeDir, dirRel)
      let names = []
      try { names = fs.readdirSync(dir).sort() } catch { continue }
      for (const name of names) {
        if (name === '.DS_Store') continue
        const p = path.join(dir, name)
        const st = lstatOrNull(p)
        if (!st || !st.isSymbolicLink()) continue
        if (fs.existsSync(p)) continue
        let linkTarget = ''
        try { linkTarget = fs.readlinkSync(p) } catch {}
        add('broken-symlink', {
          target: tilde(p, homeDir),
          summary: 'remove dangling skill symlink',
          detail: `points to missing path ${linkTarget}`,
          sizeBytes: linkTarget ? Buffer.byteLength(linkTarget) : null,
          reversible: true,
          blocked: null,
          _op: { type: 'remove-symlink', path: p },
        })
      }
    }
  }

  if (wanted.includes('orphan-hook')) {
    const codexDir = path.join(homeDir, '.codex')
    const hooksFile = path.join(codexDir, 'hooks.json')
    let settingsText = '' // config.toml can call a script too, e.g. through notify
    for (const f of [hooksFile, path.join(codexDir, 'config.toml')]) try { settingsText += fs.readFileSync(f, 'utf8') } catch {}
    let installedApps = []
    try { installedApps = fs.readdirSync(appsDir) } catch {}
    const appInstalled = app => {
      const norm = String(app).toLowerCase().replace(/\s+/g, '')
      return installedApps.some(entry => entry.toLowerCase().replace(/\s+/g, '').includes(norm))
    }
    let names = []
    try { names = fs.readdirSync(codexDir).sort() } catch {}
    for (const name of names) {
      if (!name.endsWith('.sh')) continue
      const p = path.join(codexDir, name)
      const st = lstatOrNull(p)
      if (!st || st.isDirectory()) continue
      if (settingsText.includes(name)) continue
      const app = hookAppOf(name)
      if (app && appInstalled(app)) continue
      add('orphan-hook', {
        target: tilde(p, homeDir),
        summary: app ? `remove orphan ${app} hook` : 'remove unreferenced codex hook script',
        detail: app ? `${app} is not installed in ${tilde(appsDir, homeDir)}` : 'not referenced in ~/.codex/hooks.json or config.toml',
        sizeBytes: st.isFile() ? st.size : null,
        reversible: true,
        blocked: null,
        _op: { type: 'remove-file', path: p },
      })
    }
  }

  if (wanted.includes('disabled-plugin')) {
    const settingsFile = path.join(homeDir, '.claude', 'settings.json')
    const settings = readJsonOrNull(settingsFile)
    const plugins = settings && settings.enabledPlugins && typeof settings.enabledPlugins === 'object' ? settings.enabledPlugins : null
    if (plugins) {
      for (const [name, value] of Object.entries(plugins)) {
        if (value !== false) continue
        add('disabled-plugin', {
          target: name,
          summary: 'remove disabled plugin from enabledPlugins',
          detail: `~/.claude/settings.json enabledPlugins["${name}"] = false`,
          sizeBytes: null,
          reversible: true,
          blocked: null,
          _op: { type: 'prune-settings-key', file: editTarget(settingsFile), key: name },
        })
      }
    }
  }

  return { rows, totals: totalsOf(rows, wanted) }
}

// ---- fix planning ----

function linkStyleForDir(dir) {
  let names = []
  try { names = fs.readdirSync(dir) } catch { return 'absolute' }
  let absolute = 0
  let relative = 0
  for (const name of names) {
    const p = path.join(dir, name)
    const st = lstatOrNull(p)
    if (!st || !st.isSymbolicLink()) continue
    let target = ''
    try { target = fs.readlinkSync(p) } catch { continue }
    if (target.startsWith('/')) absolute++
    else relative++
  }
  return relative > absolute ? 'relative' : 'absolute'
}

function makeSymlinkTarget(linkPath, realTarget, style) {
  return style === 'relative' ? path.relative(path.dirname(linkPath), realTarget) : realTarget
}

const skillReview = 'Skill directories differ or could not be verified — inspect manually'

function sameSkillTree(left, right) {
  const seen = new Set()
  const directoryId = st => `${st.dev}:${st.ino}`
  function sameLink(a, b) {
    const target = fs.readlinkSync(a)
    if (target.includes('\uFFFD') || target !== fs.readlinkSync(b)) return false
    // Resolve through intermediate links too. Broken links and loops fail closed.
    const x = fs.realpathSync.native(a), y = fs.realpathSync.native(b)
    if (seen.has(directoryId(fs.statSync(x))) || seen.has(directoryId(fs.statSync(y)))) return false
    if (path.isAbsolute(target)) return x === y
    const rel = path.relative(fs.realpathSync.native(left), x)
    return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel) &&
      rel === path.relative(fs.realpathSync.native(right), y)
  }
  function compare(a, b, root = false) {
    const x = fs.lstatSync(a), y = fs.lstatSync(b)
    if (x.isDirectory() && y.isDirectory()) {
      // Also reject two skill roots that alias the same directory through a parent link.
      for (const st of [x, y]) {
        const id = directoryId(st)
        if (seen.has(id)) return false
        seen.add(id)
      }
      const names = fs.readdirSync(a).sort(), other = fs.readdirSync(b).sort()
      const same = names.length === other.length && names.every((name, i) =>
        name === other[i] && !name.includes('\uFFFD') && compare(path.join(a, name), path.join(b, name)))
      seen.delete(directoryId(x))
      seen.delete(directoryId(y))
      return same
    }
    if (root) return false
    if (x.isSymbolicLink() && y.isSymbolicLink()) return sameLink(a, b)
    return x.isFile() && y.isFile() && (x.mode & 0o111) === (y.mode & 0o111) &&
      x.size === y.size && fs.readFileSync(a).equals(fs.readFileSync(b))
  }
  try { return compare(left, right, true) } catch { return false }
}

function blockChangedSkill({ a, r }) {
  const op = a._op
  if (op?.type !== 'replace-dir-with-symlink' || sameSkillTree(op.path, op.target)) return false
  Object.assign(r, { status: 'skipped-blocked', blocked: skillReview, detail: skillReview, reversible: false })
  return true
}

export function planFix({ homeDir = os.homedir(), cwd = process.cwd(), kinds = null, backupRoot = path.join(homeDir, '.mamemop-backups') } = {}) {
  void backupRoot
  const wanted = normalizeKinds(kinds, FIX_KINDS, 'fix')
  const rows = []
  const add = makeActionFactory('fix', rows)

  if (wanted.includes('missing-link')) {
    const sourceRoot = path.join(homeDir, '.agents', 'skills')
    let names = []
    try { names = fs.readdirSync(sourceRoot).sort() } catch {}
    const styleCache = new Map()
    for (const name of names) {
      if (name === '.DS_Store') continue
      const realTarget = path.join(sourceRoot, name)
      const st = lstatOrNull(realTarget)
      if (!st || st.isSymbolicLink() || !st.isDirectory()) continue
      if (!fs.existsSync(path.join(realTarget, 'SKILL.md'))) continue
      for (const dirRel of LINK_TARGET_DIRS) {
        const linkDir = path.join(homeDir, dirRel)
        const dirSt = lstatOrNull(linkDir)
        if (!dirSt) continue
        const resolvedStat = (() => { try { return fs.statSync(linkDir) } catch { return null } })()
        if (!resolvedStat || !resolvedStat.isDirectory()) continue
        const linkPath = path.join(linkDir, name)
        if (existsLstat(linkPath)) continue
        if (!styleCache.has(linkDir)) styleCache.set(linkDir, linkStyleForDir(linkDir))
        const style = styleCache.get(linkDir)
        const target = makeSymlinkTarget(linkPath, realTarget, style)
        add('missing-link', {
          target: tilde(linkPath, homeDir),
          summary: `link skill ${name} into ${tilde(linkDir, homeDir)}`,
          detail: `symlink -> ${shownTarget(target, linkPath, homeDir)}`,
          sizeBytes: null,
          reversible: true,
          blocked: null,
          _op: { type: 'create-symlink', path: linkPath, target, style },
        })
      }
    }
  }

  if (wanted.includes('duplicate-skill')) {
    const byName = new Map()
    for (const dirRel of SKILL_DIRS) {
      const dir = path.join(homeDir, dirRel)
      let names = []
      try { names = fs.readdirSync(dir).sort() } catch { continue }
      for (const name of names) {
        if (name === '.DS_Store') continue
        const copyPath = path.join(dir, name)
        const st = lstatOrNull(copyPath)
        if (!st || st.isSymbolicLink() || !st.isDirectory()) continue
        const skillFile = path.join(copyPath, 'SKILL.md')
        if (!existsLstat(skillFile)) continue
        if (!byName.has(name)) byName.set(name, [])
        byName.get(name).push(copyPath)
      }
    }
    const duplicateNames = [...byName.keys()].sort().filter(name => byName.get(name).length > 1)
    for (const name of duplicateNames) {
      const copies = byName.get(name)
      const canonical = copies[0]
      for (const copy of copies.slice(1)) {
        const same = sameSkillTree(copy, canonical)
        add('duplicate-skill', {
          target: tilde(copy, homeDir),
          summary: same
            ? `replace duplicate skill ${name} with symlink to ${tilde(canonical, homeDir)}`
            : `resolve differing duplicate skill ${name}`,
          detail: same
            ? `identical skill directories; link to ${tilde(canonical, homeDir)}`
            : skillReview,
          sizeBytes: same ? bytesOfTree(copy) : null,
          reversible: same,
          blocked: same ? null : skillReview,
          _op: same ? { type: 'replace-dir-with-symlink', path: copy, target: canonical } : null,
        })
      }
    }
  }

  if (wanted.includes('sync-instructions')) {
    let repoRoot = cwd
    try {
      const top = execFileSync('git', ['-c', 'core.fsmonitor=false', '-C', cwd, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' } }).trim()
      if (top) repoRoot = top
    } catch {}
    const pairs = [
      {
        context: 'global',
        a: path.join(homeDir, '.claude', 'CLAUDE.md'),
        b: path.join(homeDir, '.codex', 'AGENTS.md'),
      },
      {
        context: 'repo',
        a: path.join(repoRoot, 'CLAUDE.md'),
        b: path.join(repoRoot, 'AGENTS.md'),
      },
    ]
    for (const pair of pairs) {
      const stA = lstatOrNull(pair.a)
      const stB = lstatOrNull(pair.b)
      const aRegular = !!(stA && stA.isFile())
      const bRegular = !!(stB && stB.isFile())
      if (aRegular && !stB) {
        const target = path.relative(path.dirname(pair.b), pair.a)
        add('sync-instructions', {
          target: tilde(pair.b, homeDir),
          summary: `symlink ${path.basename(pair.b)} to ${path.basename(pair.a)}`,
          detail: `${tilde(pair.b, homeDir)} -> ${tilde(pair.a, homeDir)} (${pair.context})`,
          sizeBytes: null,
          reversible: true,
          blocked: null,
          _op: { type: 'create-symlink', path: pair.b, target },
        })
      } else if (bRegular && !stA) {
        const target = path.relative(path.dirname(pair.a), pair.b)
        add('sync-instructions', {
          target: tilde(pair.a, homeDir),
          summary: `symlink ${path.basename(pair.a)} to ${path.basename(pair.b)}`,
          detail: `${tilde(pair.a, homeDir)} -> ${tilde(pair.b, homeDir)} (${pair.context})`,
          sizeBytes: null,
          reversible: true,
          blocked: null,
          _op: { type: 'create-symlink', path: pair.a, target },
        })
      } else if (stA && stB) {
        let same = null
        try { same = fs.readFileSync(pair.a).equals(fs.readFileSync(pair.b)) } catch {}
        if (same === false && isIncludeOf(pair.a, pair.b)) same = true
        if (same === false) {
          add('sync-instructions', {
            target: tilde(pair.a, homeDir),
            summary: `${path.basename(pair.a)} and ${path.basename(pair.b)} differ`,
            detail: `${tilde(pair.a, homeDir)} vs ${tilde(pair.b, homeDir)} (${pair.context})`,
            sizeBytes: null,
            reversible: false,
            blocked: 'files differ — merge manually',
            _op: null,
          })
        }
      }
    }
  }

  return { rows, totals: totalsOf(rows, wanted) }
}

function shownTarget(target, linkPath, homeDir) {
  if (!path.isAbsolute(target)) return target
  return tilde(target, homeDir)
}

// ---- impact ----

/** Every path the actions write to or remove, each once. These are exactly the paths a rollback backup records. */
function touchedPaths(actions) {
  const out = new Set()
  for (const { _op: op } of actions) {
    if (op.type === 'remove-config-sections' || op.type === 'prune-settings-key') out.add(op.file)
    else if (op.type === 'create-symlink') for (const p of [...missingAncestors(op.path), op.path]) out.add(p)
    else if (['remove-symlink', 'remove-file', 'replace-dir-with-symlink'].includes(op.type)) out.add(op.path)
  }
  return [...out]
}

// Asked of the same gate that decides what may be shown. A file it cannot fully read counts as private.
function holdsPrivateValues(file) {
  const seen = safeReadPreview(file, { maxLines: Infinity })
  return !seen.ok || seen.blocked || seen.truncated || seen.redactedCount > 0
}

function gitRootOf(p) {
  let dir = path.dirname(p)
  while (!fs.existsSync(dir)) dir = path.dirname(dir)
  for (dir = realOf(dir); ; dir = path.dirname(dir)) {
    if (existsLstat(path.join(dir, '.git'))) return dir
    if (path.dirname(dir) === dir) return null
  }
}

function gitStateOf(dir) { // null = could not be checked, never "fine"
  const ask = fn => { try { return fn() } catch { return null } }
  const hasRemote = ask(() => git(dir, 'remote') !== '')
  const changed = ask(() => git(dir, 'status', '--porcelain').split('\n').filter(Boolean).length)
  const unborn = ask(() => git(dir, 'rev-parse', '-q', '--verify', 'HEAD')) === null
  return { hasRemote, changed, commits: unborn ? 0 : ask(() => Number(git(dir, 'rev-list', '--count', 'HEAD', '--not', '--remotes'))) }
}

/**
 * What applying `actions` would touch. Read-only.
 * paths: written or removed. privateFiles: hold secret-looking values, and will be copied into the backup as they are
 * (folders are not looked into).
 * folders: Git folders the change lands in, each { path, hasRemote, changed, commits }.
 */
export function planImpact(actions, { homeDir = os.homedir() } = {}) {
  const show = p => { const short = tilde(p, homeDir); return short === p ? tilde(p, realOf(homeDir)) : short }
  const touched = touchedPaths(actions.filter(a => !a.blocked && a._op))
  const roots = new Set(touched.map(gitRootOf).filter(Boolean))
  const folders = [...roots].map(dir => ({ path: show(dir), ...gitStateOf(dir) }))
  const privateFiles = touched.filter(p => lstatOrNull(p)?.isFile() && holdsPrivateValues(p)).map(show) // last: Git can take a while
  return { paths: touched.map(show), privateFiles, folders }
}

// ---- backup creation and execution ----

function isoCompact(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-')
}

function safeLabel(label) {
  const cleaned = String(label || 'plan').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  return cleaned || 'plan'
}

function uniqueBackupDir(backupRoot, baseId) {
  let id = baseId
  let n = 2
  while (existsLstat(path.join(backupRoot, id))) {
    id = `${baseId}-${n}`
    n++
  }
  return id
}

function missingAncestors(p) {
  const out = []
  let cur = path.dirname(p)
  while (cur && cur !== path.dirname(cur)) {
    if (existsLstat(cur)) break
    out.push(cur)
    cur = path.dirname(cur)
  }
  return out.reverse()
}

function snapshotAbsentOrFile(p) {
  const st = lstatOrMissing(p)
  if (!st) return { kind: 'absent' }
  if (st.isSymbolicLink()) return { kind: 'symlink', target: fs.readlinkSync(p), mode: st.mode & 0o7777 }
  if (st.isFile()) return { kind: 'file', mode: st.mode & 0o7777, bytes: st.size }
  if (st.isDirectory()) return { kind: 'dir', mode: st.mode & 0o7777 }
  return null
}

/** What is at a path, in one line that differs whenever its kind, content, link target or permissions differ. Throws when that cannot be told. */
function stateOf(p) {
  const st = lstatOrMissing(p), mode = st && (st.mode & 0o7777).toString(8)
  if (!st) return 'absent'
  if (st.isSymbolicLink()) return `symlink:${fs.readlinkSync(p)}`
  try {
    if (st.isFile()) return `file:${mode}:${sha1File(p)}`
    if (!st.isDirectory()) return `other:${mode}`
    const inside = fs.readdirSync(p).sort().map(name => [name, stateOf(path.join(p, name))])
    return `dir:${mode}:${crypto.createHash('sha1').update(JSON.stringify(inside)).digest('hex')}`
  } catch { return `unreadable:${mode}` }
}

function backupSingleFile(source, backupDir, index) {
  const dataRoot = path.join(backupDir, 'data')
  fs.mkdirSync(dataRoot, { recursive: true, mode: 0o700 })
  fs.chmodSync(dataRoot, 0o700)
  const rel = `data/file-${index}`
  const dest = path.join(backupDir, rel)
  fs.copyFileSync(source, dest)
  fs.chmodSync(dest, 0o600)
  return rel
}

function backupDirTree(source, backupDir, index) {
  const dataRoot = path.join(backupDir, 'data')
  fs.mkdirSync(dataRoot, { recursive: true, mode: 0o700 })
  fs.chmodSync(dataRoot, 0o700)
  const treeRel = `data/tree-${index}`
  const treeAbs = path.join(backupDir, treeRel)
  fs.mkdirSync(treeAbs, { recursive: true, mode: 0o700 })
  const entries = []
  const walk = (srcDir, relBase) => {
    let names = []
    try { names = fs.readdirSync(srcDir).sort() } catch { return }
    for (const name of names) {
      const src = path.join(srcDir, name)
      const rel = relBase ? `${relBase}/${name}` : name
      const st = lstatOrNull(src)
      if (!st) continue
      if (st.isSymbolicLink()) {
        entries.push({ rel, kind: 'symlink', target: fs.readlinkSync(src), mode: st.mode & 0o7777 })
      } else if (st.isDirectory()) {
        entries.push({ rel, kind: 'dir', mode: st.mode & 0o7777 })
        walk(src, rel)
      } else if (st.isFile()) {
        const relBackup = `${treeRel}/${rel}`
        const dest = path.join(backupDir, relBackup)
        fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 })
        fs.copyFileSync(src, dest)
        fs.chmodSync(dest, 0o600)
        entries.push({ rel, kind: 'file', mode: st.mode & 0o7777, bytes: st.size, backup: relBackup, sha1: sha1File(dest) })
      }
    }
  }
  walk(source, '')
  return { treeRel, entries }
}

export function executePlan(actions, { apply = false, homeDir = os.homedir(), backupRoot = path.join(homeDir, '.mamemop-backups'), label = 'plan', cwd = process.cwd() } = {}) {
  void cwd
  const list = Array.isArray(actions) ? actions : []
  if (!apply) {
    return {
      applied: false,
      backupDir: null,
      results: list.map(a => ({ ...publicAction(a), status: a.blocked ? 'blocked' : 'planned' })),
    }
  }

  const results = list.map(a => ({ ...publicAction(a), status: a.blocked ? 'skipped-blocked' : 'pending' }))
  const entries = list.map((a, i) => ({ a, r: results[i] }))
  for (const e of entries) {
    if (!e.a.blocked && !e.a._op) {
      e.r.status = 'failed'
      e.r.error = 'missing operation'
    }
  }
  const applicable = entries.filter(e => !e.a.blocked && e.a._op && !blockChangedSkill(e))
  if (!applicable.length) {
    return { applied: true, backupDir: null, results }
  }

  const touched = touchedPaths(applicable.map(e => e.a))

  fs.mkdirSync(backupRoot, { recursive: true, mode: 0o700 })
  const baseId = `${isoCompact()}-${safeLabel(label)}`
  const backupId = uniqueBackupDir(backupRoot, baseId)
  const backupDir = path.join(backupRoot, backupId)
  fs.mkdirSync(backupDir, { mode: 0o700 })
  fs.chmodSync(backupDir, 0o700)

  const createdAt = new Date().toISOString()
  const items = []
  const manifestPath = path.join(backupDir, 'manifest.json')
  const manifest = { version: 1, id: backupId, kind: 'rollback', label: String(label), createdAt, homeDir, items }
  const saveManifest = () => atomicWriteFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
  try {
    for (const p of touched) {
      const snap = snapshotAbsentOrFile(p)
      if (!snap) continue
      if (snap.kind === 'absent') {
        items.push({ path: p, kind: 'absent' })
      } else if (snap.kind === 'symlink') {
        items.push({ path: p, kind: 'symlink', target: snap.target, mode: snap.mode })
      } else if (snap.kind === 'file') {
        const backup = backupSingleFile(p, backupDir, items.length)
        items.push({ path: p, kind: 'file', backup, sha1: sha1File(path.join(backupDir, backup)), mode: snap.mode, bytes: snap.bytes })
      } else if (snap.kind === 'dir') {
        const { entries: treeEntries } = backupDirTree(p, backupDir, items.length)
        items.push({ path: p, kind: 'dir', mode: snap.mode, entries: treeEntries })
      }
    }
    saveManifest()
  } catch (err) {
    fs.rmSync(backupDir, { recursive: true, force: true }) // half a backup is no use, and may hold secrets
    throw err
  }

  const configGroups = new Map()
  const settingsGroups = new Map()
  const sequential = []
  for (const e of applicable) {
    const op = e.a._op
    if (op.type === 'remove-config-sections') {
      if (!configGroups.has(op.file)) configGroups.set(op.file, { projects: new Set(), entries: [] })
      const g = configGroups.get(op.file)
      for (const project of op.projects || []) g.projects.add(project)
      g.entries.push(e)
    } else if (op.type === 'prune-settings-key') {
      if (!settingsGroups.has(op.file)) settingsGroups.set(op.file, { keys: new Set(), entries: [] })
      const g = settingsGroups.get(op.file)
      g.keys.add(op.key)
      g.entries.push(e)
    } else if (['remove-symlink', 'remove-file', 'create-symlink', 'replace-dir-with-symlink'].includes(op.type)) {
      sequential.push(e)
    } else {
      e.r.status = 'failed'
      e.r.error = `unknown operation ${op.type}`
    }
  }

  for (const [file, group] of configGroups) {
    try {
      const original = fs.readFileSync(file, 'utf8')
      const updated = removeProjectSections(original, group.projects)
      if (updated !== original) atomicWriteFile(file, updated)
      for (const e of group.entries) e.r.status = 'applied'
    } catch (err) {
      for (const e of group.entries) { e.r.status = 'failed'; e.r.error = err.message }
    }
  }

  for (const [file, group] of settingsGroups) {
    try {
      const original = fs.readFileSync(file, 'utf8')
      const obj = JSON.parse(original)
      let changed = false
      const plugins = obj && obj.enabledPlugins && typeof obj.enabledPlugins === 'object' ? obj.enabledPlugins : null
      if (plugins) {
        for (const key of group.keys) {
          if (Object.prototype.hasOwnProperty.call(plugins, key) && plugins[key] === false) {
            delete plugins[key]
            changed = true
          }
        }
      }
      if (changed) {
        const indent = detectIndent(original)
        const trailing = original.endsWith('\n') ? '\n' : ''
        atomicWriteFile(file, JSON.stringify(obj, null, indent) + trailing)
      }
      for (const e of group.entries) e.r.status = 'applied'
    } catch (err) {
      for (const e of group.entries) { e.r.status = 'failed'; e.r.error = err.message }
    }
  }

  for (const e of sequential) {
    try {
      const op = e.a._op
      if (op.type === 'remove-symlink') {
        const st = lstatOrNull(op.path)
        if (st) {
          if (st.isDirectory()) throw new Error('expected a symlink, found a directory')
          fs.unlinkSync(op.path)
        }
      } else if (op.type === 'remove-file') {
        const st = lstatOrNull(op.path)
        if (st) {
          if (st.isDirectory()) fs.rmSync(op.path, { recursive: true, force: true })
          else fs.unlinkSync(op.path)
        }
      } else if (op.type === 'create-symlink') {
        const st = lstatOrNull(op.path)
        if (st) {
          if (st.isDirectory()) throw new Error('symlink target already exists as a directory')
          fs.unlinkSync(op.path)
        }
        fs.mkdirSync(path.dirname(op.path), { recursive: true, mode: 0o700 })
        fs.symlinkSync(op.target, op.path)
      } else if (op.type === 'replace-dir-with-symlink') {
        if (blockChangedSkill(e)) continue
        fs.rmSync(op.path, { recursive: true })
        fs.symlinkSync(op.target, op.path)
      }
      e.r.status = 'applied'
    } catch (err) {
      e.r.status = 'failed'
      e.r.error = err.message
    }
  }

  // What each path looks like now, so a later restore can tell whether something else changed it since.
  try {
    for (const item of items) item.after = stateOf(item.path)
    saveManifest()
  } catch {} // without it the backup still restores; it just cannot warn

  return { applied: true, backupDir, results }
}

// ---- backup listing ----

export function listBackups({ homeDir = os.homedir(), backupRoot = path.join(homeDir, '.mamemop-backups'), cwd = process.cwd() } = {}) {
  void cwd
  let names = []
  try { names = fs.readdirSync(backupRoot) } catch { return [] }
  const out = []
  for (const name of names) {
    const dir = path.join(backupRoot, name)
    const st = lstatOrNull(dir)
    if (!st || !st.isDirectory()) continue
    const manifest = readJsonOrNull(path.join(dir, 'manifest.json'))
    if (!manifest) continue
    out.push({
      id: name,
      path: dir,
      createdAt: manifest.createdAt || st.mtime.toISOString(),
      label: manifest.label || name,
      kind: manifest.kind || 'unknown',
      itemCount: Array.isArray(manifest.items) ? manifest.items.length : 0,
      size: bytesOfTree(dir),
    })
  }
  out.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
  return out
}

// ---- export backup (scrubbed) ----

function skillInventory(homeDir) {
  const generatedAt = new Date().toISOString()
  const dirs = {}
  for (const dirRel of SKILL_DIRS) {
    const abs = path.join(homeDir, dirRel)
    const st = lstatOrNull(abs)
    if (!st) continue
    const resolved = (() => { try { return fs.statSync(abs) } catch { return null } })()
    if (!resolved || !resolved.isDirectory()) continue
    let names = []
    try { names = fs.readdirSync(abs).sort() } catch {}
    const entries = []
    for (const name of names) {
      if (name === '.DS_Store') continue
      const p = path.join(abs, name)
      const itemSt = lstatOrNull(p)
      if (!itemSt) continue
      if (itemSt.isSymbolicLink()) {
        let target = ''
        try { target = fs.readlinkSync(p) } catch {}
        entries.push({ name, kind: 'symlink', target })
      } else if (itemSt.isDirectory()) {
        entries.push({ name, kind: 'dir', hasSkillMd: fs.existsSync(path.join(p, 'SKILL.md')) })
      } else if (itemSt.isFile()) {
        entries.push({ name, kind: 'file' })
      }
    }
    dirs[`~/${dirRel}`] = entries
  }
  return { version: 1, generatedAt, dirs }
}

export function createExportBackup({ homeDir = os.homedir(), backupRoot = path.join(homeDir, '.mamemop-backups'), apply = false, cwd = process.cwd() } = {}) {
  void cwd
  const files = []
  const addConfigFile = (kind, relSource, backupName) => {
    const abs = path.join(homeDir, relSource)
    let st = null
    try { st = fs.statSync(abs) } catch { return }
    if (!st.isFile()) return
    const preview = safeReadPreview(abs, { maxLines: Infinity })
    if (preview.blocked && isBlockedCredentialFile(fs.realpathSync(abs))) return
    if (!preview.ok || preview.blocked || preview.truncated) throw new Error(`cannot safely export ${relSource}`)
    if (kind === 'settings') {
      // A preview can mask malformed input into valid JSON. Validate the source, but export only the preview.
      const real = fs.realpathSync(abs)
      if (isBlockedCredentialFile(real)) return
      const raw = fs.readFileSync(real, 'utf8')
      const current = fs.statSync(abs)
      if (st.dev !== current.dev || st.ino !== current.ino || st.ctimeMs !== current.ctimeMs) throw new Error(`cannot safely export ${relSource}`)
      try { JSON.parse(raw) } catch {
        console.warn('mamemop: skipped ~/.claude/settings.json (invalid JSON) to avoid leaking secrets')
        return
      }
    }
    const content = preview.lines.join('\n')
    files.push({
      kind,
      source: abs,
      sourceLabel: tilde(abs, homeDir),
      backupName,
      redacted: preview.redactedCount > 0,
      content,
      generated: false,
    })
  }

  addConfigFile('instructions', '.claude/CLAUDE.md', 'claude-CLAUDE.md')
  addConfigFile('instructions', '.codex/AGENTS.md', 'codex-AGENTS.md')
  addConfigFile('instructions', '.gemini/GEMINI.md', 'gemini-GEMINI.md')
  addConfigFile('instructions', '.config/opencode/AGENTS.md', 'opencode-AGENTS.md')
  addConfigFile('settings', '.claude/settings.json', 'claude-settings.json')
  addConfigFile('config', '.codex/config.toml', 'codex-config.toml')
  addConfigFile('hooks', '.codex/hooks.json', 'codex-hooks.json')
  addConfigFile('skill-lock', '.agents/.skill-lock.json', 'skill-lock.json')

  let inventoryRedacted = false
  const inventoryText = JSON.stringify(skillInventory(homeDir), (key, value) => {
    if (key !== 'name' && key !== 'target') return value
    const clean = redactInline(value)
    if (clean !== value) inventoryRedacted = true
    return clean
  }, 2) + '\n'
  files.push({
    kind: 'skill-inventory',
    source: null,
    sourceLabel: 'skill inventory',
    backupName: 'skill-inventory.json',
    redacted: inventoryRedacted,
    content: inventoryText,
    generated: true,
  })

  const rows = files.map(f => ({
    kind: f.kind,
    source: f.sourceLabel,
    redacted: f.redacted,
    bytes: Buffer.byteLength(f.content),
  }))

  if (!apply) return { applied: false, backupDir: null, rows }

  fs.mkdirSync(backupRoot, { recursive: true, mode: 0o700 })
  const baseId = `${isoCompact()}-export`
  const backupId = uniqueBackupDir(backupRoot, baseId)
  const backupDir = path.join(backupRoot, backupId)
  fs.mkdirSync(backupDir, { mode: 0o700 })
  fs.chmodSync(backupDir, 0o700)
  const filesDir = path.join(backupDir, 'files')
  fs.mkdirSync(filesDir, { mode: 0o700 })
  fs.chmodSync(filesDir, 0o700)

  const items = []
  for (const f of files) {
    const backupRel = `files/${f.backupName}`
    const dest = path.join(backupDir, backupRel)
    fs.writeFileSync(dest, f.content, { mode: 0o600 })
    fs.chmodSync(dest, 0o600)
    items.push({
      kind: f.kind,
      source: f.sourceLabel,
      backup: backupRel,
      redacted: f.redacted,
      bytes: Buffer.byteLength(f.content),
    })
  }
  const manifest = {
    version: 1,
    id: backupId,
    kind: 'export',
    label: 'export',
    createdAt: new Date().toISOString(),
    items,
  }
  const manifestPath = path.join(backupDir, 'manifest.json')
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 })
  fs.chmodSync(manifestPath, 0o600)

  return { applied: true, backupDir, id: backupId, rows }
}

// ---- restore ----

// The one failure that trying again cannot help: the backup itself is missing, incomplete or damaged.
const unusable = message => Object.assign(new Error(message), { code: 'BACKUP_UNUSABLE' })

function removePath(p) { // already gone is fine; anything else that keeps it there is an error
  const st = lstatOrMissing(p)
  if (!st) return
  if (st.isDirectory()) fs.rmSync(p, { recursive: true })
  else try { fs.unlinkSync(p) } catch (err) { if (err.code !== 'ENOENT') throw err }
}

function restoreFile(backupDir, { backup, mode }, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  atomicWriteFile(dest, fs.readFileSync(path.join(backupDir, backup)))
  if (typeof mode === 'number') fs.chmodSync(dest, mode)
}

const inTree = (root, rel) => path.join(root, ...String(rel).split('/'))

// Is this path as the backup recorded it? Throws when the path cannot be looked at.
function isRestored(backupDir, item, dest = item.path) {
  const st = lstatOrMissing(dest)
  if (item.kind === 'absent') return !st
  if (!st) return false
  if (item.kind === 'symlink') return st.isSymbolicLink() && fs.readlinkSync(dest) === item.target
  if (typeof item.mode === 'number' && (st.mode & 0o7777) !== item.mode) return false
  try {
    if (item.kind === 'file') return st.isFile() && sha1File(dest) === sha1File(path.join(backupDir, item.backup))
    return st.isDirectory() && (!item.entries || (fs.readdirSync(dest, { recursive: true }).length === item.entries.length && item.entries.every(e => isRestored(backupDir, e, inTree(dest, e.rel)))))
  } catch { return false }
}

/**
 * Put back what a rollback backup recorded. Without `apply` nothing is written.
 * rows[].changed: the path was changed by something else since the backup's action ran, so restoring would undo that too.
 * seen: what is at each path now. Pass it back as `expect` to restore only if nothing has changed since; otherwise
 * nothing is written and the answer has moved: true.
 * discard: delete the backup once every path is verified to be back, so that no forgotten copy of a private file stays.
 * Throws when anything could not be put back; the backup is then kept. err.code is BACKUP_UNUSABLE when the backup itself is the problem.
 * With or without `apply`, it also throws, before anything is written, when a path or the backup cannot be looked at (err.code EACCES, say).
 * That can be put right, so trying again later makes sense.
 */
export function restoreBackup({ id, homeDir = os.homedir(), backupRoot = path.join(homeDir, '.mamemop-backups'), apply = false, discard = false, expect = null, cwd = process.cwd() } = {}) {
  void cwd
  if (typeof id !== 'string' || !id || id === '.' || id === '..' || id.includes('/') || id.includes('\\') || id.includes('\0')) {
    throw new Error('invalid backup id')
  }
  const backupDir = path.join(backupRoot, id)
  const manifestPath = path.join(backupDir, 'manifest.json')
  if (!lstatOrMissing(manifestPath)) throw unusable(`backup not found: ${id}`)
  fs.accessSync(manifestPath, fs.constants.R_OK)
  const manifest = readJsonOrNull(manifestPath)
  if (!manifest) throw unusable(`invalid backup manifest: ${id}`)
  if (manifest.kind !== 'rollback') throw new Error(`backup ${id} is ${manifest.kind || 'unknown'}; only rollback backups can be restored`)

  const items = Array.isArray(manifest.items) ? manifest.items : []
  const restoreTo = { file: 'file', dir: 'dir', symlink: 'symlink', absent: 'remove' }
  for (const item of items) if (!Object.hasOwn(restoreTo, item.kind)) throw unusable(`unknown manifest item kind "${item.kind}"`)
  // Never remove anything the backup cannot put back.
  for (const { kind, backup, sha1 } of items.flatMap(item => [item, ...(item.entries || [])])) {
    if (kind !== 'file') continue
    let found = null
    try { found = sha1File(path.join(backupDir, backup)) } catch (err) { if (!isMissing(err) && err.code !== 'EISDIR') throw err }
    if (!found || (sha1 && sha1 !== found)) throw unusable(`backup ${id} is incomplete or damaged`)
  }

  const seen = items.map(item => stateOf(item.path))
  const rows = items.map((item, i) => ({ path: item.path, restoreTo: restoreTo[item.kind], changed: item.after !== undefined && item.after !== seen[i] && !isRestored(backupDir, item) }))
  if (!apply) return { applied: false, id, backupDir, rows, seen }
  if (expect && JSON.stringify(expect) !== JSON.stringify(seen)) return { applied: false, moved: true, id, backupDir, rows, seen }

  // A path that is already as recorded is left alone, so restoring after a failed change cannot fail for the same reason.
  const todo = items.filter(item => !isRestored(backupDir, item))
  // Remove current state for every recorded path, deepest first so nested paths clear safely.
  for (const item of [...todo].sort((a, b) => b.path.length - a.path.length)) {
    if (item.kind === 'file' && !lstatOrMissing(item.path)?.isDirectory()) continue // replaced in one step below
    removePath(item.path)
  }
  // Recreate original files, directories and symlinks, shallow first.
  for (const item of [...todo].sort((a, b) => a.path.length - b.path.length)) {
    if (item.kind === 'file') restoreFile(backupDir, item, item.path)
    else if (item.kind === 'symlink') {
      fs.mkdirSync(path.dirname(item.path), { recursive: true })
      fs.symlinkSync(item.target, item.path)
    } else if (item.kind === 'dir') {
      const folders = [{ dest: item.path, mode: item.mode }]
      fs.mkdirSync(item.path, { recursive: true })
      for (const entry of item.entries || []) {
        const dest = inTree(item.path, entry.rel)
        if (entry.kind === 'dir') { fs.mkdirSync(dest, { recursive: true }); folders.push({ dest, mode: entry.mode }) }
        else if (entry.kind === 'symlink') fs.symlinkSync(entry.target, dest)
        else if (entry.kind === 'file') restoreFile(backupDir, entry, dest)
      }
      for (const { dest, mode } of folders.reverse()) if (typeof mode === 'number') fs.chmodSync(dest, mode) // last: a read-only folder takes no files
    }
  }
  const missed = items.filter(item => !isRestored(backupDir, item))
  if (missed.length) throw new Error(`could not restore ${missed.length} of ${items.length} paths; backup ${id} is kept`)

  let discarded = false
  if (discard) {
    try { fs.rmSync(backupDir, { recursive: true }); discarded = true } catch {}
    try { fs.rmdirSync(backupRoot) } catch {} // only when it is empty
  }
  return { applied: true, id, backupDir, rows, discarded }
}
