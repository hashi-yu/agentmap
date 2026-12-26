// Collect layer for the TUI, in two phases so the first frame never waits for a subprocess.
// Read-only: writes nothing but the Codex answer under os.tmpdir(). Data only: all wording lives in tui-copy.mjs.
// Secret values are never returned: only the names of the keys that hold them.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { AGENTS, codexDisabled, parseCodexSkills, safeCodexSkill, tilde, APP_DIRS, ownerOf, appKey, detectSkillOrigin, isInStandardSkillDir, repoRoots, findProject, projectTest, skillFrontmatter, usageCacheName } from './collect.mjs'
import { collectBloat } from './collect-extra.mjs'
import { redactInline } from './redact.mjs'
import { readOverview } from './capabilities.mjs'
import { readMcp, fileReader, jsonReader, parseTomlSections, tomlBool } from './mcp.mjs'
import { claudeConfigDir, codexHome, piAgentDir } from './config-roots.mjs'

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
const isObject = v => !!v && typeof v === 'object' && !Array.isArray(v)
// A settings file can hold anything under any key. What does not have the expected shape counts as not there.
const entriesOf = v => isObject(v) ? Object.entries(v) : [], listOf = v => Array.isArray(v) ? v.filter(isObject) : [], textOf = v => typeof v === 'string' ? v : ''
const readJson = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null } }

const claudeDir = () => claudeConfigDir(HOME)
const codexDir = () => codexHome(HOME)
const piDir = () => piAgentDir(HOME)
const skillDirSpecs = () => [
  { rel: '.agents/skills', at: home('.agents/skills') },
  { rel: '.claude/skills', at: path.join(claudeDir(), 'skills') },
  { rel: '.codex/skills', at: path.join(codexDir(), 'skills') },
  { rel: '.pi/agent/skills', at: path.join(piDir(), 'skills') },
  { rel: '.config/opencode/skills', at: home('.config/opencode/skills') },
  { rel: '.gemini/skills', at: home('.gemini/skills') },
  { rel: '.gemini/config/skills', at: home('.gemini/config/skills') },
]
// Where each tool looks for skills, under HOME and under a project folder. Several tools read the shared folder themselves.
export const TOOL_SKILL_DIRS = {
  'claude-code': ['.claude/skills'],
  codex: ['.agents/skills', '.codex/skills'],
  pi: ['.agents/skills', '.pi/agent/skills'],
  opencode: ['.agents/skills', '.claude/skills', '.config/opencode/skills'],
  antigravity: ['.agents/skills', '.gemini/skills', '.gemini/config/skills'],
}
// Files a tool runs by itself, like hooks, but which are plugins to that tool: [agent, folder, what it calls them]
const addOnDirs = () => [
  ['pi', path.join(piDir(), 'extensions'), 'extension'],
  ['opencode', home('.config/opencode/plugins'), 'plugin'],
]
const REPO_SKILL_DIRS = ['.claude/skills', '.agents/skills', '.codex/skills', '.gemini/skills']
const REPO_FILES = [
  ['CLAUDE.md', 'claude-code'], ['.claude/CLAUDE.md', 'claude-code'], ['.claude/settings.json', 'claude-code'], ['.claude/settings.local.json', 'claude-code'], ['.mcp.json', 'claude-code'],
  ['AGENTS.md', 'shared'], ['.codex/AGENTS.md', 'codex'], ['.codex/config.toml', 'codex'], ['GEMINI.md', 'antigravity'],
]
const THROWAWAY = new Set(['test', 'tests', 'playground', 'toy'])
const SECRET_KEY_RE = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i

function parseFrontmatter(text) {
  const { lines } = skillFrontmatter(text)
  const fields = {}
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

/** Phase 1: a synchronous snapshot from file reads alone. No subprocess. Items are tagged scope 'global' or 'repo'. */
export function loadPhase1({ cwd = process.cwd() } = {}) {
  const read = fileReader(), json = jsonReader(read) // what the MCP reader needs too is read once
  const found = findProject(cwd)
  const project = { ...found, path: tilde(found.root) }
  const repo = (...parts) => path.join(project.root, ...parts)
  const claude = claudeDir(), codex = codexDir(), pi = piDir()
  const claudeSettingsFile = path.join(claude, 'settings.json'), claudeLocalFile = path.join(claude, 'settings.local.json'), claudeMdFile = path.join(claude, 'CLAUDE.md')
  const claudePluginsFile = path.join(claude, 'plugins/installed_plugins.json')
  const codexConfigFile = path.join(codex, 'config.toml'), codexAgentsFile = path.join(codex, 'AGENTS.md'), codexHooksFile = path.join(codex, 'hooks.json')
  const piAgentsFile = path.join(pi, 'AGENTS.md')
  // Started in the home folder, a "project" file can be the same file as a global one: then it is global.
  const globalReal = new Set([claudeSettingsFile, claudeLocalFile, claudeMdFile, codexConfigFile, codexAgentsFile].map(f => realOf(f)))
  const isRepoFile = rel => !!statSafe(repo(rel))?.isFile() && !globalReal.has(realOf(repo(rel)))
  const repoClaude = ['.claude/settings.json', '.claude/settings.local.json'].filter(isRepoFile).map(rel => ({ file: repo(rel), doc: json(repo(rel))?.doc || {} }))
  // Only this part of the file, and its lists of servers, are ever kept. It also holds account data.
  const { skillUsage } = json(home('.claude.json'))?.doc || {}
  const claudeSettings = json(claudeSettingsFile)?.doc || {}
  const claudeLocal = readJson(claudeLocalFile) || {}
  const codexTomlText = read(codexConfigFile)?.text || ''
  const codexSections = parseTomlSections(codexTomlText)
  const lock = (readJson(home('.agents/.skill-lock.json')) || {}).skills || {}
  const usageCache = loadWarmCache(usageCacheName(HOME))?.value
  const askCache = loadWarmCache('ask')?.value || {}
  const used = new Map() // the same skill can be recorded as "name" and "package:name"
  for (const [full, u] of entriesOf(skillUsage)) {
    if (!(u?.usageCount > 0)) continue
    const name = full.split(':').pop(), sum = used.get(name) || { uses: 0, lastUsedAt: null }
    used.set(name, { uses: sum.uses + Number(u.usageCount), lastUsedAt: Math.max(sum.lastUsedAt || 0, Number(u.lastUsedAt) || 0) || null })
  }

  // 1. Skills (fs-only)
  const byReal = new Map(), ownNames = new Map() // ownNames: what SKILL.md calls the skill
  const brokenLinks = []
  const visited = new Set()
  const skillDirs = [...skillDirSpecs().map(({ rel, at }) => ({ dir: rel, at, scope: 'global' })), ...REPO_SKILL_DIRS.map(dir => ({ dir, at: repo(dir), scope: 'repo' }))]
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
        ownNames.set(real, fm.name || name)
        const mode = fm['disable-model-invocation'] === 'true' ? 'user' : 'auto'
        let source = { kind: 'unknown', ref: null, record: null }
        if (scope !== 'repo' && lock[name]) source = { kind: 'skills-cli', ref: textOf(lock[name].source) || null, record: '~/.agents/.skill-lock.json', installedAt: textOf(lock[name].installedAt).slice(0, 10) }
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
  const disabled = codexDisabled(codexSections)
  for (const s of skills) {
    const real = realOf(fromTilde(s.path))
    const offInCodex = disabled(ownNames.get(real), real)
    for (const [place, off] of [[s, globalOff], [s.inProject, repoOff]]) {
      if (!place) continue
      for (const a of AGENTS) place.linked[a.id] ||= false
      if ([false, 'off'].includes(off[s.name])) place.disabledIn['claude-code'] = true
      if (offInCodex && place.linked.codex) place.disabledIn.codex = true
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
  for (const [file, doc, scope] of [[claudeSettingsFile, claudeSettings], [claudeLocalFile, claudeLocal], ...repoClaude.map(c => [c.file, c.doc, 'repo'])]) {
    for (const [event, groups] of entriesOf(doc.hooks)) {
      for (const g of listOf(groups)) for (const h of listOf(g.hooks)) addHook('claude-code', file, event, `${event}: ${textOf(h.command) || textOf(h.type)}`, scope)
    }
  }
  const codexHooksText = readText(codexHooksFile)
  const codexHooksDoc = readJson(codexHooksFile) || {}
  for (const [event, groups] of entriesOf(codexHooksDoc.hooks || codexHooksDoc)) {
    for (const g of listOf(groups)) for (const h of listOf(g.hooks)) addHook('codex', codexHooksFile, event, `${event}: ${textOf(h.command)}`)
  }
  for (const name of list(codex).filter(n => n.endsWith('.sh'))) addHook('codex', path.join(codex, name), 'script', name)

  withIds(hooks, h => `${h.agent}:${h.event}:${h.script}:${h.file}`)
  for (const h of hooks) h.unused = h.event === 'script' && !codexHooksText.includes(h.script) && !codexTomlText.includes(h.script)

  // Listed as plugins, never as hooks, but an app can have added them all the same.
  const addOns = addOnDirs().flatMap(([agent, dir, event]) => list(dir).map(name => {
    const file = tilde(path.join(dir, name)), by = ownerOf(`${event}: ${name}`)
    return { scope: 'global', agent, event, by, script: scriptName(redactInline(name)), file, plugin: { agent, name, marketplace: null, enabled: true, version: null, configFile: file, by } }
  }))

  // 3. Apps (fs-only; running state fills in Phase 2)
  const installedApps = list('/Applications').join(' ').toLowerCase().replace(/ /g, '')
  const appNames = [...new Set([...Object.keys(APP_DIRS), ...[...hooks, ...addOns].map(h => h.by).filter(Boolean)])]
  const apps = appNames.map(app => {
    const dirs = APP_DIRS[app] || []
    const key = appKey(app)
    const found = dirs.filter(d => exists(home(d)))
    const wrote = [...hooks, ...addOns].filter(h => h.by === app), added = wrote.filter(h => h.plugin).length
    if (!found.length && !wrote.length) return null
    const isInstalled = installedApps.includes(key)
    return {
      app,
      key,
      state: isInstalled ? 'installed' : 'checking',
      dirs: found.map(d => '~/' + d),
      hooks: wrote.length - added,
      plugins: added,
      wrote,
    }
  }).filter(Boolean)

  // 4. Plugins (fs-only)
  const plugins = [] // enabled: null when the settings do not say
  const enabledMap = claudeSettings.enabledPlugins || {}
  const installedDoc = readJson(claudePluginsFile) || {}
  const installedMap = installedDoc.plugins || {}
  const seenClaude = new Set()
  for (const [full, rawEntries] of entriesOf(installedMap)) {
    seenClaude.add(full)
    const at = full.lastIndexOf('@')
    const name = at > 0 ? full.slice(0, at) : full
    const marketplace = at > 0 ? full.slice(at + 1) : null
    const entries = Array.isArray(rawEntries) ? rawEntries : [rawEntries]
    for (const e of entries) {
      if (!e || typeof e !== 'object') continue
      plugins.push({ agent: 'claude-code', name, marketplace, enabled: enabledMap[full] === true, version: textOf(e.version) || null, project: textOf(e.projectPath) ? tilde(e.projectPath) : null, installed: true, configFile: tilde(claudeSettingsFile) })
    }
  }
  for (const [full, enabled] of entriesOf(enabledMap)) {
    if (seenClaude.has(full)) continue
    const at = full.lastIndexOf('@')
    plugins.push({ agent: 'claude-code', name: at > 0 ? full.slice(0, at) : full, marketplace: at > 0 ? full.slice(at + 1) : null, enabled: enabled === true, version: null, configFile: tilde(claudeSettingsFile) })
  }
  for (const sec of codexSections) {
    const m = /^plugins\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))$/.exec(sec.name)
    if (!m) continue
    const full = m[1] || m[2] || m[3]
    const at = full.lastIndexOf('@')
    plugins.push({ agent: 'codex', name: at > 0 ? full.slice(0, at) : full, marketplace: at > 0 ? full.slice(at + 1) : null, enabled: tomlBool(sec.lines, 'enabled'), version: null, configFile: tilde(codexConfigFile) })
  }
  plugins.push(...addOns.map(a => a.plugin))

  for (const { file, doc } of repoClaude) for (const [full, enabled] of entriesOf(doc.enabledPlugins)) {
    const at = full.lastIndexOf('@')
    plugins.push({ agent: 'claude-code', name: at > 0 ? full.slice(0, at) : full, marketplace: at > 0 ? full.slice(at + 1) : null, enabled: enabled === true, version: null, configFile: tilde(file), scope: 'repo' })
  }
  for (const p of plugins) p.scope ||= p.project && p.project === project.path ? 'repo' : 'global'
  withIds(plugins, p => `${p.agent}:${p.name}@${p.marketplace || ''}:${p.project || p.configFile}`)

  // 5. MCP (fs-only)
  const isHere = projectTest(cwd, project), servers = readMcp({ home: HOME, root: project.root, isHere, json, read }).rows, shown = servers.filter(r => !r.project || isHere(r.project))
  const mcp = shown.map(r => ({
    agent: r.agent, name: r.name, scope: r.scope === 'global' ? 'global' : 'repo', transport: r.transport, target: r.connects, enabled: r.enabled, envKeys: r.envKeys, differs: r.differs,
    file: tilde(r.file), focus: r.key,
    canOpen: !r.project, // this project's entries in ~/.claude.json sit next to its chat history, so that part is never opened
  }))
  withIds(mcp, m => `${m.file}#${m.name}`)
  mcp.forEach((m, i) => { m.others = shown[i].others.map(o => ({ id: mcp[shown.indexOf(servers[o.at])].id, differs: o.differs })) })

  // 6. Folders Codex remembers that are gone (fs-only)
  const codexProjectPaths = [...codexTomlText.matchAll(/^\[projects\."([^"]+)"\]/gm)].map(m => m[1])
  const deadProjects = codexProjectPaths.filter(p => !exists(p)).map(tilde)

  // 7. Config files
  const configCandidates = [
    { file: claudeSettingsFile, agent: 'claude-code' },
    { file: claudeLocalFile, agent: 'claude-code' },
    { file: codexConfigFile, agent: 'codex' },
    { file: codexHooksFile, agent: 'codex' },
    ...list(codex).filter(n => n.endsWith('.sh')).map(n => ({ file: path.join(codex, n), agent: 'codex' })),
    { file: home('.agents/.skill-lock.json'), agent: 'shared' },
    { file: claudeMdFile, agent: 'claude-code' },
    { file: codexAgentsFile, agent: 'codex' },
    { file: home('.gemini/GEMINI.md'), agent: 'antigravity' },
    { file: piAgentsFile, agent: 'pi' },
    { file: home('.config/opencode/AGENTS.md'), agent: 'opencode' },
  ]
  const configFiles = configCandidates.filter(f => exists(f.file)).map(f => ({ path: tilde(f.file), agent: f.agent, scope: 'global' }))
  configFiles.push(...REPO_FILES.filter(([rel]) => isRepoFile(rel)).map(([rel, agent]) => ({ path: tilde(repo(rel)), agent, scope: 'repo' })))

  const secretKeys = [{ file: tilde(claudeSettingsFile), doc: claudeSettings, scope: 'global' }, ...repoClaude.map(c => ({ file: tilde(c.file), doc: c.doc, scope: 'repo' }))]
    .flatMap(({ file, doc, scope }) => entriesOf(doc.env).map(([k]) => k).filter(k => SECRET_KEY_RE.test(k)).map(key => ({ key, file, scope })))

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
    codexConfigFile: tilde(codexConfigFile),
    brokenLinks,
    secretKeys,
    configFiles,
    overview: readOverview({ home: HOME, root: project.root, tilde, read, json }), // per tool: its key settings, and what it can be given
  }
  const saved = loadWarmCache('codex-native')
  if (Array.isArray(saved?.value.skills)) applyCodex(state, saved.value.skills.filter(safeCodexSkill), saved.value.checkedAt || saved.at)
  return state
}

function applyCodex(state, answer, checkedAt) {
  // The answer can be older than the settings. A name stays while any skill that has it is on.
  const own = name => String(name).split(':').pop(), on = new Set(state.skills.filter(s => !s.disabledIn.codex).map(s => s.name)), off = new Set(state.skills.filter(s => s.disabledIn.codex).map(s => s.name))
  const names = answer.filter(n => on.has(own(n)) || !off.has(own(n)))
  const loaded = new Set(names.map(own))
  const codex = state.agents.find(a => a.id === 'codex')
  for (const s of state.skills) s.loaded.codex = s.scope === 'repo' ? null : loaded.has(s.name) && !s.disabledIn.codex
  Object.assign(codex, { checked: true, skills: names, total: names.length, manualLoaded: state.skills.filter(s => s.mode === 'user' && s.loaded.codex).length })
  state.codexCheckedAt = checkedAt || null
}

/**
 * What chats start with, per scope, biggest first: [{ kind: 'skill'|'instruction', path, name, scope, bytes, confirmed, tools }].
 * Sizes are those of `mamemop bloat`, but an item counts once here, however many tools load it. A skill is confirmed when
 * a tool said it loads it. One that is only linked counts too, unless it is manual-only, since a tool may well load it.
 * `tools` holds the same answer for each tool that reads the item: { [tool id]: confirmed }.
 * `shared` names the tools that only read the item because they have no such file of their own.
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
    for (const { kind, agent, path, name, bytes, shared } of rows) {
      const skill = kind === 'skill' ? byPath.get(path) : null, scope = skill ? skill.scope : state.configFiles.find(f => f.path === path)?.scope
      if (!(bytes > 0) || !(whole || skill || scope === 'repo')) continue
      if (!found.has(path)) found.set(path, { kind, path, name, scope, bytes, confirmed: false, tools: {} })
      const item = found.get(path)
      item.tools[agent] = !skill || skill.loaded[agent] === true
      item.confirmed ||= item.tools[agent]
      if (shared) (item.shared ||= []).push(agent)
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
    const codexToml = readText(path.join(codexDir(), 'config.toml'))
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
        const names = parseCodexSkills(stdout)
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
