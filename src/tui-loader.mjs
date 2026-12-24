// Collect layer for the TUI, in two phases so the first frame never waits for a subprocess.
// Read-only: writes nothing but the Codex answer under os.tmpdir(). Data only: all wording lives in tui-copy.mjs.
// Secret values are never returned: only the names of the keys that hold them.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { AGENTS, tilde, APP_DIRS, ownerOf, appKey, detectSkillOrigin, isInStandardSkillDir, repoRoots } from './collect.mjs'
import { collectBloat } from './collect-extra.mjs'
import { redactInline } from './redact.mjs'

const execFileAsync = promisify(execFile)
// Browsing must not touch a repository: no index refresh, no fsmonitor daemon.
const GIT_ENV = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' }
const git = (dir, args, timeout) => execFileAsync('git', ['-c', 'core.fsmonitor=false', '-C', dir, ...args], { timeout, env: GIT_ENV, maxBuffer: 1 << 24 })
const cacheFile = name => path.join(os.tmpdir(), 'mamemop-cache', `${name}.json`)
const HOME = os.homedir()
const home = (...parts) => path.join(HOME, ...parts)
const fromTilde = p => p.startsWith('~') ? path.join(HOME, p.slice(1)) : p
const exists = p => { try { return fs.existsSync(p) } catch { return false } }
const statSafe = p => { try { return fs.statSync(p) } catch { return null } }
const lstatSafe = p => { try { return fs.lstatSync(p) } catch { return null } }
const list = dir => { try { return fs.readdirSync(dir).filter(n => n !== '.DS_Store').sort() } catch { return [] } }
const readText = file => { try { return fs.readFileSync(file, 'utf8') } catch { return '' } }
const readJson = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null } }

const SKILL_DIRS = ['.agents/skills', '.claude/skills', '.codex/skills', '.pi/agent/skills', '.config/opencode/skills', '.gemini/skills', '.gemini/config/skills']
// Where each tool looks for skills, under HOME and under a project folder. Several tools read the shared folder themselves.
export const TOOL_SKILL_DIRS = {
  'claude-code': ['.claude/skills'],
  codex: ['.agents/skills', '.codex/skills'],
  pi: ['.agents/skills', '.pi/agent/skills'],
  opencode: ['.agents/skills', '.claude/skills', '.config/opencode/skills'],
  antigravity: ['.gemini/skills', '.gemini/config/skills'],
}
const REPO_SKILL_DIRS = ['.claude/skills', '.agents/skills', '.codex/skills', '.gemini/skills']
const REPO_FILES = [
  ['CLAUDE.md', 'claude-code'], ['.claude/CLAUDE.md', 'claude-code'], ['.claude/settings.json', 'claude-code'], ['.claude/settings.local.json', 'claude-code'], ['.mcp.json', 'claude-code'],
  ['AGENTS.md', 'shared'], ['.codex/AGENTS.md', 'codex'], ['.codex/config.toml', 'codex'], ['GEMINI.md', 'antigravity'],
]
const THROWAWAY = new Set(['test', 'tests', 'playground', 'toy'])
const SECRET_KEY_RE = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i

function parseFrontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
  const fields = {}
  if (!m) return fields
  const lines = m[1].split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(lines[i])
    if (!kv) continue
    let val = kv[2].trim()
    if (/^[|>][+-]?\d*$/.test(val)) val = '' // block scalar: the text is on the indented lines below
    while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) val += (val ? ' ' : '') + lines[++i].trim()
    fields[kv[1]] = val.replace(/^(["'])([\s\S]*)\1$/, '$2')
  }
  return fields
}

function parseTomlSections(text) {
  const sections = []
  let current = null
  for (const line of String(text || '').split(/\r?\n/)) {
    const head = /^\s*\[([^\[\]]+)\]\s*(?:#.*)?$/.exec(line)
    if (head) { current = { name: head[1].trim(), lines: [] }; sections.push(current) }
    else if (current) current.lines.push(line)
  }
  return sections
}

function tomlVal(lines, key) {
  for (const line of lines) {
    const m = new RegExp(`^\\s*${key}\\s*=\\s*(.*)$`).exec(line)
    if (!m) continue
    const raw = m[1].trim()
    if (raw.startsWith('"') && raw.indexOf('"', 1) > 0) return raw.slice(1, raw.indexOf('"', 1))
    if (raw.startsWith("'") && raw.indexOf("'", 1) > 0) return raw.slice(1, raw.indexOf("'", 1))
    return raw.split(/\s+#/)[0].trim()
  }
  return null
}

function tomlKeyNames(lines) {
  const keys = []
  for (const line of lines) {
    const m = /^\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))\s*=/.exec(line)
    if (m) keys.push(m[1] || m[2] || m[3])
  }
  return keys
}

// { value, at } of an answer saved less than 24 hours ago, or null.
function loadWarmCache(name) {
  const st = statSafe(cacheFile(name))
  if (!st || Date.now() - st.mtimeMs > 24 * 3600e3) return null
  const value = readJson(cacheFile(name))
  return value && { value, at: st.mtimeMs }
}

// Ids name the thing itself, not its place in the list: after a change the same id must never mean something else.
function withIds(list, idOf) {
  const seen = new Map()
  for (const x of list) {
    const id = idOf(x), n = (seen.get(id) || 0) + 1
    seen.set(id, n)
    x.id = n > 1 ? `${id}#${n}` : id
  }
}

const realOf = p => { try { return fs.realpathSync(p) } catch { return p } }

/** The Git project around `cwd`, or `cwd` itself. A linked worktree belongs to the project of its main folder. */
function findProject(cwd) {
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    const dotGit = path.join(dir, '.git')
    if (exists(dotGit)) {
      let main = dir
      const link = /^gitdir:\s*(.+)$/m.exec(statSafe(dotGit)?.isFile() ? readText(dotGit) : '')
      if (link) {
        const gitDir = path.resolve(dir, link[1].trim()), common = readText(path.join(gitDir, 'commondir')).trim()
        if (common && path.basename(path.resolve(gitDir, common)) === '.git') main = path.dirname(path.resolve(gitDir, common))
      }
      return { root: dir, mainReal: realOf(main), name: path.basename(main), inRepo: true }
    }
    if (path.dirname(dir) === dir) return { root: cwd, mainReal: realOf(cwd), name: path.basename(cwd) || cwd, inRepo: false }
  }
}

// Claude Code's own list of servers. Only these fields leave this function: never arguments, headers or values.
const claudeServers = (servers, file, scope, off = []) => Object.entries(servers && typeof servers === 'object' ? servers : {}).filter(([, v]) => v && typeof v === 'object').map(([name, v]) => ({
  agent: 'claude-code',
  name,
  scope,
  transport: v.url ? 'http' : v.command ? 'stdio' : 'unknown',
  target: redactInline(v.url || v.command || ''),
  enabled: v.disabled !== true && !off.includes(name),
  envKeys: Object.keys(v.env && typeof v.env === 'object' ? v.env : {}),
  file,
}))

function codexServers(sections, file, scope) {
  const found = new Map()
  for (const sec of sections) {
    const m = /^mcp_servers\.([^\s.]+)(?:\.(.+))?$/.exec(sec.name)
    if (!m) continue
    const name = m[1].replace(/^["']|["']$/g, '')
    if (!found.has(name)) found.set(name, { lines: [], envKeys: [] })
    if (m[2] === 'env') found.get(name).envKeys.push(...tomlKeyNames(sec.lines))
    else if (!m[2]) found.get(name).lines = sec.lines
  }
  return [...found].map(([name, s]) => {
    const url = tomlVal(s.lines, 'url'), cmd = tomlVal(s.lines, 'command')
    return { agent: 'codex', name, scope, transport: url ? 'http' : cmd ? 'stdio' : 'unknown', target: redactInline(url || cmd || ''), enabled: tomlVal(s.lines, 'enabled') !== 'false', envKeys: [...new Set(s.envKeys)], file }
  })
}

/** Phase 1: a synchronous snapshot from file reads alone. No subprocess. Items are tagged scope 'global' or 'repo'. */
export function loadPhase1({ cwd = process.cwd() } = {}) {
  const found = findProject(cwd)
  const project = { ...found, path: tilde(found.root) }
  const repo = (...parts) => path.join(project.root, ...parts)
  // Started in the home folder, a "project" file can be the same file as a global one: then it is global.
  const globalReal = new Set(['.claude/settings.json', '.claude/settings.local.json', '.claude/CLAUDE.md', '.codex/config.toml', '.codex/AGENTS.md'].map(f => realOf(home(f))))
  const isRepoFile = rel => !!statSafe(repo(rel))?.isFile() && !globalReal.has(realOf(repo(rel)))
  const repoClaude = ['.claude/settings.json', '.claude/settings.local.json'].filter(isRepoFile).map(rel => ({ file: repo(rel), doc: readJson(repo(rel)) || {} }))
  // The only two parts of this file that are ever kept. It also holds account data.
  const { skillUsage, mcpServers: claudeUserServers } = readJson(home('.claude.json')) || {}
  const claudeSettings = readJson(home('.claude/settings.json')) || {}
  const claudeLocal = readJson(home('.claude/settings.local.json')) || {}
  const codexTomlText = readText(home('.codex/config.toml'))
  const codexSections = parseTomlSections(codexTomlText)
  const lock = (readJson(home('.agents/.skill-lock.json')) || {}).skills || {}
  const usageCache = loadWarmCache('usage')?.value
  const askCache = loadWarmCache('ask')?.value || {}
  const used = new Map() // the same skill can be recorded as "name" and "package:name"
  for (const [full, u] of Object.entries(skillUsage || {})) {
    if (!(u?.usageCount > 0)) continue
    const name = full.split(':').pop(), sum = used.get(name) || { uses: 0, lastUsedAt: null }
    used.set(name, { uses: sum.uses + u.usageCount, lastUsedAt: Math.max(sum.lastUsedAt || 0, Number(u.lastUsedAt) || 0) || null })
  }

  // 1. Skills (fs-only)
  const byReal = new Map()
  const brokenLinks = []
  const visited = new Set()
  const skillDirs = [...SKILL_DIRS.map(dir => ({ dir, at: home(dir), scope: 'global' })), ...REPO_SKILL_DIRS.map(dir => ({ dir, at: repo(dir), scope: 'repo' }))]
  for (const { dir, at, scope } of skillDirs) {
    if (scope === 'repo' && visited.has(realOf(at))) continue
    visited.add(realOf(at))
    for (const name of list(at)) {
      const p = path.join(at, name)
      const lst = lstatSafe(p)
      if (lst?.isSymbolicLink() && !exists(p)) {
        let tgt = ''
        try { tgt = fs.readlinkSync(p) } catch {}
        brokenLinks.push({ path: tilde(p), target: tilde(tgt), name, scope })
        continue
      }
      const md = path.join(p, 'SKILL.md')
      if (!exists(md)) continue
      const real = fs.realpathSync(p)
      if (!byReal.has(real)) {
        const text = readText(md)
        const fm = parseFrontmatter(text)
        const mode = fm['disable-model-invocation'] === 'true' ? 'user' : 'auto'
        let source = { kind: 'unknown', ref: null, record: null }
        if (scope !== 'repo' && lock[name]) source = { kind: 'skills-cli', ref: lock[name].source, record: '~/.agents/.skill-lock.json', installedAt: (lock[name].installedAt || '').slice(0, 10) }
        else {
          const origin = detectSkillOrigin(real)
          if (origin) source = origin
          else if (isInStandardSkillDir(real)) source = { kind: 'local', ref: null, record: null }
        }
        const st = statSafe(real)
        byReal.set(real, {
          name,
          scope,
          inProject: null, // or { linked, disabledIn }: the same two facts inside this project, kept apart because a global skill can be linked there too
          path: tilde(real),
          skillFile: tilde(path.join(real, 'SKILL.md')),
          description: redactInline(fm.description || ''),
          source,
          created: st ? new Date(st.birthtimeMs).toISOString().slice(0, 10) : '-',
          mode,
          uses: used.get(name)?.uses ?? (usageCache ? (usageCache[name] || 0) : skillUsage ? 0 : null),
          lastUsedAt: used.get(name)?.lastUsedAt ?? null,
          loaded: {}, // asked and answered; null = never asked
          linked: {}, // found in a folder this tool reads
          disabledIn: {},
          shared: false,
        })
      }
      const skill = byReal.get(real)
      const place = scope === 'repo' ? skill.inProject ||= { linked: {}, disabledIn: {} } : skill
      if (scope === 'global' && dir === '.agents/skills') skill.shared = true
      for (const tool in TOOL_SKILL_DIRS) if (TOOL_SKILL_DIRS[tool].includes(dir)) place.linked[tool] = true
    }
  }
  const skills = [...byReal.values()].sort((a, b) => a.name.localeCompare(b.name))
  const globalOff = claudeSettings.skillOverrides || {}, repoOff = Object.assign({}, globalOff, ...repoClaude.map(c => c.doc.skillOverrides))
  for (const s of skills) {
    for (const [place, off] of [[s, globalOff], [s.inProject, repoOff]]) {
      if (!place) continue
      for (const a of AGENTS) place.linked[a.id] ||= false
      if ([false, 'off'].includes(off[s.name])) place.disabledIn['claude-code'] = true
    }
    if (s.scope === 'repo') Object.assign(s, s.inProject) // it exists nowhere else
  }
  const missingClaudeSkills = skills.filter(s => s.shared && !s.linked['claude-code'] && !s.disabledIn['claude-code'])

  // Agents initial visibility from ask cache (codex fills in Phase 2)
  const agents = AGENTS.map(a => {
    const ans = askCache[a.name]
    if (ans && Array.isArray(ans.skills)) {
      const set = new Set(ans.skills.map(n => n.split(':').pop()))
      for (const s of skills) s.loaded[a.id] = s.scope === 'repo' ? null : set.has(s.name) // tools were asked outside this project
      return { ...a, checked: true, skills: ans.skills, total: ans.skills.length, manualLoaded: skills.filter(s => s.mode === 'user' && s.loaded[a.id]).length }
    }
    for (const s of skills) s.loaded[a.id] = null
    return { ...a, checked: false, skills: null, total: null, manualLoaded: null }
  })

  // 2. Hooks (fs-only)
  const hooks = []
  const scriptName = text => { // the script that does the work, not the launcher or its Windows twin
    const names = [...text.matchAll(/[\w.-]+\.(?:sh|js|ts|mjs|cjs|py|cmd|ps1|exe)\b/g)].map(m => m[0])
    return names.find(n => /\.(?:sh|js|ts|mjs|cjs|py)$/.test(n)) || names[0] || text.replace(/^\w+: /, '').trim().split(/\s+/)[0]
  }
  const addHook = (agent, file, event, rawWhat, scope = 'global') => {
    const safeWhat = redactInline(rawWhat)
    hooks.push({
      scope,
      agent,
      event,
      by: ownerOf(`${event}: ${rawWhat}`),
      script: scriptName(safeWhat),
      file: tilde(file),
    })
  }
  for (const [file, doc, scope] of [[home('.claude/settings.json'), claudeSettings], [home('.claude/settings.local.json'), claudeLocal], ...repoClaude.map(c => [c.file, c.doc, 'repo'])]) {
    for (const [event, groups] of Object.entries(doc.hooks || {})) {
      for (const g of groups || []) for (const h of g.hooks || []) addHook('claude-code', file, event, `${event}: ${h.command || h.type}`, scope)
    }
  }
  const codexHooksFile = home('.codex/hooks.json')
  const codexHooksText = readText(codexHooksFile)
  const codexHooksDoc = readJson(codexHooksFile) || {}
  for (const [event, groups] of Object.entries(codexHooksDoc.hooks || codexHooksDoc)) {
    if (!Array.isArray(groups)) continue
    for (const g of groups) for (const h of g.hooks || []) addHook('codex', codexHooksFile, event, `${event}: ${h.command || ''}`)
  }
  for (const name of list(home('.codex')).filter(n => n.endsWith('.sh'))) addHook('codex', home('.codex', name), 'script', name)
  for (const name of list(home('.pi/agent/extensions'))) addHook('pi', home('.pi/agent/extensions', name), 'extension', name)
  for (const name of list(home('.config/opencode/plugins'))) addHook('opencode', home('.config/opencode/plugins', name), 'plugin', name)

  withIds(hooks, h => `${h.agent}:${h.event}:${h.script}:${h.file}`)
  for (const h of hooks) h.unused = h.event === 'script' && !codexHooksText.includes(h.script) && !codexTomlText.includes(h.script)

  // 3. Apps (fs-only; running state fills in Phase 2)
  const installedApps = list('/Applications').join(' ').toLowerCase().replace(/ /g, '')
  const appNames = [...new Set([...Object.keys(APP_DIRS), ...hooks.map(h => h.by).filter(Boolean)])]
  const apps = appNames.map(app => {
    const dirs = APP_DIRS[app] || []
    const key = appKey(app)
    const found = dirs.filter(d => exists(home(d)))
    const wrote = hooks.filter(h => h.by === app)
    if (!found.length && !wrote.length) return null
    const isInstalled = installedApps.includes(key)
    return {
      app,
      key,
      state: isInstalled ? 'installed' : 'checking',
      dirs: found.map(d => '~/' + d),
      hooks: wrote.length,
      wrote,
    }
  }).filter(Boolean)

  // 4. Plugins (fs-only)
  const plugins = []
  const enabledMap = claudeSettings.enabledPlugins || {}
  const installedDoc = readJson(home('.claude/plugins/installed_plugins.json')) || {}
  const installedMap = installedDoc.plugins || {}
  const seenClaude = new Set()
  for (const [full, rawEntries] of Object.entries(installedMap)) {
    seenClaude.add(full)
    const at = full.lastIndexOf('@')
    const name = at > 0 ? full.slice(0, at) : full
    const marketplace = at > 0 ? full.slice(at + 1) : null
    const entries = Array.isArray(rawEntries) ? rawEntries : [rawEntries]
    for (const e of entries) {
      if (!e || typeof e !== 'object') continue
      plugins.push({ agent: 'claude-code', name, marketplace, enabled: enabledMap[full] === true, version: e.version || null, project: e.projectPath ? tilde(e.projectPath) : null, installed: true, configFile: '~/.claude/settings.json' })
    }
  }
  for (const [full, enabled] of Object.entries(enabledMap)) {
    if (seenClaude.has(full)) continue
    const at = full.lastIndexOf('@')
    plugins.push({ agent: 'claude-code', name: at > 0 ? full.slice(0, at) : full, marketplace: at > 0 ? full.slice(at + 1) : null, enabled: enabled === true, version: null, configFile: '~/.claude/settings.json' })
  }
  for (const sec of codexSections) {
    const m = /^plugins\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))$/.exec(sec.name)
    if (!m) continue
    const full = m[1] || m[2] || m[3]
    const at = full.lastIndexOf('@')
    plugins.push({ agent: 'codex', name: at > 0 ? full.slice(0, at) : full, marketplace: at > 0 ? full.slice(at + 1) : null, enabled: tomlVal(sec.lines, 'enabled') === 'true', version: null, configFile: '~/.codex/config.toml' })
  }
  for (const name of list(home('.pi/agent/extensions'))) plugins.push({ agent: 'pi', name, marketplace: null, enabled: true, version: null, configFile: `~/.pi/agent/extensions/${name}` })
  for (const name of list(home('.config/opencode/plugins'))) plugins.push({ agent: 'opencode', name, marketplace: null, enabled: true, version: null, configFile: `~/.config/opencode/plugins/${name}` })

  for (const { file, doc } of repoClaude) for (const [full, enabled] of Object.entries(doc.enabledPlugins || {})) {
    const at = full.lastIndexOf('@')
    plugins.push({ agent: 'claude-code', name: at > 0 ? full.slice(0, at) : full, marketplace: at > 0 ? full.slice(at + 1) : null, enabled: enabled === true, version: null, configFile: tilde(file), scope: 'repo' })
  }
  for (const p of plugins) p.scope ||= p.project && p.project === project.path ? 'repo' : 'global'
  withIds(plugins, p => `${p.agent}:${p.name}@${p.marketplace || ''}:${p.project || p.configFile}`)

  // 5. MCP (fs-only)
  const repoCodex = isRepoFile('.codex/config.toml') ? parseTomlSections(readText(repo('.codex/config.toml'))) : []
  const offHere = repoClaude.flatMap(c => Array.isArray(c.doc.disabledMcpjsonServers) ? c.doc.disabledMcpjsonServers : [])
  const mcp = [
    ...codexServers(codexSections, '~/.codex/config.toml', 'global'),
    ...claudeServers(claudeUserServers, '~/.claude.json', 'global'),
    ...claudeServers(claudeSettings.mcpServers, '~/.claude/settings.json', 'global'),
    ...claudeServers((readJson(repo('.mcp.json')) || {}).mcpServers, tilde(repo('.mcp.json')), 'repo', offHere),
    ...repoClaude.flatMap(c => claudeServers(c.doc.mcpServers, tilde(c.file), 'repo')),
    ...codexServers(repoCodex, tilde(repo('.codex/config.toml')), 'repo'),
  ]
  for (const m of mcp) m.id = `${m.file}#${m.name}`

  // 6. Folders Codex remembers that are gone (fs-only)
  const codexProjectPaths = [...codexTomlText.matchAll(/^\[projects\."([^"]+)"\]/gm)].map(m => m[1])
  const deadProjects = codexProjectPaths.filter(p => !exists(p)).map(tilde)

  // 7. Config files
  const configFiles = [
    { path: '~/.claude/settings.json', agent: 'claude-code' },
    { path: '~/.claude/settings.local.json', agent: 'claude-code' },
    { path: '~/.codex/config.toml', agent: 'codex' },
    { path: '~/.codex/hooks.json', agent: 'codex' },
    ...list(home('.codex')).filter(n => n.endsWith('.sh')).map(n => ({ path: `~/.codex/${n}`, agent: 'codex' })),
    { path: '~/.agents/.skill-lock.json', agent: 'shared' },
    { path: '~/.claude/CLAUDE.md', agent: 'claude-code' },
    { path: '~/.codex/AGENTS.md', agent: 'codex' },
    { path: '~/.gemini/GEMINI.md', agent: 'antigravity' },
  ].filter(f => exists(fromTilde(f.path))).map(f => ({ ...f, scope: 'global' }))
  configFiles.push(...REPO_FILES.filter(([rel]) => isRepoFile(rel)).map(([rel, agent]) => ({ path: tilde(repo(rel)), agent, scope: 'repo' })))

  const secretKeys = [{ file: '~/.claude/settings.json', doc: claudeSettings, scope: 'global' }, ...repoClaude.map(c => ({ file: tilde(c.file), doc: c.doc, scope: 'repo' }))]
    .flatMap(({ file, doc, scope }) => Object.keys(doc.env || {}).filter(k => SECRET_KEY_RE.test(k)).map(key => ({ key, file, scope })))

  const state = {
    loading: { apps: true, worktrees: true, codex: false, memory: true },
    memory: null, // { global, repo } from measureMemory(); null = not measured (yet)
    codexCheckedAt: null,
    project,
    skills,
    missingClaudeSkills,
    agents,
    hooks,
    apps,
    plugins,
    mcp,
    worktrees: [],
    deadProjects,
    codexProjectCount: codexProjectPaths.length,
    brokenLinks,
    secretKeys,
    configFiles,
  }
  const saved = loadWarmCache('codex-native')
  if (Array.isArray(saved?.value.skills)) applyCodex(state, saved.value.skills, saved.value.checkedAt || saved.at)
  return state
}

function applyCodex(state, names, checkedAt) {
  const loaded = new Set(names.map(n => String(n).split(':').pop()))
  const codex = state.agents.find(a => a.id === 'codex')
  for (const s of state.skills) s.loaded.codex = s.scope === 'repo' ? null : loaded.has(s.name)
  Object.assign(codex, { checked: true, skills: names, total: names.length, manualLoaded: state.skills.filter(s => s.mode === 'user' && s.loaded.codex).length })
  state.codexCheckedAt = checkedAt || null
}

/**
 * What chats start with, per scope, biggest first: [{ kind: 'skill'|'instruction', path, name, scope, bytes, confirmed, tools }].
 * Sizes are those of `mamemop bloat`, but an item counts once here, however many tools load it. A skill is confirmed when
 * a tool said it loads it. One that is only linked counts too, unless it is manual-only, since a tool may well load it.
 * `tools` holds the same answer for each tool that reads the item: { [tool id]: confirmed }.
 * MCP servers have no known size, so they are not in here.
 */
export function measureMemory(state) {
  const measure = whole => {
    const skills = state.skills.filter(k => whole || k.inProject).map(k => (whole ? k : { ...k, ...k.inProject, loaded: {} })) // tools were asked outside this project
    const mayLoad = (k, tool) => k.loaded[tool] ?? !!(k.linked[tool] && !k.disabledIn[tool] && k.mode === 'auto')
    const { rows } = collectBloat({
      root: state.project.root,
      mcp: { totals: { byAgent: {} } },
      skills: { agents: state.agents.map(a => ({ id: a.id, skills: [] })), rows: skills.map(k => ({ ...k, loaded: Object.fromEntries(state.agents.map(a => [a.id, mayLoad(k, a.id)])) })) },
    })
    const byPath = new Map(skills.map(k => [k.path, k])), found = new Map()
    for (const { kind, agent, path, name, bytes } of rows) {
      const skill = kind === 'skill' ? byPath.get(path) : null, scope = skill ? skill.scope : state.configFiles.find(f => f.path === path)?.scope
      if (!(bytes > 0) || !(whole || skill || scope === 'repo')) continue
      if (!found.has(path)) found.set(path, { kind, path, name, scope, bytes, confirmed: false, tools: {} })
      const item = found.get(path)
      item.tools[agent] = !skill || skill.loaded[agent] === true
      item.confirmed ||= item.tools[agent]
    }
    return [...found.values()].sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name))
  }
  return { global: measure(true), repo: measure(false) }
}

/**
 * Phase 2: fills in `state` in the background and calls onUpdate() after each step. Returns a function that silences it.
 * runCodex starts Codex, so pass it only when the user asked.
 */
export function startPhase2(state, onUpdate, { runCodex = false } = {}) {
  let cancelled = false
  const emit = () => { if (!cancelled) onUpdate() }
  const measure = () => { try { state.memory = measureMemory(state) } catch { state.memory = null } }

  setImmediate(() => { // file reads only, but not before the first frame is out
    if (cancelled) return
    measure()
    state.loading.memory = false
    emit()
  })

  // Is an app that is not installed still running?
  ;(async () => {
    await Promise.all(state.apps.map(async app => {
      if (app.state === 'installed') return
      try {
        const { stdout } = await execFileAsync('pgrep', ['-f', `/\\.${app.key}/`], { timeout: 2000 })
        app.state = stdout.trim() ? 'running-no-app' : 'missing'
      } catch {
        app.state = 'missing'
      }
    }))
    state.loading.apps = false
    emit()
  })()

  // Worktrees, then what each one holds that is not online. Local Git data only: nothing here contacts a server.
  ;(async () => {
    const SKIP = new Set(['node_modules', '.git', 'Library', '.Trash'])
    const candidates = []
    const visit = (dir, depth) => {
      let entries = []
      try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
      for (const e of entries) {
        if (!e.isDirectory() || SKIP.has(e.name)) continue
        const p = path.join(dir, e.name)
        if (exists(path.join(p, '.git'))) candidates.push(p)
        if (depth < 2) visit(p, depth + 1)
      }
    }
    for (const r of repoRoots()) visit(r, 1)
    if (state.project.inRepo) candidates.push(state.project.root)
    const codexToml = readText(home('.codex/config.toml'))
    for (const m of codexToml.matchAll(/^\[projects\."([^"]+)"\]/gm)) if (exists(m[1])) candidates.push(m[1])

    const claudeDoc = readJson(home('.claude.json'))
    const claudeProjects = claudeDoc && claudeDoc.projects && typeof claudeDoc.projects === 'object' && !Array.isArray(claudeDoc.projects) ? Object.keys(claudeDoc.projects) : []
    for (const p of claudeProjects) if (exists(p)) candidates.push(p)

    const repos = new Map()
    await Promise.all(candidates.map(async c => {
      try {
        const { stdout } = await git(c, ['rev-parse', '--git-common-dir'], 2000)
        const raw = stdout.trim()
        if (!raw) return
        const common = fs.realpathSync(path.resolve(c, raw))
        if (!repos.has(common)) repos.set(common, c)
      } catch {}
    }))

    const rows = [], heads = new Map() // heads: every commit checked out somewhere in a repository
    await Promise.all([...repos.values()].map(async probe => {
      try {
        const { stdout } = await git(probe, ['worktree', 'list', '--porcelain'], 3000)
        let cur = null
        const entries = []
        const flush = () => { if (cur?.path) entries.push(cur) }
        for (const line of stdout.split('\n')) {
          if (!line.trim()) { flush(); cur = null; continue }
          const sp = line.indexOf(' ')
          const k = sp < 0 ? line : line.slice(0, sp)
          const v = sp < 0 ? '' : line.slice(sp + 1)
          if (k === 'worktree') { flush(); cur = { path: v } }
          else if (cur && k === 'branch') cur.branch = v.replace(/^refs\/heads\//, '')
          else if (cur && k === 'HEAD') cur.head = v
          else if (cur && k === 'detached') cur.detached = true
        }
        flush()
        if (!entries.length) return
        const mainPath = entries[0].path
        const isCurrentRepo = state.project.inRepo && realOf(mainPath) === state.project.mainReal
        let hasRemote = null
        try { hasRemote = !!(await git(probe, ['remote'], 3000)).stdout.trim() } catch {}
        heads.set(tilde(mainPath), entries.map(e => e.head).filter(h => h && !/^0+$/.test(h)))
        entries.forEach((e, idx) => {
          rows.push({
            repo: path.basename(mainPath),
            repoPath: tilde(mainPath),
            path: tilde(e.path),
            absPath: e.path,
            exists: exists(e.path),
            branch: e.branch || (e.detached ? `(${(e.head || '').slice(0, 7)})` : '-'),
            isMain: idx === 0,
            isCurrentRepo,
            throwaway: path.basename(mainPath).toLowerCase().split(/[^a-z]+/).some(w => THROWAWAY.has(w)),
            unborn: /^0+$/.test(e.head || ''), // no commit yet
            hasRemote,
            // null = not known (yet). commits: unsent ones, or all of them when there is no remote. otherCommits: how many are on branches not open anywhere.
            changedFiles: null,
            commits: null,
            otherCommits: 0,
            lastTouchedMs: null,
            onlyHere: false,
          })
        })
      } catch {}
    }))
    rows.sort((a, b) => a.repo.localeCompare(b.repo) || (a.isMain ? -1 : 1) || a.path.localeCompare(b.path))
    if (!state.worktrees.length) { state.worktrees = rows; emit() } // on refresh keep the old rows until counts are in

    await Promise.all(rows.map(async r => {
      if (!r.exists) return
      const count = async args => Number((await git(r.absPath, ['rev-list', '--count', ...args], 5000)).stdout.trim())
      await Promise.all([
        (async () => { const { stdout } = await git(r.absPath, ['status', '--porcelain'], 5000); r.changedFiles = stdout.trim() ? stdout.trim().split('\n').length : 0 })(),
        (async () => {
          if (r.hasRemote == null) return
          let own = 0
          if (!r.unborn && !r.hasRemote) own = await count(['HEAD'])
          else if (!r.unborn) {
            // A branch can follow another local branch, which says nothing about being online.
            const upstream = await git(r.absPath, ['rev-parse', '--symbolic-full-name', '@{u}'], 3000).then(o => o.stdout.trim(), () => '')
            own = await count(upstream.startsWith('refs/remotes/') ? ['@{u}..HEAD'] : ['HEAD', '--not', '--remotes'])
          }
          // Branches not open in any folder have no row of their own: the main folder answers for them.
          const other = r.isMain ? await count(['--branches', '--not', '--remotes', ...heads.get(r.repoPath)]) : 0
          Object.assign(r, { commits: own + other, otherCommits: other })
        })(),
        (async () => {
          const dotGit = path.join(r.absPath, '.git'), link = statSafe(dotGit)?.isFile() && /^gitdir:\s*(.+)$/m.exec(readText(dotGit))
          const index = statSafe(path.join(link ? path.resolve(r.absPath, link[1].trim()) : dotGit, 'index'))?.mtimeMs || 0
          const commit = r.unborn ? 0 : Number((await git(r.absPath, ['log', '-1', '--format=%ct'], 3000)).stdout.trim()) * 1000
          r.lastTouchedMs = Math.max(index, commit) || null
        })(),
      ].map(p => p.catch(() => {}))) // whatever fails stays null, and is never shown as safe
      r.onlyHere = r.changedFiles > 0 || r.commits > 0
    }))
    state.worktrees = rows
    state.loading.worktrees = false
    emit()
  })()

  // Codex: explicit refresh only. The command makes Codex rewrite its own ~/.codex/models_cache.json.
  if (runCodex) {
    state.loading.codex = true
    ;(async () => {
      try {
        const { stdout } = await execFileAsync('codex', ['debug', 'prompt-input', 'x'], { cwd: os.tmpdir(), timeout: 15000, maxBuffer: 1 << 24 })
        const names = [...stdout.replace(/\\n/g, '\n').matchAll(/- ([A-Za-z0-9:_-]+): [^\n]*?\(file: r\d[^)]+\)/g)].map(m => m[1])
        if (!names.length) throw new Error('no skills in output')
        const checkedAt = Date.now()
        applyCodex(state, names, checkedAt)
        measure() // which skills Codex loads is known now
        state.codexFailed = false
        fs.mkdirSync(path.dirname(cacheFile('codex-native')), { recursive: true })
        fs.writeFileSync(cacheFile('codex-native'), JSON.stringify({ checkedAt, skills: names }))
      } catch { state.codexFailed = true }
      state.loading.codex = false
      emit()
    })()
  }

  return () => { cancelled = true }
}
