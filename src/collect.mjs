// Collect layer: reads this machine and returns plain data. No display strings, no colour.
// Read-only. The only thing written is a cache under os.tmpdir().
// Secret values are never returned: only the names of the keys that hold them.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { parseTomlSections, tomlBool, tomlGet } from './mcp.mjs'
import { redactInline } from './redact.mjs'
import { claudeConfigDir, codexHome, piAgentDir } from './config-roots.mjs'

const HOME = os.homedir()
const HOME_REAL = (() => { try { return fs.realpathSync(HOME) } catch { return HOME } })()
const home = (...parts) => path.join(HOME, ...parts)
export const tilde = p => {
  const s = String(p)
  for (const root of [HOME, HOME_REAL]) {
    if (!root) continue
    if (s === root) return '~'
    if (s.startsWith(root + path.sep)) return '~' + s.slice(root.length)
  }
  return s
}
const exists = p => fs.existsSync(p)

// ---- the project a command was started in (file reads only) ----
const realOf = p => { try { return fs.realpathSync(p) } catch { return p } }
const readText = file => { try { return fs.readFileSync(file, 'utf8') } catch { return '' } }
/** The Git project around `cwd`, or `cwd` itself. A linked worktree belongs to the project of its main folder. */
export function findProject(cwd) {
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    const dotGit = path.join(dir, '.git')
    if (exists(dotGit)) {
      let main = dir
      const link = /^gitdir:\s*(.+)$/m.exec(readText(dotGit)) // a folder reads as ''
      if (link) {
        const gitDir = path.resolve(dir, link[1].trim()), common = readText(path.join(gitDir, 'commondir')).trim()
        if (common && path.basename(path.resolve(gitDir, common)) === '.git') main = path.dirname(path.resolve(gitDir, common))
      }
      return { root: dir, mainReal: realOf(main), name: path.basename(main), inRepo: true }
    }
    if (path.dirname(dir) === dir) return { root: cwd, mainReal: realOf(cwd), name: path.basename(cwd) || cwd, inRepo: false }
  }
}
/** Tells whether a folder that a tool recorded is this project, under any of its names. */
export function projectTest(cwd, project) {
  const here = new Set([path.resolve(cwd), realOf(cwd), project.root, realOf(project.root), project.mainReal])
  return dir => here.has(dir) || ([...here].some(p => path.basename(p) === path.basename(dir)) && here.has(realOf(dir)))
}

// ---- folders that are searched for Git projects ----
const STANDARD_REPO_ROOTS = ['Projects', 'projects', 'Code', 'code', 'Developer', 'dev', 'src', 'repos', 'work', 'workspace', 'workspaces', 'git', 'GitHub']
/** Existing folders from MAMEMOP_REPO_ROOTS and the standard list. By real path: on most Macs ~/Projects and ~/projects are one folder. */
export function repoRoots() {
  const fromEnv = (process.env.MAMEMOP_REPO_ROOTS || '').split(path.delimiter).map(s => s.trim()).filter(Boolean).map(s => path.resolve(s.replace(/^~(?=\/|$)/, HOME)))
  return [...new Set([...fromEnv, ...STANDARD_REPO_ROOTS.map(d => home(d))].flatMap(p => { try { return fs.statSync(p).isDirectory() ? [fs.realpathSync.native(p)] : [] } catch { return [] } }))]
}
const list = dir => { try { return fs.readdirSync(dir).filter(n => n !== '.DS_Store') } catch { return [] } }
const readJson = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return {} } }
const run = (cmd, args, opt = {}) => {
  try { return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 28, ...opt }) } catch (e) { return e.stdout || '' }
}
const onPath = cmd => run('which', [cmd]).trim() !== ''
const day = ms => new Date(ms).toISOString().slice(0, 10)
const sha1 = file => crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex')
const dirSize = p => exists(p) ? parseInt(run('du', ['-sk', p]).split(/\s/)[0] || '0') * 1024 : 0
const progress = text => process.stderr.write(`  ${text}\n`)

const CACHE = path.join(os.tmpdir(), 'mamemop-cache')
fs.mkdirSync(CACHE, { recursive: true, mode: 0o700 })
function cached(name, hours, compute) {
  const file = path.join(CACHE, name + '.json')
  if (exists(file) && Date.now() - fs.statSync(file).mtimeMs < hours * 3600e3) return readJson(file)
  const value = compute()
  fs.writeFileSync(file, JSON.stringify(value))
  return value
}
/** Cache name for transcript usage, keyed by the resolved CLAUDE_CONFIG_DIR. The default profile keeps usage.json. */
export function usageCacheName(homeDir = HOME) {
  const dir = claudeConfigDir(homeDir)
  if (dir === path.resolve(homeDir, '.claude')) return 'usage'
  let real = dir
  try { real = fs.realpathSync(dir) } catch {}
  return 'usage-' + crypto.createHash('sha1').update(real).digest('hex').slice(0, 16)
}

// `name` is also the key used in the ask cache.
export const AGENTS = [
  { id: 'claude-code', abbr: 'CC', name: 'Claude Code' },
  { id: 'codex', abbr: 'CX', name: 'Codex' },
  { id: 'pi', abbr: 'PI', name: 'pi' },
  { id: 'opencode', abbr: 'OC', name: 'opencode' },
  { id: 'antigravity', abbr: 'AG', name: 'Antigravity' },
]
const skillDirs = () => [
  { rel: '.agents/skills', path: home('.agents/skills'), shared: true },
  { rel: '.claude/skills', path: path.join(claudeConfigDir(HOME), 'skills') },
  { rel: '.codex/skills', path: path.join(codexHome(HOME), 'skills'), codex: true },
  { rel: '.pi/agent/skills', path: path.join(piAgentDir(HOME), 'skills') },
  { rel: '.config/opencode/skills', path: home('.config/opencode/skills') },
  { rel: '.gemini/skills', path: home('.gemini/skills') },
  { rel: '.gemini/config/skills', path: home('.gemini/config/skills') },
]
export const LINK_DIR_AGENT = { '~/.claude/skills': 'cc', '~/.gemini/config/skills': 'ag', '~/.codex/skills': 'cx', '~/.pi/agent/skills': 'pi', '~/.config/opencode/skills': 'oc' }
export function linkDirAgent(dir) {
  const map = {
    [tilde(path.join(claudeConfigDir(HOME), 'skills'))]: 'cc',
    [tilde(home('.gemini/config/skills'))]: 'ag',
    [tilde(path.join(codexHome(HOME), 'skills'))]: 'cx',
    [tilde(path.join(piAgentDir(HOME), 'skills'))]: 'pi',
    [tilde(home('.config/opencode/skills'))]: 'oc',
  }
  return map[dir] || LINK_DIR_AGENT[dir] || '??'
}
const APPS = { orca: 'Orca', herdr: 'herdr', t3: 'T3 Code', bb: 'bb', paseo: 'paseo', takt: 'takt' }
export const APP_DIRS = { Orca: ['.orca', 'Library/Application Support/orca'], 'T3 Code': ['.t3'], bb: ['.bb'], herdr: ['.herdr'], paseo: ['.paseo'] }
export const APP_STATES = ['installed', 'running-no-app', 'missing']

const normalizeAppName = name => String(name || '').toLowerCase().replace(/\.app$/i, '').replace(/\s+/g, '')
export const appKey = app => {
  const norm = normalizeAppName(app)
  for (const key in APPS) if (normalizeAppName(APPS[key]) === norm) return key
  return norm
}

// Any known companion app, or an app named by an /Applications/<Name>.app path in a hook command.
export function ownerOf(text) {
  const raw = String(text || '')
  const bundle = /\/Applications\/([^/]+?)\.app(?:\/|$|\s)/i.exec(raw)
  if (bundle) {
    const name = bundle[1].trim()
    const norm = normalizeAppName(name)
    const known = Object.values(APPS).find(app => normalizeAppName(app) === norm)
    return known || name
  }
  const low = raw.toLowerCase()
  for (const key in APPS) if (new RegExp(`(^|[^a-z])${key}([^a-z]|$)`).test(low)) return APPS[key]
  return null
}

// ---- universal skill origin detection (pure fs, no subprocess) ----
const cleanGitRemote = raw => {
  let u = String(raw || '').trim()
  if (!u) return null
  u = u.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, '$1') // strip userinfo from scheme://user:pass@host
  u = u.replace(/^[^/@:]+:[^/@]+@/, '') // strip user:pass@ from scp-like remotes
  return u.replace(/[?#].*$/, '') || null
}

function ancestorDirs(start, maxParents = 5) {
  const dirs = []
  let dir = start
  for (let i = 0; i <= maxParents; i++) {
    if (!dir || dir === HOME || dir === HOME_REAL || path.dirname(dir) === dir) break
    dirs.push(dir)
    dir = path.dirname(dir)
  }
  return dirs
}

function packageOrigin(dir) {
  const file = path.join(dir, 'package.json')
  if (!exists(file)) return null
  const pkg = readJson(file)
  if (!pkg || typeof pkg.name !== 'string' || !pkg.name.trim()) return null
  return { kind: 'package', ref: pkg.version ? `${pkg.name}@${pkg.version}` : pkg.name, record: tilde(file) }
}

function gitOriginOf(dir) {
  const dotGit = path.join(dir, '.git')
  let st
  try { st = fs.statSync(dotGit) } catch { return null }
  let gitDir = null
  try {
    if (st.isDirectory()) gitDir = dotGit
    else if (st.isFile()) {
      const link = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'))
      if (link) gitDir = path.resolve(dir, link[1].trim())
    }
  } catch { return null }
  if (!gitDir) return null
  let cfgFile = path.join(gitDir, 'config')
  if (!exists(cfgFile)) { // a linked worktree keeps its config in the common dir
    try {
      const common = fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim()
      if (common) cfgFile = path.join(path.resolve(gitDir, common), 'config')
    } catch {}
  }
  let text = ''
  try { text = fs.readFileSync(cfgFile, 'utf8') } catch { return null }
  const section = /\[remote\s+"origin"\]([\s\S]*?)(?=\r?\n\s*\[|$)/.exec(text)
  const url = section && /^\s*url\s*=\s*(.+?)\s*$/m.exec(section[1])
  if (!url) return null
  const ref = cleanGitRemote(url[1].replace(/^["']|["']$/g, ''))
  return ref ? { kind: 'git', ref, record: null } : null
}

const appBundleOrigin = real => {
  const m = /^\/Applications\/([^/]+)\.app(?:\/|$)/.exec(real)
  return m ? { kind: 'app-bundle', ref: `${m[1]}.app`, record: null } : null
}

/** Find where a skill really comes from: enclosing package, enclosing git remote, or app bundle. */
export function detectSkillOrigin(real) {
  for (const dir of ancestorDirs(real)) {
    const pkg = packageOrigin(dir)
    if (pkg) return pkg
    const git = gitOriginOf(dir)
    if (git) return git
    const bundle = appBundleOrigin(real)
    if (bundle) return bundle
  }
  return null
}

/** True when a real path lives inside one of the standard per-user skills folders. */
export function isInStandardSkillDir(real) {
  return skillDirs().some(({ path: base }) => {
    let root = base
    try { root = fs.realpathSync(base) } catch {}
    return real === root || real.startsWith(root + path.sep)
  })
}

// ---- skills ----
export function skillFrontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text.replace(/^\uFEFF/, ''))
  return match ? { block: match[0], lines: match[1].split(/\r?\n/) } : { block: '', lines: [] }
}

function frontmatter(file) {
  const { lines } = skillFrontmatter(fs.readFileSync(file, 'utf8'))
  const fields = {}
  for (const line of lines) { const kv = /^([A-Za-z_-]+):\s*(.*)/.exec(line); if (kv) fields[kv[1]] = kv[2] }
  return fields
}

// Same files as `find <root> -name SKILL.md -not -path '*/node_modules/*'`, without spawning find.
// Symlinks are not followed (except a SKILL.md link to a regular file), and unreadable trees end quietly.
function findSkillFiles(root) {
  const files = []
  let rootStat
  try { rootStat = fs.lstatSync(root) } catch { return files }
  if (!rootStat.isDirectory()) return files
  const stack = [{ path: root, dir: true }]
  while (stack.length) {
    const item = stack.pop()
    if (!item.dir) {
      try {
        if (fs.statSync(item.path).isFile() && !item.path.includes('/node_modules/')) files.push(item.path)
      } catch {}
      continue
    }
    let entries
    try { entries = fs.readdirSync(item.path, { withFileTypes: true }) } catch { continue }
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i]
      const p = path.join(item.path, entry.name)
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules') stack.push({ path: p, dir: true })
      } else if (entry.name === 'SKILL.md') {
        stack.push({ path: p, dir: false })
      }
    }
  }
  return files
}

// sha1 of every SKILL.md shipped by a plugin store or app bundle, to spot verbatim copies.
export function shippedIndex() {
  return cached('origin', 24, () => {
    const index = {}
    for (const root of [path.join(claudeConfigDir(HOME), 'plugins'), path.join(codexHome(HOME), 'plugins'), '/Applications/Orca.app']) {
      for (const file of findSkillFiles(root)) {
        try { index[sha1(file)] ||= { path: file } } catch {}
      }
    }
    return index
  })
}

/** Match the last valid [[skills.config]] rule by skill name or exact SKILL.md path. */
export function codexDisabled(sections) {
  const fromTilde = p => p.startsWith('~') ? home(p.slice(1)) : p
  const rules = sections.filter(s => s.name === 'skills.config').flatMap(({ lines }) => {
    const file = tomlGet(lines, 'path'), name = String(tomlGet(lines, 'name') ?? '').trim(), enabled = tomlBool(lines, 'enabled')
    if (enabled == null || !file === !name) return []
    return [{ enabled, ...(name ? { name } : { path: realOf(path.resolve(codexHome(HOME), fromTilde(String(file)))) }) }]
  })
  return (name, dir) => {
    if (!rules.length) return false
    const file = realOf(path.join(dir, 'SKILL.md'))
    return rules.findLast(r => (r.name ? r.name === name : r.path === file))?.enabled === false
  }
}

function skillIndex(disabledRows) {
  const disabled = disabledRows && codexDisabled(parseTomlSections(readText(path.join(codexHome(HOME), 'config.toml'))))
  const lock = readJson(home('.agents/.skill-lock.json')).skills || {}
  const shipped = shippedIndex()
  const sourceOf = (name, real) => {
    if (lock[name]) return { kind: 'skills-cli', ref: redactInline(lock[name].source), record: '~/.agents/.skill-lock.json', installedAt: (lock[name].installedAt || '').slice(0, 10) }
    const origin = detectSkillOrigin(real)
    if (origin) return origin
    const copy = shipped[sha1(path.join(real, 'SKILL.md'))]
    if (copy) return { kind: 'plugin-copy', ref: tilde(path.dirname(copy.path)), record: null }
    return isInStandardSkillDir(real) ? { kind: 'local', ref: null, record: null } : { kind: 'unknown', ref: null, record: null }
  }
  const byRealPath = new Map(), ownNames = new Map()
  for (const d of skillDirs()) for (const name of list(d.path)) {
    const p = path.join(d.path, name)
    if (!exists(path.join(p, 'SKILL.md'))) continue
    const real = fs.realpathSync(p)
    if (!byRealPath.has(real)) {
      const fm = frontmatter(path.join(real, 'SKILL.md')), userOnly = fm['disable-model-invocation'] === 'true'
      if (disabled) ownNames.set(real, fm.name || name)
      byRealPath.set(real, { name, path: tilde(real), source: sourceOf(name, real), created: day(fs.statSync(real).birthtimeMs), mode: userOnly ? 'user' : 'auto', links: [] })
    }
    if (disabled && (d.shared || d.codex)) {
      const row = byRealPath.get(real)
      if (disabled(ownNames.get(real), real)) disabledRows.add(row)
    }
    if (fs.lstatSync(p).isSymbolicLink()) byRealPath.get(real).links.push(tilde(p))
  }
  return [...byRealPath.values()]
}

// Invocation counts from Claude Code transcripts (the only agent whose transcripts are counted).
function usage() {
  return cached(usageCacheName(HOME), 24, () => {
    progress('counting transcripts (first run takes about a minute)…')
    const hits = run('grep', ['-rhoE', '--include=*.jsonl', '"name":"Skill","input":\\{"skill":"[^"]+"|<command-name>/[A-Za-z0-9:_-]+', path.join(claudeConfigDir(HOME), 'projects')])
    const counts = {}
    for (const line of hits.split('\n')) {
      const m = /"skill":"([^"]+)"|<command-name>\/(.+)/.exec(line)
      if (m) { const name = (m[1] || m[2]).split(':').pop(); counts[name] = (counts[name] || 0) + 1 }
    }
    return counts
  })
}

// ---- which skills each agent loads ----
const QUESTION = 'Do not call any tools. Output only a JSON object, no prose: {"skills":[names of every skill in your available skills list, exactly as listed]}'

// How to ask an agent for its skill list: { cmd, args }, or { cmd, reason } when it cannot be asked.
function askPlan(id) {
  if (id === 'claude-code') return { cmd: 'claude', args: ['-p', QUESTION, '--model', 'haiku'] }
  if (id === 'opencode') return { cmd: 'opencode', args: ['run', QUESTION] }
  if (id === 'antigravity') return { cmd: 'agy', args: ['-p', QUESTION] }
  if (id === 'pi') { // pi prints nothing parsable in -p mode unless a model is given
    const settingsFile = path.join(piAgentDir(HOME), 'settings.json')
    const settings = readJson(settingsFile)
    if (!settings.defaultModel) return { cmd: 'pi', reason: `no default model in ${tilde(settingsFile)}` }
    const model = settings.defaultProvider ? `${settings.defaultProvider}/${settings.defaultModel}` : settings.defaultModel
    return { cmd: 'pi', args: ['-p', '--no-session', '--model', model, QUESTION] }
  }
  return null
}

export function parseAnswer(stdout) {
  try { const names = JSON.parse(/\{[\s\S]*\}/.exec(stdout)[0]).skills; return Array.isArray(names) ? names : null } catch { return null }
}

function askAgents() { // launches each agent once; costs tokens
  const answers = {}
  for (const agent of AGENTS) {
    const plan = askPlan(agent.id)
    if (!plan || !onPath(plan.cmd)) continue
    if (plan.reason) { answers[agent.name] = { skills: null, reason: plan.reason }; continue }
    progress(`asking ${agent.id}…`)
    const r = spawnSync(plan.cmd, plan.args, { encoding: 'utf8', timeout: 170e3, cwd: os.tmpdir(), stdio: ['ignore', 'pipe', 'ignore'] })
    const names = parseAnswer(r.stdout || '')
    answers[agent.name] = names ? { at: day(Date.now()), skills: names } : { skills: null, reason: 'no parsable answer' }
  }
  fs.writeFileSync(path.join(CACHE, 'ask.json'), JSON.stringify(answers))
  return answers
}

export const safeCodexSkill = name => typeof name === 'string' && redactInline(name) === name

export function parseCodexSkills(stdout) {
  const text = stdout.replace(/\\n/g, '\n')
  return [...text.matchAll(/- ([A-Za-z0-9:_-]+): [^\n]*?\(file: r\d[^)]+\)/g)].map(m => m[1]).filter(safeCodexSkill)
}

const nativeFile = path.join(CACHE, 'codex-native.json')
const probes = new Map()
function probeCodex() {
  if (!onPath('codex')) return null
  const r = spawnSync('codex', ['debug', 'prompt-input', 'x'], {
    cwd: os.tmpdir(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 3000, killSignal: 'SIGKILL', maxBuffer: 1 << 24,
  })
  const text = r.status === 0 && !r.error ? r.stdout : ''
  const skills = parseCodexSkills(text)
  if (!skills.length) return { how: 'failed', reason: 'no parsable answer', skills: null }
  try { fs.writeFileSync(nativeFile, JSON.stringify({ checkedAt: Date.now(), skills })) } catch { /* still usable in this process */ }
  return { how: 'native', skills }
}

function codexNative(ask) {
  if (ask) {
    const key = JSON.stringify([os.homedir(), os.tmpdir(), process.env.CODEX_HOME, process.env.PATH])
    if (!probes.has(key)) probes.set(key, probeCodex())
    return probes.get(key)
  }
  // Match the TUI's 24-hour cache, including older entries without checkedAt.
  const stat = fs.statSync(nativeFile, { throwIfNoEntry: false })
  if (stat && Date.now() - stat.mtimeMs <= 24 * 3600e3) {
    const skills = readJson(nativeFile)?.skills
    if (Array.isArray(skills)) return { how: 'native', skills: skills.filter(safeCodexSkill) }
  }
  return null
}

// how: 'native' (read without a model) | 'asked' (the agent answered) | 'failed' | null (never asked)
function agentsLoaded(ask) {
  const answers = ask ? askAgents() : readJson(path.join(CACHE, 'ask.json'))
  return AGENTS.map(agent => {
    if (agent.id === 'codex') return { ...agent, how: null, skills: null, ...codexNative(ask) }
    const answer = answers[agent.name]
    if (!answer) return { ...agent, how: null, skills: null }
    if (Array.isArray(answer.skills)) return { ...agent, how: 'asked', at: answer.at, skills: answer.skills }
    return { ...agent, how: 'failed', reason: answer.reason || askPlan(agent.id)?.reason || 'no parsable answer', skills: null }
  })
}

const baseName = name => name.split(':').pop() // plugin skills are listed as plugin:skill

export function collectSkills({ ask = false } = {}) {
  const agents = agentsLoaded(ask), codex = agents.find(a => a.id === 'codex')
  const disabled = new Set(), index = skillIndex(codex.skills && disabled), counts = usage()
  if (disabled.size) {
    const on = new Set(index.filter(s => !disabled.has(s)).map(s => s.name))
    const off = new Set([...disabled].map(s => s.name))
    codex.skills = codex.skills.filter(n => on.has(baseName(n)) || !off.has(baseName(n)))
  }
  const rows = index.map(s => {
    const loaded = {}
    for (const a of agents) loaded[a.id] = a.skills ? a.skills.map(baseName).includes(s.name) : null
    if (disabled.has(s)) loaded.codex = false
    return { ...s, uses: counts[s.name] || 0, loaded }
  })
  const names = new Set(rows.map(r => r.name)), userOnly = new Set(rows.filter(r => r.mode === 'user').map(r => r.name))
  for (const a of agents) {
    if (!a.skills) continue
    const loaded = new Set(a.skills.map(baseName))
    a.total = a.skills.length
    a.leaked = [...loaded].filter(n => userOnly.has(n)).length // user-only skills the model can still see
    a.missing = [...names].filter(n => !userOnly.has(n) && !loaded.has(n)) // auto skills the agent does not load
    a.external = [...loaded].filter(n => !names.has(n)).length // loaded from somewhere other than the skill dirs
  }
  return { rows, agents }
}

export function collectSkill(name) {
  const { rows } = collectSkills()
  const row = rows.find(r => r.name === name)
  if (!row) return { row: null, similar: rows.filter(r => r.name.includes(name)).map(r => r.name).slice(0, 8) }
  return { row: { ...row, size: dirSize(row.path.replace('~', HOME)) } }
}

// ---- hooks ----
function hookRows() {
  const rows = []
  const add = (agent, file, raw) => {
    const what = redactInline(raw)
    rows.push({ agent, by: ownerOf(what), what: what.slice(0, 60), file: tilde(file) })
  }
  const claudeDir = claudeConfigDir(HOME)
  for (const file of [path.join(claudeDir, 'settings.json'), path.join(claudeDir, 'settings.local.json')]) {
    for (const [event, groups] of Object.entries(readJson(file).hooks || {})) for (const g of groups) for (const h of g.hooks || []) add('claude-code', file, `${event}: ${h.command || h.type}`)
  }
  const codexDir = codexHome(HOME)
  const codexFile = path.join(codexDir, 'hooks.json'), codex = readJson(codexFile)
  for (const [event, groups] of Object.entries(codex.hooks || codex)) if (Array.isArray(groups)) for (const g of groups) for (const h of g.hooks || []) add('codex', codexFile, `${event}: ${h.command || ''}`)
  for (const name of list(codexDir).filter(n => n.endsWith('.sh'))) add('codex', path.join(codexDir, name), name)
  const piExt = path.join(piAgentDir(HOME), 'extensions')
  for (const name of list(piExt)) add('pi', path.join(piExt, name), name)
  for (const name of list(home('.config/opencode/plugins'))) add('opencode', home('.config/opencode/plugins', name), name)
  return rows
}

// ---- apps that drive agents ----
function appRows({ sizes = true } = {}) {
  const installed = list('/Applications').join(' ').toLowerCase().replace(/ /g, ''), hooks = hookRows()
  const names = [...new Set([...Object.keys(APP_DIRS), ...hooks.map(h => h.by).filter(Boolean)])]
  return names.map(app => {
    const dirs = APP_DIRS[app] || []
    const key = appKey(app), found = dirs.filter(d => exists(home(d)))
    const wrote = hooks.filter(h => h.by === app)
    if (!found.length && !wrote.length) return null
    const running = run('pgrep', ['-f', `/\\.${key}/`]).trim() !== ''
    const state = installed.includes(key) ? 'installed' : running ? 'running-no-app' : 'missing'
    return { app, state, dirs: found.map(d => '~/' + d), size: sizes ? found.reduce((sum, d) => sum + dirSize(home(d)), 0) : null, hooks: wrote.length, wrote }
  }).filter(Boolean)
}

export const collectHooks = () => ({ rows: hookRows(), apps: appRows({ sizes: false }) })
export const collectApps = () => ({ rows: appRows() })

// ---- things nobody uses any more ----
export const SECRET_KEY = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i

export function collectUnused() {
  const skills = skillIndex(), counts = usage(), rows = []
  for (const s of skills) if (!counts[s.name]) rows.push({ kind: 'skill', name: s.name, source: s.source, path: s.path })
  for (const a of appRows()) if (a.state !== 'installed') rows.push({ kind: 'app', name: a.app, state: a.state, dirs: a.dirs, size: a.size, hooks: a.hooks })
  const claudeSettingsFile = path.join(claudeConfigDir(HOME), 'settings.json')
  const settings = readJson(claudeSettingsFile)
  for (const [plugin, enabled] of Object.entries(settings.enabledPlugins || {})) if (!enabled) rows.push({ kind: 'plugin', name: plugin, agent: 'claude-code' })
  const codexConfigFile = path.join(codexHome(HOME), 'config.toml')
  const codexConfig = exists(codexConfigFile) ? fs.readFileSync(codexConfigFile, 'utf8') : ''
  const projects = [...codexConfig.matchAll(/^\[projects\."([^"]+)"\]/gm)].map(m => m[1])
  for (const p of projects) if (!exists(p)) rows.push({ kind: 'project', name: tilde(p), agent: 'codex' })
  // Names only: the values are never read out of the settings object.
  for (const key of Object.keys(settings.env || {})) if (SECRET_KEY.test(key)) rows.push({ kind: 'secret', name: key, file: tilde(claudeSettingsFile) })
  return { rows, totals: { skills: skills.length, projects: projects.length, pluginStoreSize: dirSize(path.join(claudeConfigDir(HOME), 'plugins')) } }
}

export function collectAll() {
  const { rows: skills, agents } = collectSkills()
  return { skills, agents, hooks: hookRows(), apps: appRows(), unused: collectUnused(), usage: usage() }
}
