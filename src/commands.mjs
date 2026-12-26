// The command table. A list command declares collect, columns, filters, sorts and a dashboard;
// runList applies one rule to all of them: no filter/sort/limit/--all -> dashboard, otherwise -> table, --json -> rows.
// clean and fix are list commands over a plan: the same rule, plus --apply to execute the selected rows.
import path from 'node:path'
import os from 'node:os'
import { redactInline } from './redact.mjs'
import { AGENTS, APP_STATES, linkDirAgent, tilde, collectSkills, collectSkill, collectHooks, collectApps, collectUnused, collectAll } from './collect.mjs'
import { claudeConfigDir } from './config-roots.mjs'
import { collectStatus, collectHere, collectWorktrees, collectPlugins, collectMcp, collectBloat, collectAudit, collectDiff, InvalidSnapshotDirectoryError } from './collect-extra.mjs'
import { CLEAN_KINDS, FIX_KINDS, planClean, planFix, executePlan, publicAction, listBackups, createExportBackup, restoreBackup } from './mutate.mjs'
import { PARTS } from './mcp.mjs'
import { runTui } from './tui.mjs'
import { THEMES, isTheme } from './tui-theme.mjs'
import { dim, bold, red, green, yellow, cyan, pad, human, plural, num, clip, table, title, heading, bar, stat, grid, finding, footer, note, field, tree } from './render.mjs'

// Mask complete values before clipping or adding colour. Selection and mutations use the originals.
const singleLine = text => redactInline(text).replace(/[\n\t]/g, ' ')
function forOutput(value) {
  if (typeof value === 'string') return singleLine(value)
  if (Array.isArray(value)) return value.map(forOutput)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, forOutput(item)]))
  return value
}

export class CliError extends Error {}
export const fail = message => { throw new CliError(singleLine(message)) }

const agentId = value => (AGENTS.find(a => a.id === value || a.abbr.toLowerCase() === value) || fail(`unknown agent "${value}" (use ${AGENTS.map(a => a.abbr.toLowerCase()).join(', ')})`)).id
const oneOf = values => value => values.includes(value) ? value : fail(`unknown value "${value}" (use ${values.join(', ')})`)
const text = value => value
const byName = (a, b) => a.name.localeCompare(b.name)
const count = (rows, key) => { const counts = {}; for (const r of rows) counts[key(r)] = (counts[key(r)] || 0) + 1; return Object.entries(counts).sort((a, b) => b[1] - a[1]) }
const findings = list => { heading('FINDINGS'); if (!list.length) finding('ok', 'nothing to flag'); for (const f of list) finding(...f) }

// ---- skills ----
const SOURCE_LABEL = { 'skills-cli': ref => 'gh:' + ref, package: ref => 'pkg:' + ref, git: ref => 'git:' + ref.replace(/^[a-z+]+:\/\/|\.git$/g, ''), 'app-bundle': ref => 'app:' + ref, 'plugin-copy': () => 'plugin-copy', local: () => 'local' }
const sourceLabel = s => SOURCE_LABEL[s.kind]?.(s.ref) ?? '-'
const loadedGlyph = (row, id) => {
  const loaded = row.loaded[id]
  if (loaded === null) return dim('?')
  if (loaded) return row.mode === 'user' ? red('●') : green('●')
  return row.mode === 'user' ? dim('·') : yellow('○')
}
const linkAgents = row => row.links.map(l => linkDirAgent(path.dirname(l))).join(',') || dim('-')
const leaks = row => row.mode === 'user' && Object.values(row.loaded).includes(true)

const skills = {
  summary: 'where skills live, where they came from, which agent loads them',
  flags: { ask: 'launch each agent once and ask what it loads (costs tokens)' },
  collect: opts => collectSkills({ ask: !!opts.ask }),
  columns: [
    { head: 'NAME', get: r => r.name },
    { head: 'SOURCE', get: r => sourceLabel(r.source) },
    { head: 'MODE', get: r => r.mode },
    { head: 'LINKS', get: linkAgents },
    { head: 'USES', get: r => r.uses, right: true },
    ...AGENTS.map(a => ({ head: a.abbr, get: r => loadedGlyph(r, a.id) })),
    { head: 'CREATED', get: r => r.created },
  ],
  legend: () => `${green('●')} loaded   ${red('●')} user-only but loaded (leak)   ${yellow('○')} auto but not loaded   ${dim('·')} not loaded   ${dim('?')} no answer`,
  filters: {
    source: { arg: '<text>', parse: text, test: (r, v) => sourceLabel(r.source).toLowerCase().includes(v), help: 'source contains text' },
    grep: { arg: '<text>', parse: text, test: (r, v) => r.name.includes(v), help: 'name contains text' },
    mode: { arg: '<user|auto>', parse: oneOf(['user', 'auto']), test: (r, v) => r.mode === v, help: 'user-only or model-invocable' },
    seen: { arg: '<agent>', parse: agentId, test: (r, v) => r.loaded[v] === true, help: 'loaded by agent (cc, cx, pi, oc, ag)' },
    unseen: { arg: '<agent>', parse: agentId, test: (r, v) => r.loaded[v] === false, help: 'not loaded by agent' },
    unused: { test: r => !r.uses, help: 'never invoked' },
    used: { test: r => r.uses > 0, help: 'invoked at least once' },
    leak: { test: leaks, help: 'user-only but loaded into a model' },
  },
  sorts: {
    name: byName,
    uses: (a, b) => b.uses - a.uses,
    source: (a, b) => sourceLabel(a.source).localeCompare(sourceLabel(b.source)) || byName(a, b),
    created: (a, b) => b.created.localeCompare(a.created),
    links: (a, b) => b.links.length - a.links.length,
  },
  defaultSort: 'name',
  dashboard({ rows, agents }) {
    const total = rows.length, unused = rows.filter(r => !r.uses).length
    title('skills', `${total} total`)
    heading('STORES')
    const stores = {}
    for (const r of rows) {
      (stores[path.dirname(r.path)] ||= { real: 0, links: 0 }).real++
      for (const l of r.links) (stores[path.dirname(l)] ||= { real: 0, links: 0 }).links++
    }
    for (const [dir, n] of Object.entries(stores)) stat(dir, n.real, `real  ${pad(n.links, 4, true)} links`)
    heading('SOURCES')
    for (const [label, n] of count(rows, r => sourceLabel(r.source))) stat(label, n, bar(n / total))
    heading('USAGE', 'claude-code transcripts')
    stat('used', total - unused, `${bar((total - unused) / total)} ${Math.round((total - unused) / total * 100)}%`)
    stat('never used', unused)
    heading('VISIBILITY', 'what each agent actually loads')
    const num = (n, paint) => n ? paint(n) : dim(0), answered = a => a.skills !== null
    grid([
      { head: 'AGENT', get: a => a.id },
      { head: 'LOADED', get: a => answered(a) ? a.total : dim('-'), right: true },
      { head: 'LEAKED', get: a => answered(a) ? num(a.leaked, red) : dim('-'), right: true },
      { head: 'MISSING', get: a => answered(a) ? num(a.missing.length, yellow) : dim('-'), right: true },
      { head: 'EXTERNAL', get: a => answered(a) ? a.external : dim('-'), right: true },
      { head: 'VIA', get: a => a.how === 'failed' ? yellow(`failed: ${a.reason}`) : dim(a.how || 'not asked — run skills --ask') },
    ], agents)
    const seen = agents.filter(a => a.skills !== null)
    findings([
      ...seen.filter(a => a.leaked).map(a => ['bad', `${a.id} loads ${a.leaked} user-only skills into the model`, 'mamemop skills --leak']),
      ...seen.filter(a => a.missing.length).map(a => ['warn', `${a.id} cannot see ${a.missing.length}: ${a.missing.join(', ')}`]),
      ...agents.filter(a => a.how === 'failed').map(a => ['warn', `${a.id} gave no skill list: ${a.reason}`]),
      ...(unused ? [['warn', `${unused} skills never invoked`, 'mamemop skills --unused']] : []),
    ])
    const top = rows.filter(r => r.uses).sort((a, b) => b.uses - a.uses).slice(0, 5)
    heading('TOP')
    for (const r of top) stat(r.name, r.uses, bar(r.uses / top[0].uses))
  },
}

// ---- skill <name> ----
function skillView(row) {
  const head = `${bold(row.name)}  ${dim(`${row.mode === 'user' ? 'user-only' : 'auto'} · ${sourceLabel(row.source)} · ${row.uses} uses · ${human(row.size)}`)}`
  const leakedTo = AGENTS.filter(a => row.mode === 'user' && row.loaded[a.id]).map(a => a.id)
  tree(head, [
    ['real', `${row.path}  ${dim(row.created)}`],
    ...row.links.map(l => ['link', l]),
    ['model', AGENTS.map(a => `${a.abbr} ${loadedGlyph(row, a.id)}`).join('   ')],
    ['impact', `removing the real dir breaks ${plural(row.links.length, 'link')}; gone from every agent`],
  ], leakedTo.length ? [`${red('✖')} loaded into the model by ${leakedTo.join(', ')} despite user-only`] : [])
}

// ---- hooks ----
const where = files => {
  if (files.length === 1) return files[0]
  const dirs = [...new Set(files.map(f => path.dirname(f)))]
  return `${dirs.length === 1 ? dirs[0] + '/' : plural(dirs.length, 'dir')} ${dim(`(${files.length} files)`)}`
}
const hooks = {
  summary: 'hooks, extensions and plugins wired into each agent, and who wrote them',
  collect: collectHooks,
  columns: [
    { head: 'AGENT', get: r => r.agent },
    { head: 'BY', get: r => r.by || dim('-') },
    { head: 'WHAT', get: r => r.what },
    { head: 'FILE', get: r => r.file },
  ],
  filters: {
    agent: { arg: '<agent>', parse: agentId, test: (r, v) => r.agent === v, help: 'hooks wired into agent (cc, cx, pi, oc, ag)' },
    by: { arg: '<owner>', parse: text, test: (r, v) => (r.by || 'unknown').toLowerCase().includes(v), help: 'written by owner (e.g. orca, herdr, unknown)' },
    grep: { arg: '<text>', parse: text, test: (r, v) => r.what.toLowerCase().includes(v), help: 'hook text contains text' },
  },
  sorts: {
    agent: (a, b) => a.agent.localeCompare(b.agent),
    by: (a, b) => (a.by || '').localeCompare(b.by || ''),
    file: (a, b) => a.file.localeCompare(b.file),
  },
  dashboard({ rows, apps }) {
    title('hooks', `${rows.length} total`)
    heading('OWNERS')
    for (const [owner, n] of count(rows, r => r.by || 'unknown')) stat(owner, n, bar(n / rows.length))
    heading('WIRING', 'who wrote into which agent')
    const groups = new Map()
    for (const r of rows) { const key = `${r.agent}\0${r.by}`; if (!groups.has(key)) groups.set(key, { agent: r.agent, by: r.by, files: [], n: 0 }); const g = groups.get(key); g.n++; if (!g.files.includes(r.file)) g.files.push(r.file) }
    grid([
      { head: 'AGENT', get: g => g.agent },
      { head: 'BY', get: g => g.by || dim('unknown') },
      { head: 'HOOKS', get: g => g.n, right: true },
      { head: 'WHERE', get: g => where(g.files) },
    ], [...groups.values()])
    const state = Object.fromEntries(apps.map(a => [a.app, a.state])), unknown = rows.filter(r => !r.by).length
    findings([
      ...[...groups.values()].filter(g => g.by && state[g.by] !== 'installed').map(g => ['warn', `${g.by} left ${plural(g.n, 'hook')} in ${g.agent} but the app is ${state[g.by] === 'running-no-app' ? 'running without an app' : 'not installed'}`, `mamemop hooks --by ${g.by.toLowerCase()}`]),
      ...(unknown ? [['warn', `${plural(unknown, 'hook')} with no known owner`, 'mamemop hooks --by unknown']] : []),
    ])
  },
}

// ---- apps ----
const stateLabel = s => ({ installed: green, 'running-no-app': yellow, missing: dim })[s](s)
const apps = {
  summary: 'apps that drive agents: their folders, size, and what they wrote into agents',
  collect: collectApps,
  columns: [
    { head: 'APP', get: r => r.app },
    { head: 'STATE', get: r => stateLabel(r.state) },
    { head: 'SIZE', get: r => human(r.size), right: true },
    { head: 'HOOKS', get: r => r.hooks, right: true },
    { head: 'DIRS', get: r => r.dirs.join(' ') || dim('-') },
  ],
  filters: {
    state: { arg: `<${APP_STATES.join('|')}>`, parse: oneOf(APP_STATES), test: (r, v) => r.state === v, help: 'app state' },
    grep: { arg: '<text>', parse: text, test: (r, v) => r.app.toLowerCase().includes(v), help: 'app name contains text' },
  },
  sorts: {
    name: (a, b) => a.app.localeCompare(b.app),
    size: (a, b) => b.size - a.size,
    hooks: (a, b) => b.hooks - a.hooks,
  },
  dashboard({ rows }) {
    const total = rows.reduce((sum, r) => sum + r.size, 0), largest = Math.max(1, ...rows.map(r => r.size))
    title('apps', `${rows.length} found · ${human(total)}`)
    heading('APPS')
    grid([
      { head: 'APP', get: r => r.app },
      { head: 'STATE', get: r => stateLabel(r.state) },
      { head: 'SIZE', get: r => human(r.size), right: true },
      { head: '', get: r => bar(r.size / largest) },
      { head: 'DIRS', get: r => r.dirs.join(' ') || dim('-') },
    ], rows)
    heading('WRITES', 'what each app put into agents')
    const writes = rows.flatMap(r => count(r.wrote, h => h.agent).map(([agent, n]) => ({ app: r.app, agent, n, files: [...new Set(r.wrote.filter(h => h.agent === agent).map(h => h.file))] })))
    if (!writes.length) console.log(dim('  none'))
    else grid([
      { head: 'APP', get: w => w.app },
      { head: 'AGENT', get: w => w.agent },
      { head: 'HOOKS', get: w => w.n, right: true },
      { head: 'WHERE', get: w => where(w.files) },
    ], writes)
    findings(rows.filter(r => r.state !== 'installed').map(r => {
      const left = [r.dirs.length ? `${human(r.size)} in ${r.dirs.join(' ')}` : null, r.hooks ? plural(r.hooks, 'hook') : null].filter(Boolean).join(', ')
      return ['warn', r.state === 'running-no-app' ? `${r.app} is running without an app in /Applications (${left})` : `${r.app} has no app in /Applications but left ${left}`]
    }))
  },
}

// ---- unused ----
const UNUSED_KINDS = ['skill', 'app', 'plugin', 'project', 'secret']
const unusedDetail = r => ({
  skill: () => `never invoked · ${sourceLabel(r.source)}`,
  app: () => `${r.state} · ${[r.dirs.join(' '), r.hooks ? plural(r.hooks, 'hook') : ''].filter(Boolean).join(' · ')}`,
  plugin: () => `disabled in ${r.agent}, still on disk`,
  project: () => `remembered by ${r.agent}, path gone`,
  secret: () => `plaintext value in ${r.file} env`,
})[r.kind]()
const unused = {
  summary: 'leftovers: unused skills, app-less folders, dead plugins and projects, plaintext secrets',
  collect: collectUnused,
  columns: [
    { head: 'KIND', get: r => r.kind },
    { head: 'NAME', get: r => r.name },
    { head: 'DETAIL', get: unusedDetail },
    { head: 'SIZE', get: r => r.size == null ? dim('-') : human(r.size), right: true },
  ],
  filters: {
    kind: { arg: `<${UNUSED_KINDS.join('|')}>`, parse: oneOf(UNUSED_KINDS), test: (r, v) => r.kind === v, help: 'kind of leftover' },
    grep: { arg: '<text>', parse: text, test: (r, v) => r.name.toLowerCase().includes(v), help: 'name contains text' },
  },
  sorts: {
    kind: (a, b) => UNUSED_KINDS.indexOf(a.kind) - UNUSED_KINDS.indexOf(b.kind),
    name: byName,
    size: (a, b) => (b.size || 0) - (a.size || 0),
  },
  dashboard({ rows, totals }) {
    const of = kind => rows.filter(r => r.kind === kind)
    const skillRows = of('skill'), appRows = of('app'), plugins = of('plugin'), projects = of('project'), secrets = of('secret')
    title('unused', `${rows.length} items`)
    heading('SKILLS', 'never invoked in claude-code transcripts')
    stat('never used', skillRows.length, `${bar(skillRows.length / totals.skills)} of ${totals.skills}`)
    for (const [label, n] of count(skillRows, r => sourceLabel(r.source))) stat(dim('  ' + label), n)
    heading('APPS', 'folders or hooks left without an app')
    if (!appRows.length) console.log(dim('  none'))
    else grid([
      { head: 'APP', get: r => r.name },
      { head: 'STATE', get: r => stateLabel(r.state) },
      { head: 'SIZE', get: r => human(r.size), right: true },
      { head: 'HOOKS', get: r => r.hooks, right: true },
      { head: 'DIRS', get: r => r.dirs.join(' ') || dim('-') },
    ], appRows)
    heading('PLUGINS', 'claude-code')
    stat('disabled, still on disk', plugins.length, dim(`plugin store ${human(totals.pluginStoreSize)}`))
    heading('PROJECTS', 'remembered by codex')
    stat('remembered', totals.projects)
    stat('path gone', projects.length, bar(projects.length / totals.projects))
    findings([
      ...(secrets.length ? [['bad', `plaintext secret in ${secrets[0].file} env: ${secrets.map(s => s.name).join(', ')}`]] : []),
      ...(skillRows.length ? [['warn', `${skillRows.length} of ${totals.skills} skills never invoked`, 'mamemop unused --kind skill']] : []),
      ...appRows.map(r => ['warn', `${r.name}: ${r.state === 'running-no-app' ? 'running without an app' : 'no app found'}, ${[r.dirs.length ? human(r.size) + ' left' : '', r.hooks ? plural(r.hooks, 'hook') + ' left' : ''].filter(Boolean).join(', ')}`]),
      ...(plugins.length ? [['warn', `${plural(plugins.length, 'disabled plugin')} still on disk`, 'mamemop unused --kind plugin']] : []),
      ...(projects.length ? [['warn', `codex remembers ${plural(projects.length, 'project')} that no longer exist`, 'mamemop unused --kind project']] : []),
    ])
  },
}

// ---- shared by the commands added on top of the first five ----
const lower = value => String(value ?? '').toLowerCase()
// cursor has MCP config but is not one of AGENTS
const anyAgent = value => value === 'cursor' || AGENTS.some(a => a.id === value || a.abbr.toLowerCase() === value) ? (value === 'cursor' ? value : agentId(value)) : fail(`unknown agent "${value}" (use ${AGENTS.map(a => a.abbr.toLowerCase()).join(', ')}, cursor)`)
const stamp = iso => iso ? `${iso.slice(0, 16).replace('T', ' ')} UTC` : '-'
const none = () => note('none')
// mutate.mjs throws plain Errors; a CLI user should see one line, not a stack.
const guard = fn => { try { return fn() } catch (e) { if (e instanceof CliError) throw e; return fail(e.message) } }
const BACKUP_ROOT = path.join(os.homedir(), '.mamemop-backups')

// ---- status ----
const statusDetail = text => text.replace(/(\d+) (leaked )?bytes/g, (_, n, leaked) => human(+n) + (leaked ? ' leaked' : '')).replace(/\d{4,}/g, n => num(n))
const status = {
  summary: 'health check of this Mac: every area, and what to fix first',
  collect: () => {
    if (process.stderr.isTTY) process.stderr.write('  scanning skills, hooks, apps, worktrees, plugins, mcp…\n')
    return collectStatus()
  },
  columns: [
    { head: 'AREA', get: r => r.area },
    { head: 'COUNT', get: r => r.count, right: true },
    { head: 'ISSUES', get: r => r.issues, right: true },
    { head: 'DETAIL', get: r => statusDetail(r.detail) },
  ],
  filters: {
    area: { arg: '<text>', parse: text, test: (r, v) => r.area.includes(v), help: 'area name contains text (skills, hooks, worktrees, …)' },
    issues: { test: r => r.issues > 0, help: 'only areas with issues' },
  },
  sorts: {
    area: (a, b) => a.area.localeCompare(b.area),
    count: (a, b) => b.count - a.count,
    issues: (a, b) => b.issues - a.issues,
  },
  json: (data, rows, filtered) => filtered ? rows : data,
  hint: () => dim('next: mamemop audit · mamemop bloat · mamemop clean (dry-run)   all commands: mamemop --help'),
  dashboard({ summary, rows, findings: list }) {
    const bad = list.filter(f => f.level === 'bad').length, warn = list.filter(f => f.level === 'warn').length
    const hot = { skills: summary.leakedSkills, bloat: summary.leakedSkills, audit: summary.auditBad }
    title('status', bad || warn ? `${bad} bad · ${warn} warn` : 'all clear')
    heading('AT A GLANCE', 'each area is also a command: mamemop <area>')
    grid([
      { head: '', get: r => !r.issues ? green('●') : hot[r.area] ? red('●') : yellow('●') },
      { head: 'AREA', get: r => r.area },
      { head: 'COUNT', get: r => r.count, right: true },
      { head: 'ISSUES', get: r => !r.issues ? dim(0) : hot[r.area] ? red(r.issues) : yellow(r.issues), right: true },
      { head: 'DETAIL', get: r => dim(statusDetail(r.detail)) },
    ], rows)
    heading('CURRENT PROJECT', 'mamemop here')
    field('cwd', summary.cwd)
    field('repo', summary.repoRoot || dim('not a git repository'))
    findings(list.map(f => [f.level, f.text, f.hint]))
    if (list.length >= 12) note('  showing the 12 most severe → mamemop audit')
  },
}

// ---- here ----
const HERE_KINDS = ['instruction', 'config', 'skill']
const relation = r => r.isLink ? `${cyan('->')} ${r.linkTarget}` : r.sameAs.length ? `identical to ${r.sameAs.join(', ')}` : dim('unique')
const here = {
  summary: 'this project: instruction files, agent configs, local skills',
  collect: () => collectHere(),
  columns: [
    { head: 'KIND', get: r => r.kind },
    { head: 'SCOPE', get: r => r.scope },
    { head: 'NAME', get: r => r.name },
    { head: 'SIZE', get: r => human(r.bytes), right: true },
    { head: 'DETAIL', get: r => r.detail },
    { head: 'PATH', get: r => r.path },
  ],
  filters: {
    kind: { arg: `<${HERE_KINDS.join('|')}>`, parse: oneOf(HERE_KINDS), test: (r, v) => r.kind === v, help: 'kind of entry' },
    scope: { arg: '<project|global>', parse: oneOf(['project', 'global']), test: (r, v) => r.scope === v, help: 'inside this project, or global to the machine' },
    grep: { arg: '<text>', parse: text, test: (r, v) => lower(r.name).includes(v) || lower(r.path).includes(v), help: 'name or path contains text' },
  },
  sorts: {
    kind: (a, b) => HERE_KINDS.indexOf(a.kind) - HERE_KINDS.indexOf(b.kind) || byName(a, b),
    name: byName,
    size: (a, b) => b.bytes - a.bytes,
  },
  dashboard({ cwd, repoRoot, instructions, configs, localSkills }) {
    title('here', `${plural(instructions.length, 'instruction file')} · ${plural(configs.length, 'config')} · ${plural(localSkills.length, 'local skill')}`)
    heading('PROJECT')
    field('cwd', cwd)
    field('repo', repoRoot || dim('not a git repository'))
    heading('INSTRUCTIONS', 'what agents read before every task here')
    if (!instructions.length) none()
    else grid([
      { head: 'SCOPE', get: r => r.scope === 'project' ? cyan(r.scope) : r.scope },
      { head: 'PATH', get: r => r.scope === 'project' ? r.name : r.path },
      { head: 'SIZE', get: r => human(r.bytes), right: true },
      { head: 'LINES', get: r => r.lines, right: true },
      { head: 'RELATION', get: relation },
    ], instructions)
    heading('PROJECT CONFIGS', 'agent folders in this project')
    if (!configs.length) none()
    else grid([
      { head: 'NAME', get: r => r.name },
      { head: 'AGENT', get: r => r.agent },
      { head: 'FILES', get: r => r.fileCount, right: true },
      { head: 'SIZE', get: r => human(r.bytes), right: true },
      { head: 'CONTAINS', get: r => r.entries.length ? clip(r.entries.join(' '), 60) : dim('-') },
    ], configs)
    heading('LOCAL SKILLS', 'skills that exist only in this project')
    if (!localSkills.length) none()
    else grid([
      { head: 'NAME', get: r => r.name },
      { head: 'DIR', get: r => r.dir },
      { head: 'MODE', get: r => r.mode },
      { head: 'LINK', get: r => r.isLink ? 'symlink' : dim('real') },
    ], localSkills)
    const project = instructions.filter(r => r.scope === 'project'), has = name => project.some(r => r.name === name)
    const copies = new Map()
    for (const r of instructions) if (!r.isLink && r.sameAs.length) copies.set(r.sha1, [...(copies.get(r.sha1) || []), r.path])
    const claudeMd = project.find(r => r.name === 'CLAUDE.md'), agentsMd = project.find(r => r.name === 'AGENTS.md')
    findings([
      ...(has('CLAUDE.md') && !has('AGENTS.md') ? [['warn', 'CLAUDE.md exists but AGENTS.md does not: codex and other agents read nothing here', 'mamemop fix --kind sync-instructions']] : []),
      ...(has('AGENTS.md') && !has('CLAUDE.md') ? [['warn', 'AGENTS.md exists but CLAUDE.md does not: claude-code reads nothing here', 'mamemop fix --kind sync-instructions']] : []),
      ...(claudeMd && agentsMd && claudeMd.sha1 !== agentsMd.sha1 ? [['warn', 'CLAUDE.md and AGENTS.md differ: agents get different instructions in this project']] : []),
      ...(!project.length ? [['info', 'no project instruction file (AGENTS.md, CLAUDE.md): agents only get the global ones here']] : []),
      ...[...copies.values()].map(paths => ['info', `${paths.length} identical copies, not linked, so edits can drift: ${paths.join(', ')}`]),
    ])
  },
}

// ---- worktrees ----
const worktreeState = r => [
  r.isMain ? dim('main') : cyan('linked'),
  r.isBare ? dim('bare') : '',
  r.dirtyCount > 0 ? yellow(`dirty(${r.dirtyCount})`) : '',
  r.detached ? yellow('detached') : '',
  r.locked ? dim('locked') : '',
  r.prunable ? red('prunable') : '',
  r.exists ? '' : red('missing'),
].filter(Boolean).join(' ')
const branchLabel = r => r.branch || dim(r.detached ? `(${(r.head || '').slice(0, 7) || 'detached'})` : '-')
const WORKTREE_CAP = 40
const worktrees = {
  summary: 'git worktrees across repos: branch, dirty, prunable, missing',
  collect: () => collectWorktrees(),
  columns: [
    { head: 'REPO', get: r => r.repo },
    { head: 'BRANCH', get: branchLabel },
    { head: 'STATE', get: worktreeState },
    { head: 'PATH', get: r => r.path },
  ],
  filters: {
    repo: { arg: '<text>', parse: text, test: (r, v) => lower(r.repo).includes(v) || lower(r.repoPath).includes(v), help: 'repo name or path contains text' },
    dirty: { test: r => r.dirtyCount > 0, help: 'has uncommitted changes' },
    linked: { test: r => !r.isMain, help: 'linked worktrees only (not the main checkout)' },
    prunable: { test: r => r.prunable, help: 'git reports it as prunable' },
    missing: { test: r => !r.exists, help: 'registered, but the folder is gone' },
    grep: { arg: '<text>', parse: text, test: (r, v) => [r.repo, r.branch, r.path].some(x => lower(x).includes(v)), help: 'repo, branch or path contains text' },
  },
  sorts: {
    repo: (a, b) => a.repo.localeCompare(b.repo) || a.path.localeCompare(b.path),
    branch: (a, b) => (a.branch || '').localeCompare(b.branch || ''),
    dirty: (a, b) => (b.dirtyCount || 0) - (a.dirtyCount || 0),
    path: (a, b) => a.path.localeCompare(b.path),
  },
  dashboard({ rows, totals }) {
    title('worktrees', `${plural(totals.worktrees, 'worktree')} in ${plural(totals.repos, 'repo')}`)
    heading('SUMMARY', 'repos under standard project folders, MAMEMOP_REPO_ROOTS, agent projects and this folder')
    stat('repos', totals.repos)
    stat('worktrees', totals.worktrees)
    stat('linked', totals.linked, totals.worktrees ? bar(totals.linked / totals.worktrees) : '')
    stat('dirty', totals.dirty ? yellow(totals.dirty) : dim(0), totals.worktrees ? bar(totals.dirty / totals.worktrees) : '')
    stat('prunable', totals.prunable ? red(totals.prunable) : dim(0))
    stat('missing', totals.missing ? red(totals.missing) : dim(0))
    heading('WORKTREES', 'grouped by repo')
    if (!rows.length) none()
    else grid([
      { head: 'REPO', get: r => r.isMain ? r.repo : dim('└─') },
      { head: 'BRANCH', get: branchLabel },
      { head: 'STATE', get: worktreeState },
      { head: 'PATH', get: r => clip(r.path, 72) },
    ], rows.slice(0, WORKTREE_CAP))
    if (rows.length > WORKTREE_CAP) note(`+${rows.length - WORKTREE_CAP} more → mamemop worktrees --all`)
    const dirtyLinked = rows.filter(r => !r.isMain && r.dirtyCount > 0).length
    findings([
      ...(totals.missing ? [['bad', `${plural(totals.missing, 'worktree')} registered but the folder is gone`, 'mamemop worktrees --missing']] : []),
      ...(totals.prunable ? [['warn', `${plural(totals.prunable, 'worktree')} can be pruned`, 'git worktree prune (inside the repo)']] : []),
      ...(totals.dirty ? [['warn', `${plural(totals.dirty, 'worktree')} with uncommitted changes${dirtyLinked ? ` (${dirtyLinked} linked)` : ''}`, 'mamemop worktrees --dirty']] : []),
    ])
  },
}

// ---- plugins ----
const pluginState = r => r.enabled == null ? dim('not stated') : r.enabled ? green('enabled') : yellow('disabled')
const plugins = {
  summary: 'plugins and extensions per agent: state, version, size on disk',
  collect: collectPlugins,
  columns: [
    { head: 'AGENT', get: r => r.agent },
    { head: 'NAME', get: r => r.name },
    { head: 'MARKETPLACE', get: r => r.marketplace || dim('-') },
    { head: 'STATE', get: pluginState },
    { head: 'VERSION', get: r => r.version ? clip(r.version, 16) : dim('-') },
    { head: 'SIZE', get: r => r.onDisk ? human(r.size) : dim('-'), right: true },
    { head: 'PATH', get: r => r.path || dim('not on disk') },
  ],
  filters: {
    agent: { arg: '<agent>', parse: agentId, test: (r, v) => r.agent === v, help: 'plugins of agent (cc, cx, pi, oc, ag)' },
    enabled: { test: r => r.enabled, help: 'enabled plugins' },
    disabled: { test: r => r.enabled === false, help: 'disabled plugins' },
    grep: { arg: '<text>', parse: text, test: (r, v) => lower(r.name).includes(v) || lower(r.marketplace).includes(v), help: 'name or marketplace contains text' },
  },
  sorts: {
    agent: (a, b) => a.agent.localeCompare(b.agent) || byName(a, b),
    name: byName,
    size: (a, b) => b.size - a.size,
  },
  dashboard({ rows, totals }) {
    title('plugins', `${totals.total} total · ${human(totals.storeSize)} on disk`)
    heading('BY AGENT')
    if (!rows.length) none()
    for (const [agent, n] of count(rows, r => r.agent)) {
      const mine = rows.filter(r => r.agent === agent), off = mine.filter(r => r.enabled === false).length, unsaid = mine.filter(r => r.enabled == null).length
      stat(agent, n, `${bar(n / totals.total)} ${dim(`${n - off - unsaid} enabled${off ? ` · ${off} disabled` : ''}${unsaid ? ` · ${unsaid} not stated` : ''}`)}`)
    }
    heading('STATE', `store ${human(totals.storeSize)} in ${tilde(path.join(claudeConfigDir(), 'plugins'))}`)
    stat('enabled', totals.enabled, totals.total ? bar(totals.enabled / totals.total) : '')
    stat('disabled', totals.disabled ? yellow(totals.disabled) : dim(0), totals.total ? bar(totals.disabled / totals.total) : '')
    const stale = rows.filter(r => r.enabled === false && r.onDisk)
    findings([
      ...(stale.length ? [['warn', `${plural(stale.length, 'disabled plugin')} still on disk (${human(stale.reduce((sum, r) => sum + r.size, 0))})`, 'mamemop plugins --disabled']] : []),
      ...(totals.disabled > stale.length ? [['info', `${plural(totals.disabled - stale.length, 'disabled plugin')} only listed in settings, no files on disk`, 'mamemop clean --kind disabled-plugin']] : []),
    ])
  },
}

// ---- mcp ----
// A server target is a URL or a command line and can carry a credential. URLs lose userinfo and query string;
// a command line keeps its program, and is cut at the first secret-looking argument (flag or header name stays, value never).
const SECRET_WORD = /[\w-]*(?:key|token|secret|passw|auth|bearer|credential|cookie)[\w-]*/i
const TOKEN_SHAPE = /\b(?:sk|pk|ghp|gho|ghs|ghu|xox[a-z])[-_][A-Za-z0-9_-]{10,}/g
export function safeTarget(target) {
  if (typeof target !== 'string') return target
  const clean = redactInline(target).replace(/\/\/[^/@\s]+@/g, '//').replace(/\?\S*/g, '?…').replace(TOKEN_SHAPE, '<redacted>')
  const gap = clean.search(/\s/)
  if (gap < 0) return clean
  const program = clean.slice(0, gap), args = clean.slice(gap), hit = SECRET_WORD.exec(args)
  return hit ? `${program}${args.slice(0, hit.index + hit[0].length)} <redacted>` : clean
}
const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i
const mcpStatus = r => r.enabled ? green('enabled') : yellow('disabled')
const mcpRows = () => { const data = collectMcp(); return { ...data, rows: data.rows.map(r => ({ ...r, target: safeTarget(r.target) })) } }
const mcp = {
  summary: 'MCP servers per agent: transport, target, status, env key names',
  collect: mcpRows,
  columns: [
    { head: 'AGENT', get: r => r.agent },
    { head: 'SCOPE', get: r => r.scope },
    { head: 'NAME', get: r => r.name },
    { head: 'TRANSPORT', get: r => r.transport },
    { head: 'TARGET', get: r => r.target || dim('-') },
    { head: 'STATUS', get: mcpStatus },
    { head: 'ENV KEYS', get: r => r.envKeys.join(',') || dim('-') },
    { head: 'FILE', get: r => r.file },
  ],
  filters: {
    agent: { arg: '<agent>', parse: anyAgent, test: (r, v) => r.agent === v, help: 'servers of agent (cc, cx, pi, oc, ag, cursor)' },
    scope: { arg: '<text>', parse: text, test: (r, v) => lower(r.scope).includes(v), help: 'scope contains text (global, project)' },
    enabled: { test: r => r.enabled, help: 'enabled servers' },
    disabled: { test: r => !r.enabled, help: 'disabled servers' },
    grep: { arg: '<text>', parse: text, test: (r, v) => lower(r.name).includes(v) || lower(r.target).includes(v), help: 'name or target contains text' },
  },
  sorts: {
    agent: (a, b) => a.agent.localeCompare(b.agent) || byName(a, b),
    name: byName,
  },
  dashboard({ rows, totals, malformed }) {
    title('mcp', `${plural(totals.total, 'server')}`)
    heading('SERVERS', 'env shows key names only, never values')
    if (!rows.length) none()
    else grid([
      { head: 'AGENT', get: r => r.agent },
      { head: 'SCOPE', get: r => r.scope },
      { head: 'NAME', get: r => r.name },
      { head: 'TRANSPORT', get: r => r.transport },
      { head: 'TARGET', get: r => r.target ? clip(r.target, 48) : dim('-') },
      { head: 'STATUS', get: mcpStatus },
      { head: 'ENV', get: r => !r.envKeys.length ? dim('-') : r.envKeys.join(',').length <= 32 ? r.envKeys.join(',') : plural(r.envKeys.length, 'key') },
    ], rows)
    heading('BY AGENT')
    if (!rows.length) none()
    for (const [agent, n] of Object.entries(totals.byAgent).sort((a, b) => b[1] - a[1])) {
      const off = rows.filter(r => r.agent === agent && !r.enabled).length
      stat(agent, n, `${bar(n / totals.total)}${off ? ' ' + dim(`${off} disabled`) : ''}`)
    }
    const serverFindings = rows.flatMap(r => {
      const secret = r.envKeys.filter(k => SECRET_NAME.test(k)), label = `${r.name} (${r.agent})`
      return [
        ...(secret.length ? [['warn', `${label} keeps secret-looking env keys in ${r.file}: ${secret.join(', ')}`]] : []),
        ...(r.envKeys.length && !secret.length ? [['info', `${label} is passed ${plural(r.envKeys.length, 'env key')}`, `mamemop mcp --grep ${lower(r.name)}`]] : []),
        ...(!r.enabled ? [['info', `${label} is configured but disabled`, 'mamemop mcp --disabled']] : []),
      ]
    }).sort((a, b) => (a[0] === 'warn' ? 0 : 1) - (b[0] === 'warn' ? 0 : 1))
    const differing = new Map()
    for (const r of rows) if (r.differs.length) differing.set(r.name, PARTS.filter(p => r.differs.includes(p) || differing.get(r.name)?.includes(p)))
    const drift = differing.size ? [['info', `set up differently in different places: ${[...differing].map(([name, parts]) => `${name} (${parts.join(', ')})`).join('; ')}`, 'mamemop tui']] : []
    findings([...malformed.map(file => ['bad', `malformed JSON in ${file}`]), ...drift, ...serverFindings])
  },
}

// ---- bloat ----
const BLOAT_KINDS = ['skill', 'instruction', 'mcp']
const bloatBadge = r => r.kind === 'skill' ? (r.status === 'leak' ? red('leak') : green('expected')) : r.kind === 'instruction' ? cyan(r.scope) : dim('unmeasured')
const bloatName = r => r.kind === 'mcp' ? `${r.name} (${r.count})` : r.shared ? `${r.name} (shared)` : r.name
const percent = (part, whole) => whole ? Math.floor(part / whole * 100) : 0
const bloat = {
  summary: 'what every turn costs: bytes and tokens loaded before you type',
  collect: () => collectBloat(),
  columns: [
    { head: 'KIND', get: r => r.kind },
    { head: 'AGENT', get: r => r.agent },
    { head: 'NAME', get: bloatName },
    { head: 'BYTES', get: r => r.bytes == null ? dim('-') : num(r.bytes), right: true },
    { head: 'TOKENS', get: r => r.tokens == null ? dim('-') : num(r.tokens), right: true },
    { head: 'STATUS', get: bloatBadge },
  ],
  filters: {
    agent: { arg: '<agent>', parse: anyAgent, test: (r, v) => r.agent === v, help: 'loaded by agent (cc, cx, pi, oc, ag, cursor)' },
    kind: { arg: `<${BLOAT_KINDS.join('|')}>`, parse: oneOf(BLOAT_KINDS), test: (r, v) => r.kind === v, help: 'kind of per-turn load' },
    leak: { test: r => r.status === 'leak', help: 'user-only skills a model still loads' },
    grep: { arg: '<text>', parse: text, test: (r, v) => lower(r.name).includes(v), help: 'name contains text' },
  },
  sorts: {
    bytes: (a, b) => (b.bytes ?? -1) - (a.bytes ?? -1),
    tokens: (a, b) => (b.tokens ?? -1) - (a.tokens ?? -1),
    name: byName,
    agent: (a, b) => a.agent.localeCompare(b.agent) || (b.bytes ?? -1) - (a.bytes ?? -1),
  },
  defaultSort: 'bytes',
  dashboard({ rows, agents, totals }) {
    const active = a => a.totalBytes > 0 || a.mcpCount > 0, largest = Math.max(1, ...agents.map(a => a.totalTokens))
    title('bloat', `~${num(totals.totalTokens)} tok/turn measured${totals.leakedTokens ? ` · ~${num(totals.leakedTokens)} leaked` : ''}`)
    heading('PER-TURN FOOTPRINT', 'skill catalog + instruction files; tokens ≈ bytes / 4')
    grid([
      { head: 'AGENT', get: a => a.agent },
      { head: 'BYTES', get: a => active(a) ? num(a.totalBytes) : dim('-'), right: true },
      { head: 'EST TOK', get: a => active(a) ? num(a.totalTokens) : dim('-'), right: true },
      { head: '', get: a => bar(a.totalTokens / largest, 16) },
      { head: 'LEAKED TOK', get: a => !active(a) ? dim('-') : a.leakedTokens ? red(num(a.leakedTokens)) : dim(0), right: true },
      { head: 'LEAKED %', get: a => !active(a) ? dim('-') : a.leakedTokens ? red(percent(a.leakedTokens, a.totalTokens) + '%') : dim('0%'), right: true },
      { head: 'SKILLS', get: a => active(a) ? a.expectedSkills : dim('-'), right: true },
      { head: 'INSTR', get: a => a.instructionBytes ? human(a.instructionBytes) : dim('-'), right: true },
      { head: 'MCP', get: a => a.mcpCount || dim('-'), right: true },
    ], agents)
    note('SKILLS = expected (model-invocable) skills · agents showing - gave no skill list (mamemop skills)')
    heading('TOP HEAVIEST', 'largest single per-turn items')
    const top = rows.filter(r => typeof r.bytes === 'number').sort((a, b) => b.bytes - a.bytes).slice(0, 8)
    if (!top.length) none()
    else grid([
      { head: 'NAME', get: r => clip(r.name, 36) },
      { head: 'AGENT', get: r => r.agent },
      { head: 'BYTES', get: r => num(r.bytes), right: true },
      { head: 'TOKENS', get: r => num(r.tokens), right: true },
      { head: '', get: r => bar(r.bytes / top[0].bytes, 12) },
      { head: 'STATUS', get: bloatBadge },
    ], top)
    findings([
      ...agents.filter(a => a.leakedSkills).map(a => ['bad', `${a.agent} loads ${plural(a.leakedSkills, 'user-only skill')} (~${num(a.leakedTokens)} tok/turn, ${percent(a.leakedTokens, a.totalTokens)}% of its prompt overhead)`, `mamemop bloat --leak --agent ${a.agent}`]),
      ...agents.filter(a => a.mcpCount).map(a => ['info', `${a.agent} also sends tool schemas for ${plural(a.mcpCount, 'MCP server')} every turn (not measured)`, 'mamemop mcp']),
    ])
  },
}

// ---- audit ----
const SEVERITIES = ['bad', 'warn', 'info']
const severityPaint = { bad: red, warn: yellow, info: dim }
const audit = {
  summary: 'checks: secrets, leaked skills, broken links, orphans, risky skills',
  collect: () => collectAudit(),
  columns: [
    { head: 'SEVERITY', get: r => severityPaint[r.severity](r.severity) },
    { head: 'CATEGORY', get: r => r.category },
    { head: 'TARGET', get: r => r.target },
    { head: 'SUMMARY', get: r => r.summary + (r.heuristic ? dim(' [heuristic]') : '') },
  ],
  filters: {
    severity: { arg: `<${SEVERITIES.join('|')}>`, parse: oneOf(SEVERITIES), test: (r, v) => r.severity === v, help: 'severity of the check' },
    category: { arg: '<text>', parse: text, test: (r, v) => lower(r.category).includes(v), help: 'category contains text (secret, leak, symlink, duplicate, orphan, …)' },
    grep: { arg: '<text>', parse: text, test: (r, v) => lower(r.summary).includes(v) || lower(r.target).includes(v), help: 'summary or target contains text' },
  },
  sorts: {
    severity: (a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity),
    category: (a, b) => a.category.localeCompare(b.category),
    target: (a, b) => a.target.localeCompare(b.target),
  },
  defaultSort: 'severity',
  dashboard({ rows, totals }) {
    title('audit', totals.total ? `${totals.bad} bad · ${totals.warn} warn · ${totals.info} info` : 'all checks passed')
    heading('SEVERITY')
    for (const level of SEVERITIES) stat(severityPaint[level](level), totals[level] ? severityPaint[level](totals[level]) : dim(0), totals.total ? bar(totals[level] / totals.total) : '')
    heading('BY CATEGORY')
    if (!rows.length) none()
    for (const [category, n] of count(rows, r => r.category)) stat(category, n, bar(n / totals.total))
    findings([...rows].sort(audit.sorts.severity).map(r => [r.severity, (r.category === 'skill-risk' ? `${r.target}: ` : '') + r.summary + (r.heuristic ? dim(' [heuristic]') : ''), r.hint]))
    if (rows.some(r => r.heuristic)) note('  [heuristic] = pattern match, may be a false positive')
  },
}

// ---- diff ----
const DIFF_KINDS = ['skill', 'hook', 'app', 'plugin', 'mcp', 'project'], CHANGES = ['added', 'removed', 'changed']
const changePaint = { added: green, removed: red, changed: yellow }
const changeLabel = r => changePaint[r.change]({ added: '+ added', removed: '- removed', changed: '~ changed' }[r.change])
const shown = value => value == null ? dim('-') : clip(typeof value === 'string' ? value : JSON.stringify(value), 44)
const diffColumns = [
  { head: 'KIND', get: r => r.kind },
  { head: 'CHANGE', get: changeLabel },
  { head: 'NAME', get: r => clip(r.name, 64) },
  { head: 'BEFORE', get: r => shown(r.before) },
  { head: 'AFTER', get: r => shown(r.after) },
]
const DIFF_CAP = 30
const diff = {
  summary: 'what changed since the saved snapshot',
  flags: { save: 'save the current state as the new baseline snapshot' },
  collect: opts => {
    let data
    try {
      data = collectDiff({ save: !!opts.save })
    } catch (error) {
      if (error instanceof InvalidSnapshotDirectoryError) fail(error.message)
      throw error
    }
    return { ...data, rows: data.rows.map(r => r.kind === 'mcp' ? { ...r, before: safeTarget(r.before), after: safeTarget(r.after) } : r) }
  },
  columns: diffColumns,
  filters: {
    kind: { arg: `<${DIFF_KINDS.join('|')}>`, parse: oneOf(DIFF_KINDS), test: (r, v) => r.kind === v, help: 'kind of thing that changed' },
    change: { arg: `<${CHANGES.join('|')}>`, parse: oneOf(CHANGES), test: (r, v) => r.change === v, help: 'kind of change' },
    grep: { arg: '<text>', parse: text, test: (r, v) => lower(r.name).includes(v), help: 'name contains text' },
  },
  sorts: {
    kind: (a, b) => DIFF_KINDS.indexOf(a.kind) - DIFF_KINDS.indexOf(b.kind) || byName(a, b),
    change: (a, b) => CHANGES.indexOf(a.change) - CHANGES.indexOf(b.change) || byName(a, b),
    name: byName,
  },
  json: (data, rows, filtered) => filtered ? rows : data,
  dashboard({ baselineAt, currentAt, initialized, saved, rows, totals }) {
    title('diff', initialized ? 'first snapshot saved' : `${plural(totals.total, 'change')} since ${stamp(baselineAt)}`)
    heading('SNAPSHOT', 'kept in the temp cache; mamemop diff --save replaces it')
    field('baseline', initialized ? dim('none before this run') : stamp(baselineAt))
    field('now', stamp(currentAt) + (saved ? dim(initialized ? '  saved as the first baseline' : '  saved as the new baseline') : ''))
    heading('CHANGES')
    for (const change of CHANGES) stat(changePaint[change](change), totals[change] ? changePaint[change](totals[change]) : dim(0), totals.total ? bar(totals[change] / totals.total) : '')
    if (rows.length) {
      heading('WHAT CHANGED')
      table(diffColumns, [...rows].sort(diff.sorts.kind).slice(0, DIFF_CAP), { indent: '  ' })
      if (rows.length > DIFF_CAP) note(`+${rows.length - DIFF_CAP} more → mamemop diff --all`)
    }
    findings(initialized
      ? [['ok', 'first snapshot saved: run mamemop diff again later to see what changed']]
      : !totals.total ? [['ok', `no changes since ${stamp(baselineAt)}`]]
      : [['warn', `${plural(totals.total, 'change')} since ${stamp(baselineAt)}`, saved ? 'baseline updated' : 'mamemop diff --save accepts them as the new baseline']])
  },
}

// ---- clean / fix: plan first, apply only on request ----
const DRY_RUN = () => yellow('DRY RUN')
const dryNote = () => `${yellow('dry-run')} — nothing changed · run with --apply to execute with backup`
const sizeOf = r => r.sizeBytes == null ? dim('-') : human(r.sizeBytes)

function planView(name, what) {
  return ({ rows, totals }) => {
    title(name, `${totals.applicable} planned${totals.blocked ? ` · ${totals.blocked} blocked` : ''} · nothing changed`, DRY_RUN())
    heading('PLAN', 'what --apply would do')
    const most = Math.max(1, ...Object.values(totals.byKind))
    grid([
      { head: 'KIND', get: ([kind, n]) => n ? kind : dim(kind) },
      { head: 'ACTIONS', get: ([, n]) => n || dim(0), right: true },
      { head: '', get: ([, n]) => bar(n / most, 12) },
      { head: 'WHAT', get: ([kind]) => dim(what[kind]) },
    ], Object.entries(totals.byKind))
    heading('TARGETS', 'first 3 of each kind')
    const sample = Object.keys(totals.byKind).flatMap(kind => {
      const mine = rows.filter(r => r.kind === kind && !r.blocked)
      return [...mine.slice(0, 3), ...(mine.length > 3 ? [{ kind: '', target: dim(`+${mine.length - 3} more`), detail: dim(`mamemop ${name} --kind ${kind}`) }] : [])]
    })
    if (!sample.length) none()
    else grid([
      { head: 'KIND', get: r => r.kind },
      { head: 'TARGET', get: r => clip(r.target, 56) },
      { head: 'DETAIL', get: r => clip(r.detail, 64) },
    ], sample)
    const blocked = rows.filter(r => r.blocked)
    if (blocked.length) {
      heading('BLOCKED', 'never applied; needs a human decision')
      grid([
        { head: 'KIND', get: r => r.kind },
        { head: 'TARGET', get: r => clip(r.target, 56) },
        { head: 'WHY', get: r => yellow(r.blocked) },
      ], blocked)
    }
    findings([
      ...(totals.applicable ? [['warn', `${plural(totals.applicable, 'action')} ready`, `mamemop ${name} --all lists every one`]] : []),
      ...(blocked.length ? [['info', `${plural(blocked.length, 'item')} blocked and left alone`]] : []),
      ...(!rows.length ? [['ok', `nothing to ${name}`]] : []),
    ])
    heading('SAFETY')
    note(`--apply first copies every file it touches to ${tilde(BACKUP_ROOT)}/<id>`)
    note('undo with mamemop backup --restore <id> --apply')
    note('rollback backups are exact private copies (mode 600) and can hold secrets; only backup --apply exports are redacted')
  }
}

function applyPlan(name, rows, opts) {
  const result = guard(() => executePlan(rows, { apply: true, label: name }))
  const by = state => result.results.filter(r => r.status === state)
  const applied = by('applied'), blocked = by('skipped-blocked'), failed = by('failed')
  const id = result.backupDir ? path.basename(result.backupDir) : null, restore = id ? `mamemop backup --restore ${id} --apply` : null
  if (failed.length) process.exitCode = 1
  if (opts.json) return jsonOut({ applied: true, counts: { applied: applied.length, skipped: blocked.length, failed: failed.length }, backupId: id, backupDir: result.backupDir, restore, results: result.results })
  title(name, `${applied.length} applied · ${blocked.length} skipped · ${failed.length} failed`, failed.length ? red('APPLIED WITH ERRORS') : applied.length ? green('APPLIED') : yellow('NOTHING TO APPLY'))
  heading('RESULT')
  stat('applied', applied.length ? green(applied.length) : dim(0))
  stat('skipped (blocked)', blocked.length ? yellow(blocked.length) : dim(0))
  stat('failed', failed.length ? red(failed.length) : dim(0))
  if (failed.length) {
    heading('FAILED')
    for (const r of forOutput(failed)) finding('bad', `${r.target}: ${r.error || 'unknown error'}`)
  }
  heading('ROLLBACK')
  if (!id) return note(rows.length ? 'nothing was changed, so no backup was written' : `nothing to ${name}: no changes, no backup`)
  field('backup', tilde(result.backupDir))
  field('restore', restore)
  footer(`${failed.length ? `finished with errors — ${failed.length} failed, ` : 'done — '}${plural(applied.length, 'action')} applied · undo: ${restore}`)
}

const planCommand = ({ name, summary, kinds, plan, what, applyHelp, sizes }) => {
  const sorts = {
    kind: (a, b) => kinds.indexOf(a.kind) - kinds.indexOf(b.kind) || a.target.localeCompare(b.target),
    target: (a, b) => a.target.localeCompare(b.target),
    ...(sizes ? { size: (a, b) => (b.sizeBytes ?? -1) - (a.sizeBytes ?? -1) } : {}),
  }
  return {
    summary,
    flags: { apply: applyHelp },
    notes: [`Dry-run by default: without --apply, mamemop ${name} only prints the plan and changes nothing.`, `--apply runs the selected actions (filters narrow them) after copying every touched file to ${tilde(BACKUP_ROOT)}/<id>.`, 'Undo with mamemop backup --restore <id> --apply.'],
    collect: () => guard(plan),
    columns: [
      { head: 'KIND', get: r => r.kind },
      { head: 'TARGET', get: r => r.target },
      { head: 'ACTION', get: r => r.summary },
      ...(sizes ? [{ head: 'SIZE', get: sizeOf, right: true }] : []),
      { head: 'STATE', get: r => r.blocked ? yellow(`blocked: ${r.blocked}`) : dim('planned') },
    ],
    filters: {
      kind: { arg: `<${kinds.join('|')}>`, parse: oneOf(kinds), test: (r, v) => r.kind === v, help: `kind of ${name} action` },
      grep: { arg: '<text>', parse: text, test: (r, v) => lower(r.target).includes(v) || lower(r.summary).includes(v), help: 'target or action contains text' },
    },
    sorts,
    json: (data, rows) => rows.map(publicAction),
    hint: dryNote,
    tableNote: dryNote,
    dashboard: planView(name, what),
    apply: (rows, opts) => applyPlan(name, rows, opts),
  }
}

const clean = planCommand({
  name: 'clean',
  summary: 'remove leftovers: dead projects, broken links, orphan hooks, disabled plugins',
  kinds: CLEAN_KINDS,
  plan: () => planClean(),
  sizes: true,
  applyHelp: 'apply the planned clean actions (creates an automatic rollback backup first)',
  what: {
    'dead-project': 'forget Codex projects whose folder is gone',
    'broken-symlink': 'remove skill symlinks that point nowhere',
    'orphan-hook': 'remove ~/.codex scripts that no Codex setting uses and no installed app owns',
    'disabled-plugin': 'drop disabled plugins from Claude Code settings',
  },
})

const fix = planCommand({
  name: 'fix',
  summary: 'repair wiring: missing links, duplicate skills, instruction sync',
  kinds: FIX_KINDS,
  plan: () => planFix(),
  applyHelp: 'apply the planned fixes (creates an automatic rollback backup first)',
  what: {
    'missing-link': 'link skills into agents that cannot see them',
    'duplicate-skill': 'replace identical skill copies with a symlink',
    'sync-instructions': 'link CLAUDE.md and AGENTS.md to one file',
  },
})

// ---- backup ----
const RESTORE_ACTION = { file: 'restore file', dir: 'restore folder', symlink: 'restore symlink', remove: 'remove (did not exist before)' }
const restoreGrid = rows => rows.length ? grid([
  { head: 'PATH', get: r => r.path },
  { head: 'ACTION', get: r => r.restoreTo === 'remove' ? yellow(RESTORE_ACTION.remove) : RESTORE_ACTION[r.restoreTo] || r.restoreTo },
], rows) : none()
const exportGrid = rows => grid([
  { head: 'KIND', get: r => r.kind },
  { head: 'SOURCE', get: r => r.source },
  { head: 'SIZE', get: r => human(r.bytes), right: true },
  { head: 'SECRETS', get: r => r.redacted ? yellow('values redacted') : dim('-') },
], rows)

function backupRestore(opts) {
  const apply = !!opts.apply
  const result = guard(() => restoreBackup({ id: opts.restore, apply }))
  const id = singleLine(opts.restore)
  const rows = result.rows.map(r => ({ ...r, path: tilde(r.path) }))
  if (opts.json) return jsonOut({ applied: result.applied, id: result.id, backupDir: result.backupDir, rows })
  title('backup', `restore ${id} · ${plural(rows.length, 'path')}${apply ? '' : ' · nothing changed'}`, apply ? green('RESTORED') : DRY_RUN())
  heading(apply ? 'RESTORED' : 'RESTORE PREVIEW', apply ? 'each path is back to its state before the change' : 'what --apply would put back')
  restoreGrid(forOutput(rows))
  if (apply) return footer(`done — ${plural(rows.length, 'path')} restored from ${singleLine(tilde(result.backupDir))}`)
  heading('SAFETY')
  note('restore overwrites the current state of these paths and does not take a new backup')
  console.log(`\n  ${yellow('dry-run')} — nothing changed · run mamemop backup --restore ${id} --apply to execute`)
}

function backupExport(opts) {
  const result = guard(() => createExportBackup({ apply: true }))
  if (opts.json) return jsonOut(result)
  title('backup', `${plural(result.rows.length, 'file')} written`, green('EXPORTED'))
  heading('EXPORTED', 'secrets redacted, credential files excluded')
  exportGrid(forOutput(result.rows))
  heading('SAVED TO')
  field('path', tilde(result.backupDir))
  field('id', result.id)
  footer('done — a reference copy to read or diff; it is not a rollback backup, so --restore does not accept it')
}

function backupOverview(opts) {
  const backups = forOutput(guard(() => listBackups())), preview = guard(() => createExportBackup())
  if (opts.json) return jsonOut({ backupRoot: BACKUP_ROOT, backups, exportPreview: preview.rows })
  title('backup', `${backups.length} saved · export preview`)
  heading('SAVED BACKUPS', tilde(BACKUP_ROOT))
  if (!backups.length) note('none yet — clean --apply and fix --apply write a rollback backup here before changing anything')
  else grid([
    { head: 'ID', get: r => r.id },
    { head: 'KIND', get: r => r.kind === 'rollback' ? cyan(r.kind) : r.kind },
    { head: 'LABEL', get: r => r.label },
    { head: 'CREATED', get: r => stamp(r.createdAt) },
    { head: 'ITEMS', get: r => r.itemCount, right: true },
    { head: 'SIZE', get: r => human(r.size), right: true },
  ], backups)
  heading('EXPORT PREVIEW', 'what mamemop backup --apply will save')
  exportGrid(forOutput(preview.rows))
  note(`${human(preview.rows.reduce((sum, r) => sum + r.bytes, 0))} in ${plural(preview.rows.length, 'file')} · secrets are redacted: env values and MCP env/header values become <REDACTED>`)
  note('credential files are excluded: no auth, token or keychain file is ever copied')
  const rollbacks = backups.filter(r => r.kind === 'rollback')
  findings(rollbacks.length ? [['info', `${plural(rollbacks.length, 'rollback backup')} can be restored`, `mamemop backup --restore ${rollbacks[0].id}`]] : [['ok', 'nothing to restore']])
  console.log(`\n  ${yellow('dry-run')} — nothing written · run with --apply to write this export`)
  note('restore: mamemop backup --restore <id> previews · add --apply to execute (overwrites current paths, no new backup)   help: mamemop backup --help')
}

const backup = {
  summary: 'rollback backups: list, restore (overwrites; no new backup), or write a redacted export',
  flags: {
    apply: 'write a redacted export (not a rollback backup) or apply --restore',
    restore: { arg: '<id>', help: 'preview restoring a rollback backup; with --apply, overwrites current paths without a new backup' },
  },
  notes: [
    'Dry-run by default: without --apply nothing is written or restored.',
    `Backups live in ${tilde(BACKUP_ROOT)}. Only rollback backups (written by clean --apply and fix --apply) can be restored.`,
    'Restoring (--restore --apply) overwrites current paths and does not take a new backup; only clean --apply and fix --apply save an automatic rollback backup first.',
  ],
  run: (args, opts) => opts.restore !== undefined ? backupRestore(opts) : opts.apply ? backupExport(opts) : backupOverview(opts),
}

// ---- registry ----
export const LIST_FLAGS = {
  all: { help: 'print every row as a table' },
  sort: { arg: '<key>', help: 'sort the table' },
  reverse: { help: 'reverse the order' },
  limit: { arg: '<n>', help: 'keep the first n rows' },
}
const jsonOut = value => console.log(JSON.stringify(forOutput(value), null, 1))

// Checks every filter, sort and limit value before anything is collected, then returns the row selector.
function selector(spec, opts) {
  const tests = []
  for (const [name, filter] of Object.entries(spec.filters)) {
    if (opts[name] === undefined) continue
    const value = filter.arg ? filter.parse(opts[name].toLowerCase()) : true
    tests.push(row => filter.test(row, value))
  }
  const key = opts.sort ?? spec.defaultSort
  if (key !== undefined && !Object.hasOwn(spec.sorts, key)) fail(`unknown sort key "${key}" (use ${Object.keys(spec.sorts).join(', ')})`)
  if (opts.limit !== undefined && !/^[1-9]\d*$/.test(opts.limit)) fail(`--limit needs a positive number, got "${opts.limit}"`)
  return rows => {
    rows = rows.filter(row => tests.every(test => test(row)))
    if (key) rows.sort(spec.sorts[key])
    if (opts.reverse) rows.reverse()
    return opts.limit === undefined ? rows : rows.slice(0, +opts.limit)
  }
}

// Optional spec hooks: json(data, rows, filtered) shapes --json, apply(rows, opts) executes a plan,
// hint() adds a dashboard footer line, tableNote() a line under the table (functions, so colour is decided at print time).
function runList(name, spec, opts) {
  const tableMode = [...Object.keys(spec.filters), ...Object.keys(LIST_FLAGS)].some(flag => opts[flag] !== undefined)
  const select = selector(spec, opts), data = spec.collect(opts), rows = select(data.rows)
  if (spec.apply && opts.apply) return spec.apply(rows, opts)
  if (opts.json) return jsonOut(spec.json ? spec.json(data, rows, tableMode) : rows)
  if (!tableMode) {
    spec.dashboard(forOutput(data))
    const filters = Object.entries(spec.filters).map(([flag, f]) => `--${flag}${f.arg ? ' ' + f.arg : ''}`).join(' ')
    footer(`table: --all   sort: --sort ${Object.keys(spec.sorts).join('|')}   help: mamemop ${name} --help`)
    console.log(dim(`  filter: ${filters}`))
    return spec.hint ? console.log('  ' + spec.hint()) : undefined
  }
  table(spec.columns, forOutput(rows))
  if (spec.legend && rows.length && process.stdout.isTTY) console.log('\n' + spec.legend())
  if (spec.tableNote) console.log('\n' + spec.tableNote())
}

const list = (name, spec) => ({ ...spec, run: (args, opts) => runList(name, spec, opts) })

// `json` keeps the original six keys untouched and adds the newer inventories next to them.
function inventoryWithMaskedUsage() {
  const data = collectAll()
  // Usage is keyed by skill name. Combine counts when masked names coincide.
  const usage = Object.create(null)
  for (const [name, count] of Object.entries(data.usage)) {
    const key = singleLine(name)
    usage[key] = (usage[key] || 0) + count
  }
  return { ...data, usage }
}

const everything = () => ({
  ...inventoryWithMaskedUsage(),
  here: collectHere(),
  worktrees: collectWorktrees(),
  plugins: collectPlugins(),
  mcp: mcpRows(),
  bloat: collectBloat(),
  audit: collectAudit(),
})

export const COMMANDS = {
  status: list('status', status),
  tui: {
    summary: 'browse everything interactively, with plain-English explanations',
    flags: { theme: { arg: `<${THEMES.join('|')}>`, help: 'start in this theme, without saving it' } },
    hiddenOptions: ['json'], // --json is rejected by tui, so its help must not offer it
    notes: [
      'Needs a terminal of at least 110 x 24. The other commands work at any size.',
      '↑ ↓ move, Enter or → opens, ← goes back, Space explains the selected item, Tab switches scope, / searches, q quits.',
      'Read-only until you confirm a change. f previews a fix, Enter or y applies it (Esc cancels), u undoes the last change.',
      'r refreshes and asks Codex what it loads; Codex is never started otherwise.',
      't switches the theme and saves its name in ~/.config/mamemop/theme, or under XDG_CONFIG_HOME when that is set.',
      'The theme comes from --theme, then MAMEMOP_THEME, then the saved one, then bean.',
    ],
    run(args, opts) {
      if (opts.json) fail('tui has no JSON output (use mamemop json)')
      if (opts.theme !== undefined && !isTheme(opts.theme)) fail(`unknown theme "${opts.theme}" (use ${THEMES.join(', ')})`)
      if (!process.stdin.isTTY || !process.stdout.isTTY) fail('tui needs an interactive terminal (TTY)')
      runTui({ color: !opts['no-color'] && !process.env.NO_COLOR, theme: opts.theme })
    },
  },
  here: list('here', here),
  skills: list('skills', skills),
  skill: {
    summary: 'one skill: real dir, links, which agents load it, what removing it breaks',
    args: ['name'],
    run([name], opts) {
      const { row, similar } = collectSkill(name)
      if (!row) fail(`no skill named "${name}"${similar.length ? ` (similar: ${similar.join(', ')})` : ''}`)
      opts.json ? jsonOut(row) : skillView(forOutput(row))
    },
  },
  hooks: list('hooks', hooks),
  apps: list('apps', apps),
  plugins: list('plugins', plugins),
  mcp: list('mcp', mcp),
  worktrees: list('worktrees', worktrees),
  bloat: list('bloat', bloat),
  audit: list('audit', audit),
  unused: list('unused', unused),
  diff: list('diff', diff),
  clean: list('clean', clean),
  fix: list('fix', fix),
  backup,
  json: { summary: 'everything as one JSON document (for piping into an agent or jq)', run: () => jsonOut(everything()) },
}

// Help layout. `help` is not in COMMANDS: the entry point answers it.
export const GROUPS = [
  { title: 'Inspect', note: 'read-only except tui (changes only after you confirm)', commands: ['status', 'tui', 'here', 'skills', 'skill', 'hooks', 'apps', 'plugins', 'mcp', 'worktrees'] },
  { title: 'Diagnose', note: 'read-only', commands: ['bloat', 'audit', 'unused', 'diff'] },
  { title: 'Maintain', note: 'dry-run by default; --apply with clean, fix or backup executes (clean and fix take an automatic rollback backup first; backup --restore --apply overwrites current paths without a new backup)', commands: ['clean', 'fix', 'backup'] },
  { title: 'Export', note: '', commands: ['json', 'help'] },
]
