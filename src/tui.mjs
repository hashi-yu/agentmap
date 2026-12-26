// Interactive view for `mamemop tui`: one adaptive screen, plain English, one-key Explain. Keyboard only.
// Read-only until a previewed change is confirmed; every write goes through mutate.mjs, which saves an undo copy first.
// Every segment is drawn at an absolute position, so a terminal that disagrees about a character's width
// can never shift its neighbours. Importing this file does nothing; runTui() owns the terminal until it exits.
import fs from 'node:fs'
import os from 'node:os'
import { loadPhase1, startPhase2, TOOL_SKILL_DIRS } from './tui-loader.mjs'
import { tilde } from './collect.mjs'
import { ORDER } from './capabilities.mjs'
import { FIX_KINDS, planClean, planFix, planImpact, executePlan, restoreBackup } from './mutate.mjs'
import { safeReadPreview, redactInline, stripAnsiControls } from './redact.mjs'
import { findScript, isMarkdown, outline, rankOf } from './tui-preview.mjs'
import { createTheme, renderMascot, nextTheme, saveTheme, startTheme, isUtf8, uncolored, REV, BOLD, DIM, PLAIN, RESET } from './tui-theme.mjs'
import * as T from './tui-copy.mjs'

const AMB = 2 // budget every East Asian Ambiguous character at its widest; safe in every terminal
const WIDE_MIN_COLS = 110
const WIDTH_PROBE = '\x1b[1;1H─\x1b[6n' // asks where the cursor is after one such character; the answer comes in as a key

// ---- display width ----
const seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const SGR_SPLIT = /(\x1b\[[0-9;]*m)/
const SGR_RE = /\x1b\[[0-9;]*m/g
const ZERO_RE = /^[\p{Mn}\p{Me}\p{Cf}]$/u
const R = (a, b = a) => [a, b]
const WIDE = [R(0x1100, 0x115f), R(0x2e80, 0x303e), R(0x3041, 0x33ff), R(0x3400, 0x4dbf), R(0x4e00, 0xa4cf), R(0xa960, 0xa97f), R(0xac00, 0xd7a3),
  R(0xf900, 0xfaff), R(0xfe10, 0xfe19), R(0xfe30, 0xfe6f), R(0xff01, 0xff60), R(0xffe0, 0xffe6), R(0x16fe0, 0x18cff), R(0x1aff0, 0x1b2ff),
  R(0x1f000, 0x1faff), R(0x20000, 0x3fffd)]
// Superset of East Asian Ambiguous: over-budgeting is always safe with CUP rendering.
const AMBIG = [R(0xa1), R(0xa4), R(0xa7, 0xa8), R(0xaa), R(0xae), R(0xb0, 0xb4), R(0xb6, 0xba), R(0xbc, 0xbf), R(0xc6), R(0xd0), R(0xd7, 0xd8),
  R(0xde, 0xe1), R(0xe6), R(0xe8, 0xea), R(0xec, 0xed), R(0xf0), R(0xf2, 0xf3), R(0xf7, 0xfa), R(0xfc), R(0xfe), R(0x101), R(0x111), R(0x113),
  R(0x11b), R(0x126, 0x127), R(0x12b), R(0x131, 0x133), R(0x138), R(0x13f, 0x142), R(0x144), R(0x148, 0x14b), R(0x14d), R(0x152, 0x153),
  R(0x166, 0x167), R(0x16b), R(0x1ce), R(0x1d0), R(0x1d2), R(0x1d4), R(0x1d6), R(0x1d8), R(0x1da), R(0x1dc), R(0x251), R(0x261), R(0x2c4),
  R(0x2c7), R(0x2c9, 0x2cb), R(0x2cd), R(0x2d0), R(0x2d8, 0x2db), R(0x2dd), R(0x2df), R(0x391, 0x3a9), R(0x3b1, 0x3c9), R(0x401), R(0x410, 0x44f),
  R(0x451), R(0x2010, 0x2027), R(0x2030, 0x203e), R(0x2074), R(0x207f, 0x2084), R(0x20ac), R(0x2100, 0x27bf), R(0x2b00, 0x2bff),
  R(0xe000, 0xf8ff), R(0xfffd)]
const inR = (t, cp) => { for (const [a, b] of t) if (cp >= a && cp <= b) return true; return false }
function cpw(cp) {
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0
  if (cp < 0x7f) return 1
  if (cp === 0xad) return 1
  if (cp >= 0x1160 && cp <= 0x11ff) return 0 // Hangul conjoining V/T jamo
  if (ZERO_RE.test(String.fromCodePoint(cp))) return 0
  if (inR(WIDE, cp)) return 2
  if (inR(AMBIG, cp)) return AMB
  return 1
}
const gwCache = new Map()
// Width BUDGET of one grapheme = worst case over terminals: sum of per-codepoint widths (legacy wcwidth
// terminals render ZWJ/skin-tone sequences unjoined), VS16 promoted to 2.
function gw(g) {
  if (g.length === 1) { const c = g.charCodeAt(0); if (c >= 0x20 && c < 0x7f) return 1 }
  let w = gwCache.get(g)
  if (w !== undefined) return w
  w = 0
  for (const ch of g) w += cpw(ch.codePointAt(0))
  if (g.includes('\ufe0f') && w < 2) w = 2
  gwCache.set(g, w)
  return w
}
function sw(s) { let w = 0; for (const { segment } of seg.segment(s.replace(SGR_RE, ''))) w += gw(segment); return w }
const ELL = '…'
// Truncate (never splitting a grapheme) + pad to exactly w budget cells. SGR-aware.
function fit(s, w) {
  if (w <= 0) return ''
  const total = sw(s)
  if (total <= w) return s + ' '.repeat(w - total)
  const ew = gw(ELL)
  if (w < ew) return ' '.repeat(w)
  let acc = 0, out = '', done = false
  for (const tok of s.split(SGR_SPLIT)) {
    if (tok.startsWith('\x1b[')) { out += tok; continue }
    for (const { segment: g } of seg.segment(tok)) {
      const x = gw(g)
      if (acc + x > w - ew) { done = true; break }
      out += g; acc += x
    }
    if (done) break
  }
  out += ELL
  acc += ew
  return out + ' '.repeat(Math.max(0, w - acc))
}
// Break at spaces, or between wide characters; never start a line with closing punctuation.
const NO_START = /^[、。，．・：；！？）」』】〕》〉ー々,.:;!?)\]}]/u
function wrap(s, w) {
  const out = []
  let line = [], acc = 0, brk = 0 // brk = index in `line` where a break is allowed
  for (const { segment: g } of seg.segment(s)) {
    const x = gw(g)
    if (acc + x > w && line.length) {
      const at = g === ' ' ? line.length : brk > 0 ? brk : line.length
      out.push(line.slice(0, at).join('').trimEnd())
      line = line.slice(at)
      while (line[0] === ' ') line.shift()
      acc = line.reduce((n, c) => n + gw(c), 0)
      brk = 0
      if (g === ' ') { if (line.length) { line.push(g); acc += x; brk = line.length } continue }
    }
    if (x >= 2 && line.length && !NO_START.test(g)) brk = line.length
    line.push(g); acc += x
    if (g === ' ' || g === '/') brk = line.length
  }
  if (line.length || !out.length) out.push(line.join('').trimEnd())
  return out
}
const sentenceSeg = new Intl.Segmenter('ja', { granularity: 'sentence' })
// Whole sentences that fit in maxLines. Only when the first sentence alone is too long: full lines ending in an ellipsis.
function summarize(text, w, maxLines) {
  let kept = ''
  for (const { segment } of sentenceSeg.segment(text)) {
    if (wrap((kept + segment).trim(), w).length > maxLines) break
    kept += segment
  }
  if (kept.trim()) return wrap(kept.trim(), w)
  const lines = wrap(text, w - gw(ELL)).slice(0, maxLines)
  lines[maxLines - 1] = lines[maxLines - 1].replace(/[\s,、]+$/, '') + ELL
  return lines
}
// Text that already went through the gate: only make it safe to print.
const plain = s => stripAnsiControls(s ?? '').replace(/\t/g, '  ').replace(/\n/g, ' ')
const cleaned = new Map()
// Everything else on screen, whatever its source, goes through the gate here.
function clean(s) {
  s = String(s ?? '')
  let out = cleaned.get(s)
  if (out === undefined) cleaned.set(s, out = plain(redactInline(s)))
  return out
}

/**
 * Take over the terminal and show the interactive view. Needs a TTY on stdin and stdout; ends the process itself.
 * For the tests only: MAMEMOP_TUI_STATE_FD=<n> writes one JSON line per frame to that file descriptor,
 * MAMEMOP_TUI_SIMULATE_CRASH=1 throws after the first frame.
 */
export function runTui({ color = true, theme: wanted } = {}) {
  const stateFd = Number(process.env.MAMEMOP_TUI_STATE_FD) || 0

  // ---- data -> pages ----
  let state = loadPhase1()
  const count = (list, f) => list.filter(f).length
  const base = p => p.split('/').pop()
  let scope = 'global' // or 'repo': only what belongs to the project this was started in
  // The same data, cut down to the active scope. Lists and findings read this; single items are always looked up in full.
  function scoped() {
    const s = state
    if (scope === 'global') return s
    const own = list => list.filter(x => x.scope === 'repo'), hooks = own(s.hooks)
    const part = { ...s, hooks, skills: s.skills.filter(k => k.inProject).map(k => ({ ...k, ...k.inProject, loaded: {} })), missingClaudeSkills: [], plugins: own(s.plugins), mcp: own(s.mcp), configFiles: own(s.configFiles), brokenLinks: own(s.brokenLinks), secretKeys: own(s.secretKeys), deadProjects: [],
      apps: s.apps.map(a => ({ ...a, wrote: a.wrote.filter(h => h.scope === 'repo') })).filter(a => a.wrote.length).map(a => ({ ...a, hooks: a.wrote.length, plugins: 0 })), worktrees: s.worktrees.filter(w => w.isCurrentRepo) }
    const used = new Set([...hooks, ...part.plugins, ...part.mcp, ...part.configFiles].map(x => x.agent).concat(part.skills.flatMap(k => Object.keys(k.linked).filter(a => k.linked[a]))))
    return { ...part, agents: s.agents.filter(a => used.has(a.id)) }
  }
  // What is known about one tool's skills. Tools are asked outside this project, so their answers only count for the whole Mac.
  function agentSkillState(agent, part, currentScope) {
    const id = agent.id, whole = currentScope === 'global', onDisk = part.skills.filter(k => k.linked[id]), loaded = part.skills.filter(k => k.loaded[id])
    return { mode: agent.checked && whole ? 'confirmed' : 'unconfirmed', codexRefresh: id === 'codex' && whole,
      linked: onDisk.filter(k => !k.disabledIn[id]), off: onDisk.filter(k => k.disabledIn[id]), loaded, manual: loaded.filter(k => k.mode === 'user') }
  }
  function toolRow(agent, part) {
    const { mode, linked, loaded } = agentSkillState(agent, part, scope), to = (tag, more) => row('agent:' + agent.id, agent.name, tag, more)
    if (mode !== 'confirmed') return linked.length ? to(T.TAG.linked(linked.length), { dot: 'linked' }) : to()
    return agent.manualLoaded ? to('', { dot: 'attention', note: T.TAG.loads(agent.manualLoaded) }) : to('', loaded.length ? { dot: 'on', note: T.TAG.loaded(loaded.length) } : {})
  }
  const scopeFact = repo => repo ? [[T.FACT.scope, T.SCOPE.fact(state.project)]] : [] // being global is the normal case, so it goes without saying
  const fileInRepo = p => state.configFiles.some(f => f.path === p && f.scope === 'repo') || state.mcp.some(m => m.file === p && m.scope === 'repo' && m.canOpen) || state.skills.some(k => k.scope === 'repo' && (k.skillFile === p || k.source.record === p)) || !!setUpFiles().get(p)?.repo
  const agentName = id => state.agents.find(a => a.id === id)?.name || T.TOOL[id] || id
  // Shortest path ending that tells same-named folders apart: work/app vs personal/app.
  function shortNames(paths) {
    const out = new Map(), all = [...new Set(paths)]
    for (const p of all) {
      const parts = p.split('/')
      let n = 1
      while (n < parts.length && all.some(q => q !== p && q.split('/').slice(-n).join('/') === parts.slice(-n).join('/'))) n++
      out.set(p, parts.slice(-n).join('/'))
    }
    return out
  }
  const unchecked = w => !w.exists || w.changedFiles == null || w.commits == null
  function worktreeTag(w) { // two facts at most: where the commits are, then what else could be lost, or how old it is
    if (!w.exists) return T.TAG.missingFolder
    if (!w.onlyHere && unchecked(w)) return ''
    if (!w.onlyHere && !w.hasRemote) return T.TAG.empty
    const old = w.lastTouchedMs ? T.TAG.age(w.lastTouchedMs) : '', unsaved = w.changedFiles ? T.TAG.unsaved(w.changedFiles) : ''
    const parts = w.hasRemote === false ? [T.TAG.noCopy, w.commits ? T.TAG.commits(w.commits) : unsaved] : w.commits ? [T.TAG.notSent(w.commits), unsaved || old] : [unsaved, old]
    return parts.filter(Boolean).join(' · ')
  }
  // Tools grouped by what is known about them and this skill: [[state, [tool ids]]]
  function reach(k) {
    const out = new Map(Object.keys(T.REACH).map(x => [x, []]))
    for (const a of state.agents) out.get(k.disabledIn[a.id] ? 'off' : k.loaded[a.id] ? 'loads' : k.linked[a.id] ? 'linked' : 'none').push(a.id)
    return [...out].filter(([, ids]) => ids.length)
  }
  const DEFAULT_BRANCH = /^(main|master)$/
  function worktreeLabel(w) {
    const repo = shortNames(state.worktrees.map(x => x.repoPath)).get(w.repoPath)
    return w.isMain && DEFAULT_BRANCH.test(w.branch) ? repo : `${repo} / ${w.branch}`
  }
  function pluginTag(p) {
    if (p.project) return T.TAG.forProject(shortNames(state.plugins.filter(x => x.project).map(x => x.project)).get(p.project))
    return count(state.plugins, x => x.agent === p.agent && x.name === p.name) > 1 && p.marketplace ? T.TAG.from(p.marketplace) : ''
  }
  // What fills a chat at its start, in the active scope: what was measured, then the servers, whose size nobody knows.
  // With a tool, only what that tool reads, and confirmed means confirmed for that tool.
  function memory(part, tool = null) {
    const all = (state.memory?.[scope] || []).filter(m => m.kind !== 'skill' || state.skills.some(k => k.path === m.path)) // after a reload, until it is measured again
    const measured = tool ? all.filter(m => tool in m.tools).map(m => ({ ...m, confirmed: m.tools[tool], shared: m.shared?.includes(tool) })) : all.map(m => ({ ...m, shared: false }))
    return { measured, servers: part.mcp.filter(m => m.enabled && (!tool || m.agent === tool)), upTo: measured.some(m => !m.confirmed) }
  }
  const inProject = p => p.startsWith(state.project.path + '/') ? p.slice(state.project.path.length + 1) : null
  /**
   * Rows for MCP servers. The tag says what the page around them leaves unsaid: `tool` and `project` name those, `status` adds off and differs.
   * Without `project`, only an entry whose tool has the same server globally names it. Servers that would still read the same also get their file.
   * `words` starts each tag with on or off, in a column of its own.
   */
  function mcpRows(servers, { tool = false, project = false, status = false, words = false }) {
    const alike = m => `${m.agent}\n${m.scope}\n${m.name}`, files = new Map(), both = m => servers.some(x => x.agent === m.agent && x.name === m.name && x.scope !== 'repo')
    for (const m of servers) files.set(alike(m), (files.get(alike(m)) || new Set()).add(m.file))
    return servers.map(m => {
      const own = scope === 'global' && m.scope === 'repo' && (project || both(m)), file = files.get(alike(m)).size > 1 ? m.file : '', rel = m.scope === 'repo' && m.canOpen && inProject(file) // an entry of ~/.claude.json is not in the project's own folder
      const where = own && rel ? [`${state.project.name}/${rel}`] : [own && T.TAG.forProject(state.project.name), rel || file]
      const facts = [tool && agentName(m.agent), ...where, status && !words && !m.enabled && T.TAG.off].filter(Boolean).join(', '), differs = status && m.differs.length > 0
      return row('mcp:' + m.id, m.name, facts, { status: words ? onOff(m.enabled) : '', dot: !m.enabled ? 'off' : differs ? 'attention' : 'on', note: differs ? T.MCP.differs : '', find: `${m.target} ${m.file}` })
    })
  }
  const bytesOf = list => list.reduce((sum, m) => sum + m.bytes, 0)
  function memoryTag({ measured, servers, upTo }) {
    if (measured.length) return T.MEMORY.size(bytesOf(measured), upTo)
    if (!state.memory) return state.loading.memory ? T.VALUE.counting : T.MEMORY.notMeasured
    return servers.length ? T.MEMORY.notMeasured : scope === 'repo' ? T.SCOPE.globalOnly : T.VALUE.none
  }
  const hookTitle = h => h.event === 'script' ? h.script : `${h.event}  ${h.script}`

  function findings() {
    const s = scoped(), here = scope === 'repo', out = []
    const add = (key, id, data, target, facts) => out.push({ key, id: 'find:' + id, data, target, facts, badge: T.FINDINGS[key].badge })
    for (const { key, file, scope } of s.secretKeys) add('secret', `secret:${scope === 'repo' ? file + ':' : ''}${key}`, { key, file: base(file), project: scope === 'repo' }, `file:${file}#env:${key}`, [[T.FACT.where, file], [T.FACT.name, key], ...scopeFact(scope === 'repo')])
    const codex = s.agents.find(a => a.id === 'codex')
    if (!here && codex?.manualLoaded) add('codex', 'codex', { n: codex.manualLoaded }, 'list:codex/manual', [[T.FACT.skills, T.VALUE.skillsLoaded(codex.total, codex.manualLoaded)], ...(s.codexCheckedAt ? [[T.FACT.checked, T.VALUE.ago(s.codexCheckedAt)]] : [])])
    const projects = list => new Set(list.map(w => w.repoPath)).size, atRisk = projects(s.worktrees.filter(w => w.onlyHere))
    if (atRisk && !s.loading.worktrees) add('changes', 'changes', { n: atRisk, here }, 'cat:worktrees', here ? [[T.FACT.folder, s.project.path]] : [[T.FACT.count, T.VALUE.ofTotal(atRisk, projects(s.worktrees))]])
    if (s.missingClaudeSkills.length) add('claudeMissing', 'claude-missing', { n: s.missingClaudeSkills.length }, 'list:claude-code/missing', [[T.FACT.skills, s.missingClaudeSkills.map(k => k.name).join(', ')]])
    for (const a of s.apps) if (a.wrote.length && ['missing', 'checking'].includes(a.state)) add('hook', 'hook:' + a.app, { app: a.app, n: a.wrote.length, plugins: a.plugins, unused: a.wrote.every(h => h.unused) }, 'app:' + a.app, [[T.FACT.status, T.APP_STATE[a.state]], [T.FACT.file, a.wrote[0].file]])
    if (s.deadProjects.length) add('folders', 'folders', { n: s.deadProjects.length, total: s.codexProjectCount }, 'list:codex/folders', [[T.FACT.file, '~/.codex/config.toml'], [T.FACT.count, T.VALUE.ofTotal(s.deadProjects.length, s.codexProjectCount)]])
    const off = count(s.plugins, p => p.enabled === false)
    if (off) add('plugins', 'plugins', { n: off }, 'cat:plugins', [[T.FACT.count, T.VALUE.ofTotal(off, s.plugins.length)]])
    for (const l of s.brokenLinks) add('shortcut', 'shortcut:' + l.path, { name: l.name }, 'file:' + l.path, [[T.FACT.file, l.path], [T.FACT.connects, l.target]])
    return out.sort((a, b) => T.BADGE_ORDER.indexOf(a.badge) - T.BADGE_ORDER.indexOf(b.badge))
  }

  const H = text => ({ h: text }), GAP = { gap: true }, NOTE = text => ({ note: text })
  /**
   * One row of any list: its state as a dot (null for none), its name, quiet facts, and what is worth a look, in the colour of the dot.
   * status: on or off, in a column of its own. find: more words a search may match.
   */
  const row = (id, label, tag = '', { dot = 'quiet', note = '', status = '', find = '' } = {}) => ({ id, label, tag, dot, note, status, find })
  const wordsOf = r => [r.label, r.status, r.tag, r.note, r.sub].filter(Boolean).join(' ')
  const onOff = on => on ? T.TAG.on : T.TAG.off
  const grouped = groups => groups.filter(g => g[1].length).flatMap(([title, rows], i) => [...(i ? [GAP] : []), ...(title ? [H(title)] : []), ...rows])
  function skillRow(k) {
    const tools = map => Object.keys(map).some(a => map[a] && !k.disabledIn[a]), tag = k.uses ? T.TAG.used(k.uses, k.lastUsedAt) : ''
    if (state.missingClaudeSkills.includes(k)) return row('skill:' + k.path, k.name, tag, { dot: 'leftover', note: T.TAG.notInClaude })
    if (k.mode === 'user' && tools(k.loaded)) return row('skill:' + k.path, k.name, tag, { dot: 'attention', note: T.TAG.early })
    return row('skill:' + k.path, k.name, tag, { dot: tools(k.loaded) ? 'on' : tools(k.linked) ? 'linked' : 'off' })
  }
  const fileRow = (p, rel = '') => row('file:' + p, base(p), rel)
  const configRow = (f, tag = '', more) => row('file:' + f.path, f.scope === 'repo' ? inProject(f.path) || f.path : f.path, tag, more)
  function configFacts(f) { // what stands beside a file on the page of all files
    if (state.secretKeys.some(k => k.file === f.path)) return ['', { dot: 'secret', note: T.TAG.openKey }]
    const m = measuredItem('instruction', f.path)
    return m ? [T.MEMORY.size(m.bytes), { dot: m.confirmed ? 'on' : 'linked' }] : [T.fileKind(f.path)]
  }
  const REL_DOT = { [T.REACH.loads]: 'on', [T.REACH.linked]: 'linked', [T.REACH.off]: 'off', [T.REACH.none]: 'off' }
  const agentRow = (id, rel) => row('agent:' + id, agentName(id), rel, { dot: REL_DOT[rel] })
  const appRow = a => row('app:' + a.app, a.app, a.state === 'missing' && a.wrote.length ? '' : T.APP_STATE[a.state], a.state === 'missing' && a.wrote.length ? { dot: 'leftover', note: T.APP_STATE.missing } : { dot: { installed: 'on', missing: 'off' }[a.state] })
  const pluginRow = (p, tag, more = {}) => row('plugin:' + p.id, p.name, tag, { ...more, dot: p.enabled === null ? 'quiet' : p.enabled ? 'on' : 'off' })
  const worktreeRow = (w, more = {}) => row('wt:' + w.path, worktreeLabel(w), worktreeTag(w), { ...more, dot: w.onlyHere ? 'attention' : !unchecked(w) && w.hasRemote ? 'on' : 'quiet' })

  /** Each hook by the name of its script, then the tool that runs it and the event. A plugin that acts as a hook opens as the plugin. */
  function hookRow(h, { tool = true, find = '' } = {}) {
    const gone = state.apps.find(a => a.app === h.by)?.state === 'missing', what = T.HOOK_KIND[h.event] || h.event
    const own = gone ? { dot: 'leftover', note: T.TAG.leftover } : h.unused ? { dot: 'leftover', note: T.TAG.notUsed } : { dot: h.plugin?.enabled === false ? 'off' : h.event === 'script' ? 'quiet' : 'on' }
    return row(h.plugin ? 'plugin:' + h.plugin.id : 'hook:' + h.id, h.script, [tool && agentName(h.agent), what].filter(Boolean).join(', '), { ...own, find })
  }
  function hookGroups(hooks, more) { // headings only where hooks of this project stand beside global ones
    const own = hooks.filter(h => h.scope === 'repo'), rest = hooks.filter(h => h.scope !== 'repo'), rows = list => list.map(h => hookRow(h, more))
    return scope === 'global' && own.length ? grouped([[T.SCOPE.global, rows(rest)], [T.SCOPE.here(state.project), rows(own)]]) : rows(hooks)
  }

  // Many short skills would bury everything else in Chat Memory: past the first rows, they share one that opens their list.
  const FIRST_ROWS = 10, FEWEST = 5
  function smallSkills(measured, confirmed) {
    const list = measured.filter(m => m.confirmed === confirmed).slice(FIRST_ROWS).filter(m => m.kind === 'skill')
    return list.length < FEWEST ? [] : list
  }
  // Bars compare the items of one page with its biggest one.
  function memoryGroups({ measured, servers }, { oneTool = false, bundle = false } = {}) {
    const most = measured[0]?.bytes || 1
    const label = m => m.kind === 'instruction' && m.scope === 'repo' && scope === 'global' ? `${state.project.name}/${m.name}` : m.shared ? T.MEMORY.shared(m.name) : m.name
    const itemRow = m => ({ ...row(`${m.kind === 'skill' ? 'skill' : 'file'}:${m.path}`, label(m), T.MEMORY.size(m.bytes), { dot: m.confirmed ? 'on' : 'linked' }), bar: m.bytes / most, heavy: m.bytes >= HEAVY })
    const items = confirmed => {
      const small = bundle ? smallSkills(measured, confirmed) : [], sum = bytesOf(small)
      return [...measured.filter(m => m.confirmed === confirmed && !small.includes(m)).map(itemRow),
        ...(small.length ? [{ ...row(`memory:skill/${confirmed ? 'small' : 'small-linked'}`, T.MEMORY.smaller(small.length), T.MEMORY.size(sum), { dot: confirmed ? 'on' : 'linked' }), bar: Math.min(1, sum / most) }] : [])]
    }
    return [[T.MEMORY.ranked, items(true)], [T.MEMORY.maybe, items(false)], [T.MEMORY.unknownSize, mcpRows(servers, { tool: !oneTool, project: true })]]
  }
  const memoryNote = () => state.memory ? [] : [NOTE(state.loading.memory ? T.VALUE.counting : T.MEMORY.failed), GAP]

  function pluginRows(s, tool) { // what is off first
    const order = [false, null, true]
    return s.plugins.filter(p => p.agent === tool).sort((a, b) => order.indexOf(a.enabled) - order.indexOf(b.enabled)).map(p => p.enabled === null ? pluginRow(p, [T.TAG.notStated, pluginTag(p)].filter(Boolean).join(', ')) : pluginRow(p, pluginTag(p), { status: onOff(p.enabled) }))
  }

  // ---- the page of one tool: its key settings, what is set up, and what is not ----
  const setUpFiles = () => once('files of capabilities', () => { // path -> { agents, repo }: files only the pages of the tools list
    const out = new Map()
    for (const [agent, { caps, files }] of Object.entries(state.overview)) for (const { path, scope: where } of [...files, ...Object.values(caps).flatMap(c => c.items)]) {
      if (!out.has(path)) out.set(path, { agents: new Set(), repo: where === 'repo' })
      out.get(path).agents.add(agent)
    }
    return out
  })
  const own = (list, tool) => list.filter(x => x.agent === tool)
  /** The settings on the allowlist, as the files of this scope have them, and those files. Values were checked in capabilities.mjs. */
  function settingFacts(tool) {
    const { found, settings } = state.overview[tool], S = T.SETTING, from = settings[scope]
    if (!found || !from) return []
    return [...from.rows.map(r => [S.name[r.id], r.state === 'value' ? r.value : S[r.state]]), ...from.files.map((f, i) => [i ? '' : S.writtenIn, f.state === 'ok' ? f.path : S.file[f.state](f.path)])]
  }
  // What the loader and capabilities.mjs found of one capability, all of it or only this project's.
  function capParts(tool, cap, where) {
    const part = where === scope ? scoped() : state, extra = (state.overview[tool].caps[cap]?.items || []).filter(i => where === 'global' || i.scope === 'repo')
    const { linked, off, loaded } = agentSkillState(state.agents.find(a => a.id === tool), part, where)
    const listed = { skills: () => [...new Set([...linked, ...off, ...loaded, ...(tool === 'claude-code' ? part.missingClaudeSkills : [])])], hooks: () => own(part.hooks, tool), mcp: () => own(part.mcp, tool), plugins: () => own(part.plugins, tool) }[cap]?.() || []
    return { part, extra, listed, total: extra.length + listed.length }
  }
  const settingsFiles = (tool, part) => { // instructions and scripts have rows of their own
    const listed = own(part.configFiles, tool).filter(f => !/\.(?:md|sh)$/.test(f.path)), paths = new Set(listed.map(f => f.path))
    return [...listed, ...state.overview[tool].files.filter(f => (scope === 'global' || f.scope === 'repo') && !paths.has(f.path))]
  }
  /**
   * One capability of one tool in the active scope, or null when the tool has none. state: set, unset, unsure (something could not be read),
   * or global (set up, but not in this project). Only what every place was read for without trouble can be unset.
   */
  function capability(tool, cap) {
    const spec = state.overview[tool].caps[cap]
    if (!spec) return null
    const here = capParts(tool, cap, scope), doubts = [...spec.unsure.global, ...spec.unsure.repo]
    const now = here.total ? 'set' : scope === 'repo' && capParts(tool, cap, 'global').total ? 'global' : doubts.length ? 'unsure' : 'unset'
    return { ...here, spec, state: now, doubts: now === 'set' ? doubts.filter(d => d.broken) : doubts }
  }
  const nameOfCap = (tool, cap) => T.CAP.ofTool[tool]?.[cap] || T.CAPABILITY[cap].name
  /** What stands beside a capability that is set up: [quiet facts, what is worth a look]. */
  function capFacts(tool, cap, { part, extra, listed, total }) {
    const C = T.CAP, off = count(listed, x => x.enabled === false)
    if (cap === 'skills') {
      const { mode, linked, off: out, loaded, manual } = agentSkillState(state.agents.find(a => a.id === tool), part, scope), unseen = tool === 'claude-code' ? part.missingClaudeSkills.length : 0
      return [mode === 'confirmed' ? C.loaded(loaded.length) : C.linked(linked.length + extra.length, out.length), [mode === 'confirmed' && manual.length && C.early(manual.length), unseen && C.unseen(unseen)].filter(Boolean).join(', ')]
    }
    if (cap === 'instructions' && total === 1) return [extra[0].shared ? C.shared : extra[0].label, '']
    if (tool === 'pi' && cap === 'plugins') { const packs = count(extra, i => i.pack); return [C.extensions(total - packs, packs), ''] }
    return [C.count(total, off), '']
  }
  function extraRows(cap, items) { // what only capabilities.mjs found
    const of = i => scope === 'global' && i.scope === 'repo' ? T.TAG.forProject(state.project.name) : ''
    return items.map(i => row(i.id, cap === 'instructions' ? inProject(i.path) && i.scope === 'repo' ? inProject(i.path) : i.path : i.label, [i.entry && T.CAP.listedIn(base(i.path)), i.shared && T.CAP.shared, of(i)].filter(Boolean).join(', '), { dot: null }))
  }
  function capRows(tool, cap, { part, extra, doubts = [] }) { // the page of a capability that is set up
    const more = extraRows(cap, extra), L = T.LISTS, trouble = doubts.length ? [GAP, NOTE(T.CAP.partly(doubts.map(d => d.path).join(', ')))] : []
    if (cap === 'skills') {
      const { mode, codexRefresh, linked, off, loaded, manual } = agentSkillState(state.agents.find(a => a.id === tool), part, scope), early = new Set(manual), on = loaded.filter(k => !off.includes(k))
      const asked = tool !== 'codex' || !codexRefresh ? '' : mode !== 'confirmed' ? state.codexFailed ? T.LABEL.codexFailed : T.LABEL.codexUnchecked : state.codexCheckedAt ? T.CAP.checked(T.VALUE.ago(state.codexCheckedAt)) : ''
      const missing = tool === 'claude-code' && part.missingClaudeSkills.length
      return [...(asked ? [NOTE(asked), GAP] : []), ...(missing ? [row('list:claude-code/missing', L.claudeMissing, String(missing), { dot: 'leftover' }), GAP] : []),
        ...grouped([...(mode === 'confirmed' ? [[L.toolManual, on.filter(k => early.has(k)).map(skillRow)], [early.size ? L.toolOther : L.toolSkills, on.filter(k => !early.has(k)).map(skillRow)], [L.toolNotLoaded, linked.filter(k => !on.includes(k)).map(skillRow)]] : [[L.toolLinked, linked.map(skillRow)]]), [L.toolMore, more], [L.toolOff, off.map(skillRow)]]), ...trouble]
    }
    const rows = { hooks: () => hookGroups(own(part.hooks, tool), { tool: false }), mcp: () => mcpRows(own(part.mcp, tool), { project: true, status: true, words: true }), plugins: () => pluginRows(part, tool) }[cap]?.() || []
    return [...rows, ...(rows.some(r => r.h) && more.length ? [GAP] : []), ...more, ...trouble]
  }
  function toolRows(tool) { // everything on the page of a tool, below its settings
    const { found, caps } = state.overview[tool], part = scoped(), C = T.CAP, start = memory(part, tool), files = settingsFiles(tool, part), dead = tool === 'codex' ? part.deadProjects.length : 0
    const set = [], unset = [], unsure = [], to = (cap, tag, note = '') => row(`cap:${tool}/${cap}`, nameOfCap(tool, cap), tag, { dot: null, note })
    for (const cap of ORDER) {
      if (cap === 'memory') { if (found && (start.measured.length || start.servers.length)) set.push(row('memory:tool/' + tool, T.CAPABILITY.memory.name, memoryTag(start), { dot: null })) }
      else if (cap === 'files') { if (found && (files.length || dead)) set.push(to(cap, String(files.length), dead ? T.CAP.deadFolders(dead) : '')) }
      else {
        const c = caps[cap] && capability(tool, cap)
        if (!c) continue
        const ready = found || cap === 'skills' // skills in a folder that tools share are there for a tool that is not
        if (c.state === 'set' && (ready || [...c.extra, ...c.listed].some(x => x.scope === 'repo'))) set.push(to(cap, ...capFacts(tool, cap, c)))
        else if (c.state === 'global' && ready) set.push(to(cap, C.forAll))
        else if (!found || c.state === 'set') continue
        else if (c.spec.old || scope === 'repo' && !c.spec.main.repo) continue // never suggested, or not a thing a project can have
        else if (c.state === 'unsure') unsure.push(to(cap, C.notRead))
        else unset.push(to(cap, T.CAPABILITY[cap].short))
      }
    }
    return [...(found ? [] : [NOTE(C.absent)]), ...(!found && set.length ? [GAP] : []), ...grouped([[C.setUp, set], [scope === 'repo' ? C.notHere : C.notYet, unset], [C.unsure, unsure]])]
  }
  function capNode(tool, cap) {
    const agent = state.agents.find(a => a.id === tool), C = T.CAP, words = T.CAPABILITY[cap], F = T.FACT
    if (!agent || !words) return null
    const title = nameOfCap(tool, cap), told = { tool: agent.name, name: title, inProject: scope === 'repo' }
    if (cap === 'files') {
      const part = scoped(), files = settingsFiles(tool, part)
      const rows = () => [...(tool === 'codex' && part.deadProjects.length ? [row('list:codex/folders', T.LISTS.deletedFolders, String(part.deadProjects.length), { dot: 'leftover' }), GAP] : []), ...files.map(f => configRow(f, f.scope === 'repo' && scope === 'global' ? T.TAG.forProject(state.project.name) : ''))]
      return { kind: 'list', title, line: words.line, facts: [[F.tool, agent.name], [F.count, String(files.length)]], inside: rows, rows, explain: () => T.explain('cap:files', { ...told, state: 'set' }) }
    }
    const c = capability(tool, cap)
    if (!c) return null
    const { main, example } = c.spec, place = scope === 'repo' && main.repo ? main.repo : main.global
    const where = [...(main.global ? [[C.forAllProjects, main.global]] : []), ...(main.repo ? [[C.forOneProject, C.inFolder(main.repo)]] : [])]
    const explain = () => T.explain('cap:' + cap, { ...told, state: c.state, at: place + (example || ''), folder: !example && place.endsWith('/'), plugins: capability(tool, 'plugins')?.state === 'set' ? C.onePlugin(tool) : '' })
    if (c.state === 'set') return { kind: 'list', title, line: words.line, facts: [[F.tool, agent.name], [F.count, String(c.total)], ...where], inside: () => capRows(tool, cap, { ...c, doubts: [] }), rows: () => capRows(tool, cap, c), explain }
    return { kind: 'cap', title, line: words.line, facts: [[F.status, scope === 'repo' && c.state === 'unset' ? C.notHere : C.status[c.state]], ...where, ...c.doubts.map(d => [d.broken ? C.broken : C.unknown, d.path])], rows: () => [], explain }
  }

  const CATS = {
    memory: (s, whole) => { // whole: every item in a row of its own, for searching
      const all = memory(s), kinds = ['instruction', 'skill'].map(kind => [kind, all.measured.filter(m => m.kind === kind)]).filter(([, list]) => list.length).sort((a, b) => bytesOf(b[1]) - bytesOf(a[1]))
      const most = kinds.length ? bytesOf(kinds[0][1]) : 1
      const tools = state.agents.map(a => ({ id: a.id, own: memory(s, a.id) })).filter(({ own }) => own.measured.length || own.servers.length)
        .map(({ id, own }) => ({ id, own, bytes: bytesOf(own.measured) })).sort((a, b) => b.bytes - a.bytes)
      const memoryOf = ({ id, own, bytes }) => ({ ...row('memory:tool/' + id, agentName(id), memoryTag(own), { dot: !own.measured.length ? 'quiet' : own.upTo ? 'linked' : 'on' }), bar: bytes / (tools[0].bytes || 1) })
      return [...memoryNote(), ...grouped([[T.MEMORY.byTool, tools.map(memoryOf)], [T.MEMORY.byKind, [
        ...kinds.map(([kind, list]) => ({ ...row('memory:' + kind, T.MEMORY.kind[kind], T.MEMORY.size(bytesOf(list), list.some(m => !m.confirmed)), { dot: list.some(m => !m.confirmed) ? 'linked' : 'on' }), bar: bytesOf(list) / most })),
        ...(all.servers.length ? [row('memory:mcp', T.MEMORY.kind.mcp, T.MEMORY.notMeasured)] : []),
      ]], ...memoryGroups(all, { bundle: !whole })])]
    },
    agents: s => s.agents.map(a => toolRow(a, s)),
    skills: s => grouped([[T.GROUP.autoSkills, s.skills.filter(k => k.mode === 'auto').map(skillRow)], [T.GROUP.manualSkills, s.skills.filter(k => k.mode === 'user').map(skillRow)]]),
    hooks: s => hookGroups(s.hooks),
    apps: s => s.apps.map(appRow),
    plugins: s => grouped([...new Set(s.plugins.map(p => p.agent))].map(tool => [agentName(tool), pluginRows(s, tool)])),
    mcp: s => { // by tool; what belongs to this project apart, since the same name can be in both places
      const title = (tool, own) => agentName(tool) + (own && scope === 'global' ? `  (${T.SCOPE.here(s.project)})` : '')
      const rows = mcpRows(s.mcp, { status: true, words: true })
      return grouped([...new Set(s.mcp.map(m => m.agent))].flatMap(tool => [false, true].map(own =>
        [title(tool, own), rows.filter((_, i) => s.mcp[i].agent === tool && (s.mcp[i].scope === 'repo') === own)])))
    },
    worktrees: s => {
      const loss = w => w.commits + w.changedFiles, group = { onlyHere: [], synced: [], emptyProjects: [], unknown: [] }
      for (const w of s.worktrees) group[w.onlyHere ? 'onlyHere' : unchecked(w) ? 'unknown' : w.hasRemote ? 'synced' : 'emptyProjects'].push(w)
      group.onlyHere.sort((a, b) => a.throwaway - b.throwaway || loss(b) - loss(a)) // most to lose first
      return grouped(Object.entries(group).map(([k, list]) => [k === 'unknown' && s.loading.worktrees ? T.GROUP.stillChecking : T.GROUP[k], list.map(w => worktreeRow(w))]))
    },
    files: s => {
      const own = s.configFiles.filter(f => f.scope === 'repo'), global = s.configFiles.filter(f => f.scope !== 'repo'), tools = [...new Set(global.map(f => f.agent))]
      return grouped([[T.SCOPE.here(s.project), own.map(f => configRow(f, ...configFacts(f)))], ...tools.map(t => [agentName(t), global.filter(f => f.agent === t).map(f => configRow(f, ...configFacts(f)))])])
    },
  }

  const findingRow = (f, find) => row(f.id, T.FINDINGS[f.key].title(f.data), '', { dot: T.BADGE[f.badge].dot, find })

  // One list over every category. A row stands alone here, so its label says what its group heading says elsewhere.
  function searchAll(query) {
    const s = scoped(), q = query.toLowerCase(), hit = text => clean(text).toLowerCase().includes(q) // cleaned first, so a hidden value cannot be guessed by searching
    const all = [
      [T.LABEL.attention, findings().map(f => findingRow(f, f.facts.map(x => x[1]).join(' ')))],
      ...Object.entries({
        agents: () => CATS.agents(s),
        skills: () => s.skills.map(k => ({ ...skillRow(k), find: k.description, why: T.TAG.mentioned })),
        hooks: () => s.hooks.map(h => hookRow(h, { find: `${h.by || ''} ${h.file} ${T.HOOK_MOMENT[h.event] || ''}` })),
        apps: () => s.apps.map(a => ({ ...appRow(a), find: a.dirs.join(' ') })),
        plugins: () => s.plugins.map(p => pluginRow(p, [agentName(p.agent), p.enabled === false ? T.TAG.off : ''].filter(Boolean).join(', '), { find: `${p.marketplace || ''} ${p.project || ''}` })),
        mcp: () => mcpRows(s.mcp, { tool: true, project: true, status: true }),
        worktrees: () => s.worktrees.map(w => worktreeRow(w, { find: `${w.repo} ${w.branch} ${w.path}` })),
        files: () => s.configFiles.map(f => row('file:' + f.path, f.path, agentName(f.agent), { dot: configFacts(f)[1]?.dot, find: T.fileRole(f.path) })),
      }).map(([c, rows]) => [T.CATEGORY[c].name, rows()]),
    ]
    return grouped(all.map(([title, rows]) => {
      const named = rows.filter(r => hit(wordsOf(r))), rest = rows.filter(r => !named.includes(r) && hit(r.find))
      return [title, [...named, ...rest.map(r => (r.why ? { ...r, tag: r.why } : r))]]
    }))
  }
  const measuredItem = (kind, path) => state.memory?.[scope].find(x => x.kind === kind && x.path === path)
  function memoryFact(kind, path) {
    const m = measuredItem(kind, path)
    return m ? [[T.FACT.memory, T.MEMORY.atStart(m.bytes, m.confirmed), shareOf(m.bytes, state.memory[scope].map(x => x.bytes)), { heavy: m.bytes >= HEAVY, dot: m.confirmed ? 'on' : 'linked' }]] : []
  }
  const shareOf = (n, all) => n / Math.max(1, ...all) // of the biggest one, as the bars in Chat Memory show it
  function otherSetup({ id, differs }) { // one more place a server is set up in, and below it what is not the same there
    const m = state.mcp.find(x => x.id === id)
    return { ...row('mcp:' + id, agentName(m.agent), T.MCP.where(base(m.file), m.scope === 'repo', state.project.inRepo), { dot: m.enabled ? 'on' : 'off' }), sub: differs.length ? T.MCP.different(differs.map(p => T.MCP.parts[p]).join(', ')) : T.MCP.same }
  }
  const itemsOf = rows => rows.filter(r => r.id)
  const memoryStatus = list => { const dot = !list.length ? 'quiet' : list.some(m => !m.confirmed) ? 'linked' : 'on'; return [dot, T.STATUS.memory[dot]] }
  /** The file a hook runs, from the redacted text of the settings that start it. null when they do not name one. */
  const scriptOf = h => once(`script ${h.id}`, () => {
    const found = findScript(wholeFile(`file:${h.file}#hooks`), h.event, h.script)
    return found && tilde(found.replace(/^\$(?:\{HOME\}|HOME)(?=\/)/, '~').replace(/^\$(?:\{CLAUDE_PROJECT_DIR\}|CLAUDE_PROJECT_DIR)(?=\/)/, () => state.project.path))
  })

  function parseFile(key) { // path[#jsonKey[:highlightedName]]
    const m = /^(.*?)(?:#([A-Za-z_]+)(?::(.+))?)?$/.exec(key)
    return { path: m[1], focus: m[2] || null, mark: m[3] || null }
  }

  /**
   * Everything the UI knows about one id. rows() = what opening it lists; go = where Enter leads when not to itself.
   * What the inspector shows of it: status [dot, words], users: the tools it belongs to,
   * facts [[name, value, share of a bar, how the bar looks]] in the order: what it does, where, how much, where from; path: its place on disk.
   */
  function node(id) {
    const i = id.indexOf(':')
    const kind = i < 0 ? id : id.slice(0, i), key = i < 0 ? '' : id.slice(i + 1), s = state, F = T.FACT, V = T.VALUE
    const none = { kind: 'gone', title: T.LABEL.notFound, facts: [], rows: () => [], explain: () => null }
    switch (kind) {
      case 'top': {
        return { kind, title: T.APP_NAME, facts: [], explain: () => null, rows: () => {
          const here = scope === 'repo', part = scoped(), fs_ = findings(), out = [H(T.LABEL.attention)]
          out.push(...fs_.map(f => findingRow(f)))
          if (!fs_.length) out.push(NOTE(here ? T.SCOPE.allClear : T.LABEL.allClear))
          if (here) {} // whether Codex was asked is about the whole Mac
          else if (s.codexFailed) out.push(NOTE(T.LABEL.codexFailed))
          else if (!s.agents.find(a => a.id === 'codex').checked && !s.loading.codex) out.push(NOTE(T.LABEL.codexUnchecked))
          return [...out, GAP, H(T.FRAME.overview), ...Object.keys(T.CATEGORY).map(c => {
            const n = itemsOf(CATS[c](part)).length
            return row('cat:' + c, T.CATEGORY[c].name, c === 'memory' ? memoryTag(memory(part)) : c === 'worktrees' && s.loading.worktrees && !s.worktrees.length ? V.counting : here && !n ? (c === 'worktrees' ? T.SCOPE.noFolders : T.SCOPE.globalOnly) : String(n), { dot: null })
          })]
        } }
      }
      case 'find': {
        const f = findings().find(x => x.id === id)
        return f ? { kind, title: T.FINDINGS[f.key].title(f.data), badge: f.badge, facts: f.facts, go: f.target, rows: () => [], explain: () => T.FINDINGS[f.key].explain({ ...f.data, fix: !!fixFor(id) }) } : none
      }
      case 'cat': return { kind, title: T.CATEGORY[key].name, line: T.CATEGORY[key].line, facts: [], rows: whole => { const rows = CATS[key](scoped(), whole); return rows.length || scope === 'global' ? rows : [NOTE(T.SCOPE.emptyPage)] }, explain: () => T.explain(id) }
      case 'memory': {
        const tool = key.startsWith('tool/') && s.agents.find(a => a.id === key.slice(5))
        if (tool) {
          const own = memory(scoped(), tool.id), of = kind => own.measured.filter(m => m.kind === kind)
          const all = bytesOf(own.measured)
          return { kind: 'list', title: T.MEMORY.ofTool(tool.name), status: memoryStatus(own.measured), measured: own.measured, facts: [[F.memory, memoryTag(own)],
            ...['instruction', 'skill'].filter(k => of(k).length).map(k => [T.MEMORY.kind[k], T.MEMORY.size(bytesOf(of(k)), of(k).some(m => !m.confirmed)), bytesOf(of(k)) / all, { dot: of(k).some(m => !m.confirmed) ? 'linked' : 'on' }]),
            ...(own.servers.length ? [[T.MEMORY.kind.mcp, T.MEMORY.servers(own.servers.length)]] : [])],
            explain: () => T.explain('memory:tool', { name: tool.name, upTo: own.upTo, servers: own.servers.length, shared: own.measured.some(m => m.shared), inProject: scope === 'repo' }), rows: () => [...memoryNote(), ...grouped(memoryGroups(own, { oneTool: true }))] }
        }
        if (key.startsWith('skill/')) {
          const all = memory(scoped()).measured, small = smallSkills(all, key === 'skill/small')
          return { kind: 'list', title: T.MEMORY.smaller(small.length), status: memoryStatus(small), measured: small, facts: [[F.memory, small.length ? T.MEMORY.size(bytesOf(small), !small[0].confirmed) : V.none], [F.count, String(small.length)]],
            explain: () => T.explain('memory:skill'), rows: () => grouped(memoryGroups({ measured: small, servers: [] })) }
        }
        const { measured, servers } = memory(scoped()), list = measured.filter(m => m.kind === key), on = key === 'mcp' ? servers : list
        return { kind: 'list', title: T.MEMORY.kind[key], status: memoryStatus(list), measured: list, facts: [[F.memory, list.length ? T.MEMORY.size(bytesOf(list), list.some(m => !m.confirmed)) : key === 'mcp' ? T.MEMORY.notMeasured : V.none], [F.count, String(on.length)]],
          explain: () => T.explain(id), rows: () => grouped(memoryGroups({ measured: list, servers: key === 'mcp' ? servers : [] })) }
      }
      case 'agent': {
        const a = s.agents.find(x => x.id === key)
        if (!a) return none
        const codex = key === 'codex', part = scoped(), hooks = count(part.hooks, h => h.agent === key)
        const atStart = memory(part, key)
        const { mode, codexRefresh, linked, off, loaded, manual } = agentSkillState(a, part, scope), confirmed = mode === 'confirmed'
        const skillsFact = confirmed ? V.skillsLoaded(a.total, a.manualLoaded) : (codexRefresh ? V.skillsLinkedCodex : V.skillsLinked)(linked.length, off.length)
        const known = toolRow(a, part), most = s.agents.map(x => bytesOf(memory(part, x.id).measured)), own = bytesOf(atStart.measured)
        return { kind, title: a.name, status: [known.dot, known.note || (confirmed ? T.TAG.loaded(loaded.length) : T.STATUS.notConfirmed)], files: part.configFiles.filter(f => f.agent === key).map(f => f.path), measured: atStart.measured,
          facts: [[F.skills, skillsFact], [F.hooks, String(hooks || V.none)], [F.memory, memoryTag(atStart), own ? shareOf(own, most) : null], ...(codex && confirmed && s.codexCheckedAt ? [[F.checked, V.ago(s.codexCheckedAt)]] : [])],
          explain: () => T.explain('agent', { name: a.name, codex: codexRefresh, checked: confirmed, total: a.total, manual: a.manualLoaded, linked: linked.length, off: off.length, inProject: scope === 'repo' }),
          settings: settingFacts(key), rows: () => toolRows(key) }
      }
      case 'cap': { const [tool, cap] = key.split('/'); return capNode(tool, cap) || none }
      case 'entry': { // something a settings file lists, without a file or a page of its own
        const [tool, cap] = key.split('/'), item = s.overview[tool]?.caps[cap]?.items.find(x => x.id === id)
        return item ? { kind, title: item.label, users: [tool], line: T.CAPABILITY[cap].line, facts: [[F.kind, nameOfCap(tool, cap)], ...scopeFact(item.scope === 'repo')], path: item.path, tools: [[tool, T.REL.usesIt]], go: 'file:' + item.path, rows: () => [], explain: () => T.explain('entry', { name: item.label, tool: agentName(tool), file: base(item.path) }) } : none
      }
      case 'list': {
        const [tool, which] = key.split('/'), s = scoped()
        const rows = { missing: () => s.missingClaudeSkills.map(skillRow), manual: () => agentSkillState(state.agents.find(a => a.id === tool), s, scope).manual.map(skillRow), folders: () => s.deadProjects.map(p => row('folder:' + p, p, '', { dot: 'leftover' })) }[which]
        const title = { missing: T.LISTS.claudeMissing, manual: T.LISTS.codexManual, folders: T.LISTS.deletedFolders }[which]
        return { kind, title, facts: [[F.tool, agentName(tool)], [F.count, String(itemsOf(rows()).length)]], rows, explain: () => which === 'folders' ? T.explain('folder', {}) : T.explain('list:' + which, { tool: agentName(tool) }) }
      }
      case 'skill': {
        const found = s.skills.find(x => x.path === key)
        if (!found) return none
        const here = scope === 'repo' && found.inProject // inside a project a tool sees its global links and the project's own
        const k = here ? { ...found, linked: Object.fromEntries(s.agents.map(a => [a.id, found.linked[a.id] || here.linked[a.id]])), disabledIn: here.disabledIn } : found
        const missing = s.missingClaudeSkills.includes(found) && !k.linked['claude-code'], works = reach(k)
        const from = (V.origin[k.source.kind] || V.origin.unknown)(k.source.ref)
        const { dot } = skillRow(found), can = works.filter(([st]) => st === 'loads' || st === 'linked').flatMap(([, ids]) => ids)
        return { kind, title: k.name, text: k.description, status: [dot, T.STATUS.skill[dot]], users: can, path: k.path, outline: `file:${k.skillFile}`,
          facts: [[F.starts, k.mode === 'user' ? V.manual : V.auto], ...works.map(([st, ids], n) => [n ? '' : F.works, V.reach(ids.map(agentName).join(', '), T.REACH[st])]),
            ...(k.uses == null ? [] : [[F.used, V.times(k.uses, k.lastUsedAt), k.uses ? shareOf(k.uses, s.skills.map(x => x.uses || 0)) : null]]), ...memoryFact('skill', key), [F.source, from], [F.added, k.created], ...scopeFact(k.scope === 'repo')],
          tools: works.flatMap(([st, ids]) => ids.map(a => [a, T.REACH[st]])), linkedOnly: works.some(([st]) => st === 'linked'),
          explain: () => T.explain('skill', { manual: k.mode === 'user', codex: !!k.loaded.codex, missing, off: !!k.disabledIn['claude-code'], fix: !!fixFor(id) }),
          rows: () => [fileRow(k.skillFile, T.REL.instructions), ...works.flatMap(([st, ids]) => ids.map(a => agentRow(a, T.REACH[st]))), ...(k.source.record ? [fileRow(k.source.record, T.REL.record)] : [])] }
      }
      case 'hook': {
        const h = s.hooks.find(x => x.id === key)
        if (!h) return none
        const app = s.apps.find(a => a.app === h.by), tool = agentName(h.agent), moment = T.hookMoment(h.event, h.unused)
        const script = h.event === 'script' ? h.file : scriptOf(h), W = T.STATUS.hook
        return { kind, title: hookTitle(h), status: app?.state === 'missing' ? ['leftover', W.gone] : h.unused ? ['leftover', W.unused] : h.event === 'script' ? ['quiet', W.quiet] : ['on', W.on], users: [h.agent],
          facts: [[F.runs, moment || h.event], ...(script && script !== h.file ? [[F.script, script]] : []), ...(h.by ? [[F.addedBy, h.by]] : []), ...scopeFact(h.scope === 'repo')], path: h.file, outline: script && `file:${script}`, tools: [[h.agent, h.unused ? moment : T.REL.runsIt]],
          explain: () => T.explain('hook', { event: h.event, tool, script: h.script, moment, by: h.by, unused: h.unused, appGone: app?.state === 'missing', fix: !!fixFor(id) }),
          rows: () => [fileRow(h.file, h.event in T.HOOK_MOMENT ? T.REL.settings : T.REL.script), ...(app ? [row('app:' + app.app, app.app, T.REL.addedIt)] : []), agentRow(h.agent, T.REL.runsIt)] }
      }
      case 'app': {
        const a = scoped().apps.find(x => x.app === key) || s.apps.find(x => x.app === key)
        if (!a) return none
        return { kind, title: a.app, status: [appRow(a).dot, T.APP_STATE[a.state]], users: [...new Set(a.wrote.map(h => h.agent))], facts: [[F.hooks, String(a.hooks || V.none)], ...(a.plugins ? [[T.CATEGORY.plugins.name, String(a.plugins)]] : []), ...(a.dirs.length ? a.dirs : [V.noFolders]).map((d, n) => [n ? '' : F.folder, d])], tools: [...new Set(a.wrote.map(h => h.agent))].map(t => [t, T.REL.runsAdded]),
          explain: () => T.explain('app', { app: a.app, state: a.state, hooks: a.hooks, plugins: a.plugins, folders: a.dirs.length }), rows: () => hookGroups(a.wrote) }
      }
      case 'plugin': {
        const p = s.plugins.find(x => x.id === key)
        if (!p) return none
        const { dot } = pluginRow(p)
        return { kind, title: p.name, status: [dot, T.STATUS.onOff[dot]], users: [p.agent], path: p.configFile, outline: base(p.configFile) === p.name ? `file:${p.configFile}` : null, // a file of its own, not the settings that list it
          facts: [...(p.by ? [[F.addedBy, p.by]] : []), ...(p.marketplace ? [[F.source, p.marketplace]] : []), ...(p.version ? [[F.version, p.version]] : []), ...(p.project ? [[F.project, p.project]] : scopeFact(p.scope === 'repo'))], tools: [[p.agent, p.enabled === null ? T.REL.unstated : p.enabled ? T.REL.usesIt : T.REACH.off]],
          explain: () => T.explain('plugin', { name: p.name, tool: agentName(p.agent), toolId: p.agent, enabled: p.enabled, fix: !!fixFor(id) }), rows: () => [fileRow(p.configFile, T.REL.settings), ...(p.by ? [row('app:' + p.by, p.by, T.REL.addedIt)] : []), agentRow(p.agent, T.REL.usesIt)] }
      }
      case 'mcp': {
        const m = s.mcp.find(x => x.id === key)
        if (!m) return none
        return { kind, title: m.name, status: m.differs.length ? ['attention', T.STATUS.differs(m.enabled)] : [m.enabled ? 'on' : 'off', T.STATUS.onOff[m.enabled ? 'on' : 'off']], users: [m.agent], path: m.file,
          places: [{ ...otherSetup({ id: key, differs: [] }), sub: '' }, ...m.others.map(otherSetup)],
          facts: [...(m.target ? [[F.connects, m.target]] : []), ...(m.envKeys.length ? [[F.settings, m.envKeys.join(', ')]] : []), ...scopeFact(m.scope === 'repo')],
          tools: [m, ...m.others.map(o => s.mcp.find(x => x.id === o.id))].map(x => [x.agent, `${x.enabled ? T.REL.usesIt : T.REACH.off} (${T.MCP.where(base(x.file), x.scope === 'repo', s.project.inRepo)})`]),
          explain: () => T.explain('mcp', { name: m.name, tool: agentName(m.agent), toolId: m.agent, web: !['stdio', 'unknown'].includes(m.transport), unknown: m.transport === 'unknown', enabled: m.enabled, canOpen: m.canOpen, differs: m.differs.length > 0 }),
          rows: () => [...(m.canOpen ? [row(`file:${m.file}${m.focus ? '#' + m.focus : ''}`, base(m.file), T.REL.settings)] : []), ...(s.agents.some(a => a.id === m.agent) ? [agentRow(m.agent, T.REL.usesIt)] : []), // Cursor has no page of its own
            ...(m.others.length ? [GAP, H(T.MCP.heading), ...m.others.map(otherSetup)] : [])] }
      }
      case 'wt': {
        const w = s.worktrees.find(x => x.path === key)
        if (!w) return none
        const { dot } = worktreeRow(w), checking = unchecked(w) && s.loading.worktrees
        return { kind, title: worktreeLabel(w), status: [dot, !w.exists ? T.TAG.missingFolder : checking ? V.counting : !w.onlyHere && unchecked(w) ? T.STATUS.unknown : T.STATUS.worktree[dot]], path: w.path, facts: [[F.branch, w.branch], ...(!w.exists ? [] : unchecked(w) && s.loading.worktrees ? [[F.online, V.counting]] : [[F.online, V.online(w.hasRemote, w.commits, w.otherCommits)], [F.edits, V.filesChanged(w.changedFiles)], ...(w.lastTouchedMs ? [[F.lastEdit, V.age(w.lastTouchedMs)]] : [])]), ...(w.isMain ? [] : [[F.copyOf, w.repoPath]])],
          explain: () => T.explain('worktree', { isMain: w.isMain, changed: w.changedFiles, commits: w.commits, other: w.otherCommits, hasRemote: w.hasRemote, unknown: unchecked(w) }),
          rows: () => s.worktrees.filter(x => x.repoPath === w.repoPath && x.path !== w.path).map(x => row('wt:' + x.path, worktreeLabel(x), x.isMain ? T.REL.mainFolder : '')) }
      }
      case 'folder': return { kind, title: key, status: ['leftover', T.TAG.missingFolder], users: ['codex'], facts: [], path: '~/.codex/config.toml', tools: [['codex', T.REL.remembersIt]], go: 'file:~/.codex/config.toml', rows: () => [], explain: () => T.explain('folder', { fix: !!fixFor(id) }) }
      case 'file': {
        const f = parseFile(key), skill = f.path.endsWith('/SKILL.md'), atStart = memoryFact('instruction', f.path)
        const m = measuredItem('instruction', f.path), dot = m && (m.confirmed ? 'on' : 'linked')
        const tools = m ? Object.keys(m.tools).map(a => [a, T.REL.readsIt]) : [...new Set([...s.configFiles.filter(c => c.path === f.path && c.agent !== 'shared').map(c => c.agent), ...(setUpFiles().get(f.path)?.agents || [])])].map(a => [a, T.REL.usesIt])
        return { kind, title: base(f.path), line: T.fileRole(f.path), facts: [...atStart, ...scopeFact(fileInRepo(f.path))], file: f, rows: () => [], path: f.path, outline: id, tools, users: tools.map(([a]) => a),
          status: s.secretKeys.some(k => k.file === f.path) ? ['secret', T.BADGE.security.text] : m ? [dot, T.STATUS.standing[dot]] : ['quiet', T.fileKind(f.path)],
          explain: () => T.explain('file', { role: T.fileRole(f.path), skill, secret: s.secretKeys.some(k => k.file === f.path), standing: atStart.length > 0, open: leaf() }) }
      }
    }
    return none
  }

  // ---- changes: what f can fix, planned and carried out by mutate.mjs ----
  // What f would fix for one id: { kind, wanted: the targets by name, total: how many items the id stands for }, or null.
  function fixFor(id) {
    const i = id.indexOf(':'), group = id.slice(0, i), key = id.slice(i + 1), s = state
    const gone = app => s.apps.find(a => a.app === app)?.state === 'missing' // "Checking…" may still turn out to be running
    const fix = (kind, all, can, target) => { const wanted = all.filter(can).map(target); return wanted.length ? { kind, wanted: new Set(wanted), total: all.length } : null }
    const links = list => fix('missing-link', list, () => true, k => `~/.claude/skills/${k.name}`)
    const folders = list => fix('dead-project', list, () => true, p => p)
    const scripts = list => fix('orphan-hook', list, h => h.unused && (!h.by || gone(h.by)), h => h.file)
    // Taking an installed plugin off this list could turn it back on, so only leftovers count.
    const plugins = list => fix('disabled-plugin', list, p => p.agent === 'claude-code' && p.enabled === false && !p.installed && p.scope === 'global', p => p.marketplace ? `${p.name}@${p.marketplace}` : p.name)
    switch (group) {
      case 'find': { const f = findings().find(x => x.id === id); return f ? fixFor(f.target) : null }
      case 'list': return key === 'claude-code/missing' ? links(scoped().missingClaudeSkills) : key === 'codex/folders' ? folders(scoped().deadProjects) : null
      case 'cat': return key === 'plugins' ? plugins(scoped().plugins.filter(p => p.enabled === false)) : null
      case 'skill': return links(s.missingClaudeSkills.filter(k => k.path === key))
      case 'folder': return folders(s.deadProjects.filter(p => p === key))
      case 'app': return scripts(scoped().apps.find(a => a.app === key)?.wrote || [])
      case 'hook': return scripts(s.hooks.filter(h => h.id === key))
      case 'plugin': return plugins(s.plugins.filter(p => p.id === key))
      case 'file': return fix('broken-symlink', s.brokenLinks.filter(l => l.path === key && l.scope !== 'repo'), () => true, l => l.path)
    }
    return null
  }
  const nameOf = action => action.kind === 'dead-project' ? tilde(action._op.projects[0]) : action.target
  function plan({ kind, wanted }) {
    const make = FIX_KINDS.includes(kind) ? planFix : planClean
    return make({ kinds: [kind] }).rows.filter(a => !a.blocked && wanted.has(nameOf(a)))
  }
  const toolsReading = link => Object.keys(TOOL_SKILL_DIRS).filter(t => TOOL_SKILL_DIRS[t].some(d => link.startsWith(`~/${d}/`)))

  // What covers the page: the key help, or one change at a time: idle -> preview -> result -> idle. Only a confirmed preview, or u on a result, writes anything.
  //   help:    {}
  //   preview: { fix, actions, impact } to apply, or { undo, rows } to undo; seen = it has been on screen, so keys typed blind cannot confirm it
  //   result:  { lines, undo? }
  // undo outlives them: the changes made in this session, latest last.
  let change = { phase: 'idle' }
  const undo = []
  const canStart = () => change.phase === 'idle' && !state.loading.codex // a reload would throw Codex's answer away
  function fixTarget() { // the selected row, or else the item whose page this is
    const v = view()
    return [v.target, ...(/^(?:skill|app|hook|plugin):/.test(v.fr.id) ? [v.fr.id] : [])].find(fixFor)
  }
  const attempt = fn => { try { return fn() } catch { return null } }
  function proposal(id) { // everything the preview tells the user, so that it can be compared with the truth when they answer
    const fix = fixFor(id), actions = (fix && attempt(() => plan(fix))) || []
    return { id, fix, actions, impact: planImpact(actions) }
  }
  const sameProposal = (a, b) => { const all = c => JSON.stringify([c.fix && [...c.fix.wanted, c.fix.total], c.actions, c.impact]); return all(a) === all(b) }
  function previewFix(p, note = '') { change = { phase: 'preview', ...p, note, scroll: 0, seen: false } }
  const onDisk = p => attempt(() => fs.lstatSync(p.replace(/^~/, os.homedir())))
  const drop = last => undo.splice(undo.indexOf(last), 1)
  // u was pressed. `atOnce` skips the preview when nothing else has changed since.
  function startUndo(last, atOnce = false) {
    let now = null
    try { now = restoreBackup({ id: last.id }) } catch (e) { if (e.code !== 'BACKUP_UNUSABLE') return undoFailed(last) }
    atOnce && now?.rows.every(r => !r.changed) ? applyUndo(last, now.seen) : previewUndo(last, now)
  }
  const undoFailed = last => finish(false, T.RESULT.undoFailed, [T.RESULT.undoFailedWhy(last.path)]) // last stays in undo, so u works again
  // `now` is what would be undone, and what is on disk at this moment; null when the undo copy is unusable.
  function previewUndo(last, now, note = '') {
    if (!now) drop(last) // or it would stand in the way of the changes before it
    change = { phase: 'preview', undo: last, rows: now?.rows, expect: now?.seen, note, scroll: 0, seen: false }
  }
  function finish(ok, title, lines, more = {}) { change = { phase: 'result', ok, title, lines: lines.filter(Boolean), scroll: 0, seen: false, ...more } }

  function applyFix() {
    const { actions, id } = change
    load() // what is on disk now decides, not what was there when the preview opened
    const now = proposal(id)
    if (!sameProposal(now, change)) { startLoading(); return previewFix(now, T.PREVIEW_CHANGE.moved) }
    const { fix } = now
    const run = attempt(() => executePlan(actions, { apply: true, label: 'tui' }))
    const done = run ? run.results.filter(r => r.status === 'applied').length : 0, failed = actions.length - done
    const backupId = run?.backupDir && base(run.backupDir)
    if (!done) {
      const cleared = !backupId || attempt(() => restoreBackup({ id: backupId, apply: true, discard: true }))?.discarded // no change, so no copy to keep
      reload()
      return finish(false, T.RESULT.failed, [T.RESULT.failedWhy, !cleared && T.RESULT.copyKept(tilde(run.backupDir))])
    }
    const last = { id: backupId, path: tilde(run.backupDir), from: view().fr.sel, title: T.CHANGE[fix.kind].done(done) }
    undo.push(last)
    explaining = false
    reload()
    finish(true, last.title, [failed && `${T.RESULT.partly(failed)}. ${T.RESULT.failedWhy}`, T.RESULT.undoHint, change.impact.privateFiles.length && T.RESULT.privateKept], { undo: last })
  }
  function applyUndo(last, expect) {
    let back, error
    try { back = restoreBackup({ id: last.id, apply: true, discard: true, expect }) } catch (e) { error = e }
    if (back?.moved) return previewUndo(last, back, T.PREVIEW_CHANGE.moved)
    const lost = error?.code === 'BACKUP_UNUSABLE'
    if (back || lost) drop(last)
    reload(last.from)
    if (lost) return finish(false, T.RESULT.undoImpossible, [T.PREVIEW_CHANGE.undoGone(last.path)])
    if (error) return undoFailed(last)
    finish(true, T.RESULT.undone, [`${T.PREVIEW_CHANGE.undoes}: ${last.title}.`, back.discarded ? T.RESULT.copyDeleted : T.RESULT.copyKept(last.path)])
  }
  function changeLines(w) {
    const P = T.PREVIEW_CHANGE, c = change, out = []
    const say = (text, mark = '') => out.push(...wrap(clean(text), w).map(l => line(l, mark)))
    const facts = list => out.push(line(), ...factLines(list.flatMap(([k, values]) => values.map((v, i) => [i ? '' : k, v])), w))
    const warn = list => { if (list.length) { out.push(line(), line(P.checkFirst, GOLD + BOLD)); for (const text of list) say(text) } }
    if (c.phase === 'help') return helpLines(w)
    if (c.phase === 'result') {
      say(c.title, BOLD)
      for (const text of c.lines) { out.push(line()); say(text) }
      if (c.undo) facts([[P.savedTo, [c.undo.path]]])
      return out
    }
    say(c.undo ? P.undoHeading : P.heading, GREEN + BOLD)
    out.push(line())
    if (c.note) { say(c.note, GOLD); out.push(line()) }
    if (c.undo) {
      if (!c.rows) { say(P.undoGone(c.undo.path), BOLD); return out }
      say(P.undoTitle, BOLD); say(P.undoEffect)
      facts([[P.undoes, [c.undo.title]], [P.restores, c.rows.map(r => tilde(r.path))]])
      warn(c.rows.filter(r => r.changed).map(r => P.editedSince(tilde(r.path))))
      return out
    }
    if (!c.actions.length) { say(P.nothing, BOLD); say(P.nothingWhy); return out }
    const kind = c.fix.kind, words = T.CHANGE[kind], names = c.actions.map(nameOf), left = c.fix.total - names.length
    const file = { 'dead-project': '~/.codex/config.toml', 'disabled-plugin': '~/.claude/settings.json' }[kind]
    const tools = { 'missing-link': ['claude-code'], 'disabled-plugin': ['claude-code'], 'broken-symlink': [...new Set(names.flatMap(toolsReading))] }[kind] || ['codex']
    say(words.title(names.length), BOLD); say(words.effect)
    facts([[words.items, names], ...(file ? [[P.file, [file]]] : []), [P.tools, [tools.map(agentName).join(', ')]], [P.savedTo, ['~/.mamemop-backups']]])
    warn([
      ...c.impact.folders.map(f => [f, [f.hasRemote === false && P.noCopy, f.changed && P.unsaved(f.changed), f.commits && f.hasRemote && P.notSent(f.commits), [f.hasRemote, f.changed, f.commits].includes(null) && P.unknown].filter(Boolean)])
        .filter(([, facts_]) => facts_.length).map(([f, facts_]) => P.folder(f.path, facts_.join(', '))),
      ...c.impact.privateFiles.map(P.privateFile),
      ...(left > 0 ? [P.left(left)] : []),
    ])
    return out
  }
  function helpLines(w) { // two columns, each drawn at its own place: arrows are not equally wide in every terminal
    const pairs = (list, col) => list.flatMap(([key, text]) => wrap(text, Math.max(8, w - col)).map((l, i) => ({ pieces: [...(i ? [] : [{ x: 0, t: key, s: BOLD }]), { x: col, t: l, s: '' }] })))
    const marks = T.MARKS.rows.map(([dot, text]) => ({ dot: theme.dot(dot), text })), half = Math.floor(w / 2), pairUp = marks.every(m => sw(m.text) + 6 <= half)
    const mark = (m, x) => m ? [{ x, t: m.dot, s: '' }, { x: x + 3, t: m.text, s: '' }] : []
    const rows = pairUp ? marks.slice(0, 3).map((m, i) => ({ pieces: [...mark(m, 0), ...mark(marks[i + 3], half)] })) : marks.map(m => ({ pieces: mark(m, 0) }))
    return [...pairs(utf8 ? T.KEYS : T.KEYS.map(([key, text]) => [T.asciiKey(key), text]), 11), line(), heading(T.MARKS.heading), ...rows]
  }
  const confirmable = () => change.phase === 'preview' && !!(change.undo ? change.rows : change.actions.length)
  function changeBlock(w, h) { // scrolls when it is too long; the question always stays in view
    const all = changeLines(w), ask = confirmable() ? [line(), line(T.PREVIEW_CHANGE.prompt, GREEN + BOLD)] : [], room = Math.max(1, h - ask.length)
    change.more = Math.max(0, all.length - room)
    change.scroll = Math.max(0, Math.min(change.scroll, change.more))
    page = Math.max(1, room - 1)
    return [...all.slice(change.scroll, change.scroll + room), ...ask]
  }

  const previews = new Map() // what was read from files, and what was made of it, until the next refresh
  function once(key, make) {
    if (!previews.has(key)) previews.set(key, make())
    return previews.get(key)
  }
  const preview = (id, maxLines = 400) => once(`${maxLines} ${id}`, () => { // lazy; ALWAYS through the redaction gate
    const { path, focus } = parseFile(id.slice('file:'.length))
    return safeReadPreview(path, { maxLines, jsonFocusKey: focus })
  })
  // The gate always reads and hides the same part of a file. For counting what is in it, all of that part is needed.
  const wholeFile = id => preview(id, Infinity)
  const outlineOf = id => once(`outline ${id}`, () => { // of a file, or null when it has no parts to name
    const { path, focus } = parseFile(id.slice('file:'.length)), p = isMarkdown(path) ? preview(id) : wholeFile(id)
    return p.ok && !p.blocked ? outline(path, p, focus) : null
  })

  // The file behind one row, as an id that opens it, or null: only what the row's own page would open too.
  function fileOf(id) {
    const n = node(id)
    if (n.kind === 'file') return id
    if (n.go) return fileOf(n.go)
    return ['skill', 'hook', 'plugin', 'mcp'].includes(n.kind) ? n.rows().find(r => r.id?.startsWith('file:'))?.id ?? null : null
  }

  // ---- navigation state ----
  const stack = [{ id: 'top', sel: null, filter: '', scroll: 0 }]
  let typing = false, explaining = false
  const VIEWS = Object.keys(T.VIEW.names)
  let chosen = null // what v picked, for every list; until then nothing about views is drawn
  const top = () => stack[stack.length - 1]
  const leaf = () => top().id.startsWith('file:')
  const listFrame = () => leaf() ? stack[stack.length - 2] : top()
  const listing = () => !leaf() && (top().id === 'top' ? !!top().filter : ['cat', 'list'].includes(node(top().id).kind)) // the pages whose rows v can preview
  const activeView = () => listing() && !explaining ? chosen : null
  function rowsOf(fr) {
    if (fr.filter && fr.id === 'top') { const found = searchAll(fr.filter); return found.length ? found : [NOTE(T.LABEL.noMatch(fr.filter))] }
    const rows = node(fr.id).rows(!!fr.filter)
    if (!fr.filter) return rows
    const q = fr.filter.toLowerCase(), out = []
    let head = null
    for (const r of rows) {
      if (r.h) head = r
      else if (r.id && clean(wordsOf(r)).toLowerCase().includes(q)) { if (head) { if (out.length) out.push(GAP); out.push(head); head = null } out.push(r) }
    }
    return out.length ? out : [NOTE(T.LABEL.noMatch(fr.filter))]
  }
  function view() {
    const fr = listFrame(), rows = rowsOf(fr), items = itemsOf(rows)
    const at = items.findIndex(r => r.id === fr.sel)
    fr.sel = items[Math.max(0, at)]?.id ?? null // tracked by id: background loading reorders rows under the cursor
    return { fr, rows, items, at: Math.max(0, at), sel: fr.sel, target: leaf() ? top().id : fr.sel || fr.id }
  }

  // ---- rendering ----
  const utf8 = isUtf8(process.env), depth = color ? process.stdout.getColorDepth?.() ?? 8 : 1
  const HEAVY = 10000 // bytes from which one item stands out in Chat Memory
  let themeName, theme, GREEN, GOLD, WOOD, CORAL, NO_INK, NOTE_INK
  function wear(name) {
    themeName = name
    theme = createTheme({ name, color, depth, utf8, measure: sw })
    ;({ green: GREEN, gold: GOLD, wood: WOOD, coral: CORAL, none: NO_INK } = theme.ink)
    NOTE_INK = { on: GREEN, leftover: WOOD, secret: CORAL }
  }
  wear(startTheme(wanted))
  let themeChanged = false // until the next key, the header names the theme that t just picked
  let ambiguous = 2 // cells the terminal gives to a character like "─": 2 is safe until it has answered WIDTH_PROBE
  const dotW = r => !r.dot ? 0 : utf8 ? ambiguous + 1 : 2 // the dot and the blank after it
  const size = () => ({ cols: process.stdout.columns || 80, rows: process.stdout.rows || 24 })
  const line = (t = '', s = '') => ({ t, s })
  const heading = t => ({ ...line(t, WOOD), heading: true }) // a line runs from it to the edge

  // Green only for what is confirmed: "linked" is not.
  const tint = (text, whole = text) => whole === T.REACH.loads ? `${GREEN}${text}${NO_INK}` : text
  // What stands beside a name, as plain text and in colour.
  const factText = r => { const facts = [clean(r.tag), r.note].filter(Boolean).join(', '); return r.status && facts ? r.status.padEnd(5) + facts : r.status + facts }
  function drawFacts(r, room = Infinity) { // without room for everything, what is worth a look stays and the quiet facts go
    const text = factText(r), quiet = r.note ? sw(text) > room ? factText({ ...r, tag: '' }).slice(0, -r.note.length) : text.slice(0, -r.note.length) : text
    return `${DIM}${tint(quiet)}${PLAIN}${r.note ? `${NOTE_INK[r.dot] ?? GOLD}${r.note}${NO_INK}` : ''}`
  }
  function factLines(facts, w) {
    const col = Math.max(...facts.map(f => sw(f[0])), 0) + 3
    return facts.flatMap(([k, v, share = null, bar = {}]) => {
      const lines = wrap(clean(v), Math.max(10, w - col)), room = Math.min(20, w - col - sw(lines.at(-1)) - 2)
      return lines.map((l, i) => line(theme.pair(i ? '' : k, tint(l, v), col, !/^[~/]/.test(v)) + (share != null && room >= 8 && i === lines.length - 1 ? '  ' + theme.bar(share, room, bar) : '')))
    })
  }
  // A title sits in the frame around its page. Only when it is too long for that, it is the first thing inside.
  const inFrame = (title, w) => sw(clean(title)) <= w - 4 ? clean(title) : ''
  const titleLines = (title, w) => inFrame(title, w) ? [] : wrap(clean(title), w).map(l => line(l, BOLD))
  const badgeLine = badge => { const { dot, text } = T.BADGE[badge]; return line(`${theme.dot(dot)} ${NOTE_INK[dot] ?? GOLD}${text}${NO_INK}`) }
  let lastSummary = null
  const SEP = utf8 ? ' · ' : ', ', shortTool = id => T.SHORT_TOOL[id] || agentName(id)
  function statusLines({ status, users = [] }, w) { // what state it is in, then the tools it belongs to
    const [dot, said] = status, words = said[0].toUpperCase() + said.slice(1), ink = { on: GREEN, leftover: WOOD, secret: CORAL, attention: GOLD }[dot]
    const state = `${theme.dot(dot)} ${ink ? `${ink}${words}${NO_INK}` : words}`, tools = clean(users.map(shortTool).join(SEP))
    if (!tools) return [line(state)]
    return sw(state) + 3 + sw(tools) <= w ? [line(`${state}   ${DIM}${tools}${PLAIN}`)] : [line(state), ...wrap(tools, w).map(l => line(l, DIM))]
  }
  function pathLine(p, w) { // one row, whatever its length: the end of a path says more than its start
    const text = clean(p), parts = text.split('/')
    while (parts.length > 1 && sw([ELL, ...parts].join('/')) > w) parts.shift()
    return line(sw(text) <= w ? text : [ELL, ...parts].join('/'), DIM)
  }
  /** What to know about one item, in the same order for every kind: title, status and tools, words, facts, what is in it, path. With h it fills h rows, and the path is the last. tight: fewer blank rows. */
  function glance(id, w, { head = true, h = 0, tight = false } = {}) {
    const n = node(id), out = []
    if (head) out.push(...titleLines(n.title, w), ...(n.badge ? [badgeLine(n.badge)] : n.status ? statusLines(n, w) : []))
    const block = (lines, gap = true) => { if (lines.length) out.push(...(out.length && gap ? [line()] : []), ...lines) }
    if (n.line) block(wrap(n.line, w).map(l => line(l)))
    if (n.text) { const sum = summarize(clean(n.text), w, 4); lastSummary = { full: clean(n.text), lines: sum, w }; block(sum.map(l => line(l)), !tight) }
    const p = h && n.kind === 'file' ? preview(id) : null
    block(factLines([...n.facts, ...(p?.ok && !p.blocked ? [[T.FACT.length, T.VIEW.length(T.VIEW.lines(p.totalLines), p.redactedCount)]] : [])], w))
    if (h) {
      const room = h - out.length - (n.path ? 3 : 1)
      if (room > 1) block(partLines(id, w, room))
      out.length = Math.min(out.length, n.path ? h - 1 : h)
      while (n.path && out.length < h - 1) out.push(line())
    }
    if (n.path) out.push(...(h || tight ? [] : [line()]), pathLine(n.path, w))
    return out
  }
  // What an item is made of, under one heading, in at most `room` rows. page: it stands on the item's own page, whose rows already name the places and files.
  function partLines(id, w, room, { page: onPage = false } = {}) {
    const n = node(id), under = (title, lines) => lines.length && room > 1 ? [heading(title), ...lines.slice(0, room - 1)] : []
    if (n.places && !onPage) {
      const names = n.places.map(r => clean(r.label)), col = Math.max(...names.map(sw)) + 3, rows = n.places.map((r, i) => [line(`${theme.dot(r.dot)} ${theme.pair(names[i], clean(r.tag), col)}`), ...(r.sub ? wrap(r.sub, w - 4).map(l => ({ ...line(l, DIM), indent: 4 })) : [])])
      return under(T.MCP.heading, rows.flat())
    }
    if (n.inside && !onPage) {
      const rows = itemsOf(n.inside()), most = rows.length > room - 1 ? room - 2 : rows.length
      return under(T.CAP.inside, [...rows.slice(0, Math.max(0, most)).map(r => line(`${clean(r.label)}${factText(r) ? `  ${DIM}${factText(r).replace(/ +/g, ' ')}${PLAIN}` : ''}`)), ...(most < rows.length ? [line(T.VIEW.moreItems(rows.length - most), DIM)] : [])])
    }
    if (n.files?.length && !onPage) {
      const files = under(T.MCP.heading, n.files.map(p => pathLine(p, w))), biggest = room - files.length - 1
      return [...files, ...(biggest > 1 && n.measured.length ? [line(), ...biggestLines(n.measured, w, biggest)] : [])]
    }
    if (n.measured?.length && !onPage) return biggestLines(n.measured, w, room)
    if (!n.outline) return []
    const o = outlineOf(n.outline)
    if (!o) return []
    const read = o.kind === 'headings' ? preview(n.outline) : wholeFile(n.outline), notes = read.truncated ? wrap(T.VIEW.cut(read.lines.length), w).map(l => line(l, GOLD)) : []
    const lines = structureLines(o, w, room - 1 - notes.length)
    return lines.length ? under(o.kind === 'sections' ? T.VIEW.sections : T.VIEW.outline, [...lines, ...notes]) : []
  }
  function biggestLines(measured, w, room) {
    const shown = [...measured].sort((a, b) => b.bytes - a.bytes).slice(0, Math.min(8, room - 1)), names = shown.map(m => clean(m.name)), sizes = shown.map(m => T.MEMORY.size(m.bytes))
    const sizeW = Math.max(...sizes.map(sw)), nameW = Math.min(Math.max(...names.map(sw)), w - sizeW - 14), cells = Math.min(20, w - nameW - sizeW - 4)
    return [heading(T.MEMORY.ranked), ...shown.map((m, i) => line(`${fit(names[i], nameW)}  ${DIM}${sizes[i].padStart(sizeW)}${PLAIN}  ${theme.bar(m.bytes / shown[0].bytes, cells, { heavy: m.bytes >= HEAVY, dot: m.confirmed ? 'on' : 'linked' })}`))]
  }
  function explainLines(id, w) { // Layer 1
    const e = node(id).explain()
    if (!e) return []
    const col = w >= 60 ? 18 : 0, tw = Math.min(w - col, 84), out = []
    for (const k of ['means', 'matters', 'todo', 'hint']) {
      if (!e[k]) continue
      if (out.length && k !== 'hint') out.push(line())
      const head = T.EXPLAIN_HEADINGS[k], body = wrap(clean(e[k]), tw), mark = k === 'hint' ? DIM : BOLD
      if (!col) out.push(line(head, mark))
      body.forEach((l, i) => out.push(line(col ? `${mark}${(i ? '' : head).padEnd(col)}${PLAIN}${l}` : l)))
    }
    return out
  }
  function beanSays() { // the bean, for what was found in this scope
    const found = findings(), keys = count(found, f => f.key === 'secret'), mood = keys ? 'secret' : found.length ? 'attention' : 'tidy'
    const bean = renderMascot(mood, { color, ascii: !utf8, depth, ambiguous, n: keys || found.length })
    return { ...bean, say: theme.say(mood !== 'tidy' ? bean.say : pending() || (scope === 'repo' ? T.SCOPE.allClear : bean.say)) } // it is not all tidy before everything was looked at
  }
  function listLines(v, w, h, { inlineAt = null, rows = v.rows } = {}) { // list pane, windowed so the selection (and its inline block) stays visible. rows: only some of them
    const n = node(v.fr.id), items = itemsOf(rows)
    let out = []
    if (!['top', 'cat', 'list'].includes(n.kind)) {
      const own = n.settings ? factLines(n.settings, w) : glance(v.fr.id, w, { tight: h < 24 })
      if (own.length) out.push(...own, line())
      if (v.items.length && !v.rows[0].h && !n.settings) out.push(heading(T.LABEL.related)) // the page of a tool has headings of its own
    }
    // A page with bars: name, size, bar. The bar comes last, since terminals disagree about how wide its character is.
    // Its servers have no size, so they line up among themselves and never narrow the bars.
    const barPage = items.some(r => r.bar), inBars = r => barPage && !r.id.startsWith('mcp:')
    // Facts share one column and are never cut: long ones start a little earlier, or go below the name. Quiet ones give way to what is worth
    // a look, but not those of a server, which may be all that tells it from the next.
    const facts = new Map(items.map(r => [r, factText(r)])), dots = Math.max(0, ...items.map(dotW)), inner = w - 2 - dots
    const least = r => sw(r.note && !r.id.startsWith('mcp:') ? factText({ ...r, tag: '' }) : facts.get(r)), beside = r => sw(clean(r.label)) + 2
    const overflows = r => facts.get(r) && !r.sub && beside(r) + least(r) > inner
    const tagged = items.filter(r => facts.get(r) && !inBars(r) && !overflows(r))
    const tagCol = tagged.length ? Math.min(Math.max(...tagged.map(beside)) + 1, Math.max(Math.floor(inner / 2), inner - Math.max(...tagged.map(r => sw(facts.get(r)))))) : 0
    const measured = items.filter(r => r.tag && inBars(r)), barred = measured.filter(r => r.bar), BAR_MIN = 7
    const sizeW = Math.max(0, ...barred.map(r => sw(r.tag))), nameW = Math.max(12, Math.min(inner - sizeW - 4 - BAR_MIN, Math.max(0, ...measured.map(r => sw(clean(r.label))))))
    const barCells = Math.min(60, inner - nameW - sizeW - 4)
    const withBar = r => `${fit(clean(r.label), nameW)}  ${DIM}${r.bar ? fit(r.tag, sizeW) : r.tag}${PLAIN}${r.bar ? '  ' + theme.bar(r.bar, barCells, r) : ''}`
    let a = 0, b = 0, blockH = 0, afterBlock = false
    for (const r of rows) {
      if (r.gap) { if (afterBlock) blockH--; else out.push(line()); afterBlock = false; continue } // the block already ends in a blank
      afterBlock = false
      if (r.h) out.push(heading(clean(r.h)))
      else if (!r.id) out.push(...wrap(clean(r.note), w - 2).map(l => line('  ' + l, DIM)))
      else {
        const sel = r.id === v.sel, label = clean(r.label), below = overflows(r), at = Math.max(beside(r), Math.min(tagCol, inner - least(r)))
        if (sel) a = out.length
        out.push({ item: r, sel, t: r.tag && inBars(r) ? withBar(r) : facts.get(r) && !below ? `${label}${' '.repeat(at - sw(label))}${drawFacts(r, inner - at)}` : label })
        if (below && sw(facts.get(r)) <= inner - 2) out.push({ ...line(drawFacts(r)), indent: 4 + dots })
        else if (below || r.sub) out.push(...wrap(below ? facts.get(r) : r.sub, inner - 2).map(l => ({ ...line(l, DIM), indent: 4 + dots })))
        if (sel && inlineAt) { out.push(line(), ...inlineAt.map(l => ({ ...l, indent: 4 })), line()); blockH = inlineAt.length + 2; afterBlock = true }
        if (sel) b = out.length
      }
    }
    if (!rows.length && scope === 'repo' && ['cat', 'list', 'agent'].includes(n.kind)) out.push(...wrap(T.SCOPE.emptyPage, w - 2).map(l => line('  ' + l, DIM)))
    else if (!rows.length && ['cat', 'list'].includes(n.kind)) out.push(line('  ' + T.LABEL.empty, DIM))
    if (n.kind === 'cap' && !explaining && size().cols < WIDE_MIN_COLS) out.push(...explainLines(v.fr.id, w)) // on a wide one this stands beside it
    // On a low terminal nothing stands beside the page of an item, so what is in it goes below, where there is room.
    if (!inlineAt && !leaf() && size().cols < WIDE_MIN_COLS && !['top', 'cat', 'list'].includes(n.kind)) {
      const parts = partLines(v.fr.id, w, h - out.length - 1, { page: true })
      if (parts.length) out.push(line(), ...parts)
    }
    // Scroll as if Explain were closed, then only as far as needed to show the block: the list moves as little as possible.
    let start = Math.max(0, Math.min(a - Math.floor(h / 2), out.length - blockH - h))
    start = Math.min(a, Math.max(start, b - h))
    if (v.at === 0 && b <= h) start = 0 // a page opens on its title and facts
    const shown = out.slice(start, start + h)
    if (!leaf()) page = Math.max(1, count(shown, l => l.item) - 1)
    if (shown.at(-1)?.heading) shown.pop() // a heading with none of its rows on screen says nothing
    return shown
  }
  // One row of a file with its line number: { x: text, n: number or 0 when the line goes on, mark }
  const numbered = l => line(`${l.mark ? GREEN + BOLD : DIM}${(l.n ? (l.mark ? '> ' : '') + l.n : '').padStart(4)}${PLAIN}${NO_INK}  ${l.mark ? BOLD : ''}${l.x}`)
  function previewLines(w, h) { // Layer 2
    const t = top(), p = preview(t.id), { file } = node(t.id)
    const notes = [file.path, ...scopeFact(fileInRepo(file.path)).map(f => f.join(': ')), [file.focus ? T.PREVIEW.part(file.focus) : '', p.redactedCount ? T.PREVIEW.hidden(p.redactedCount) : '', p.truncated ? T.PREVIEW.short(p.lines.length) : ''].filter(Boolean).join(' ')]
    const out = [...titleLines(base(file.path), w), ...notes.filter(Boolean).flatMap(x => wrap(clean(x), w)).map(l => line(l, DIM)), line()]
    if (!p.ok) return [...out, line(T.PREVIEW.missing, DIM)]
    if (t.wrapW !== w) {
      t.wrapW = w
      t.vis = p.lines.flatMap((l, i) => wrap(plain(l), w - 6).map((x, j) => ({ x, n: j ? 0 : i + 1, at: i + 1, mark: !!file.mark && l.includes(`"${file.mark}"`) })))
      if (t.srcLine) t.scroll = Math.max(0, t.vis.findIndex(l => l.at === t.srcLine))
    }
    const room = Math.max(1, h - out.length)
    page = Math.max(1, room - 1)
    if (t.scroll == null) { const m = t.vis.findIndex(l => l.mark); t.scroll = m >= room ? m - Math.floor(room / 2) : 0 }
    t.scroll = Math.max(0, Math.min(t.scroll, t.vis.length - room))
    t.srcLine = t.vis[t.scroll]?.at || 1
    for (const l of t.vis.slice(t.scroll, t.scroll + room)) out.push(numbered(l))
    return out
  }

  // ---- views: what v shows about the selected row, beside the list or below it ----
  // Rows for as many of these lines as fit; { rows, whole }. show(line, i) gives the wrapped rows of one line.
  function fill(lines, room, show) {
    const rows = []
    for (const [i, l] of lines.entries()) {
      rows.push(...show(l, i))
      if (rows.length > room) return { rows: rows.slice(0, room), whole: false }
    }
    return { rows, whole: true }
  }
  /** The named parts of a file with their line and length, in at most max rows. */
  function outlineLines(items, w, max, size, atLeast) {
    const shown = items.length > max ? items.slice(0, Math.max(1, max - 1)) : items, least = Math.min(...items.map(h => h.level))
    const counts = shown.map(h => h.open ? atLeast(h.count) : size(h.count)), countW = Math.max(...counts.map(sw)), textW = w - 6 - 2 - countW
    const out = shown.map((h, i) => line(`${DIM}${String(h.line).padStart(4)}${PLAIN}  ${fit('  '.repeat(Math.min(3, h.level - least)) + clean(h.text), textW)}  ${DIM}${counts[i].padStart(countW)}${PLAIN}`))
    if (shown.length < items.length && max > 1) out.push(line(' '.repeat(6) + T.VIEW.moreItems(items.length - shown.length), DIM))
    return out
  }
  function singlesLine(names, w) { // names of settings that hold one value, as many as fit in one row
    let n = names.length
    const text = () => T.VIEW.singles([...names.slice(0, n).map(clean), ...(n < names.length ? [T.VIEW.andMore(names.length - n)] : [])].join(', '))
    while (n > 0 && sw(text()) > w) n--
    return line(n ? text() : T.VIEW.singles(String(names.length)), DIM)
  }
  // What outline() found, in at most max rows. A script without functions shows its first lines instead.
  function structureLines(o, w, max) {
    if (max < 1) return []
    const out = o.kind === 'script' && o.about && max > 3 ? [...summarize(clean(o.about), w, 2).map(l => line(l)), line()] : [], singles = o.singles.length && (max > 2 || !o.items.length) ? [singlesLine(o.singles, w)] : []
    const words = o.kind === 'sections' ? [T.VIEW.entries, T.VIEW.atLeastEntries] : [T.VIEW.lines, T.VIEW.atLeast]
    if (o.items.length) out.push(...outlineLines(o.items, w, max - out.length - singles.length, ...words))
    else if (o.kind === 'script') out.push(...o.code.slice(0, Math.min(8, max - out.length)).map(l => numbered({ x: fit(clean(l.text), w - 6).trimEnd(), n: l.line })))
    return [...out, ...singles]
  }
  function readLines(id, w, h, roomy) { // built only from what preview() returned, so from redacted lines
    const target = fileOf(id), say = (text, s = '') => wrap(clean(text), w).map(l => line(l, s))
    if (!target) return say(T.VIEW.noFile, DIM)
    const p = preview(target), { file } = node(target), n = node(id), gap = roomy ? [line()] : [], parts = file.mark ? null : outlineOf(target)
    if (!p.ok) return [...say(file.path, DIM), ...say(T.PREVIEW.missing, DIM)]
    if (p.blocked) return [...say(file.path, DIM), ...p.lines.flatMap(l => say(l))]
    const skill = n.kind === 'skill', md = parts?.kind === 'headings' ? parts : null, atStart = n.facts.filter(([k]) => k === T.FACT.memory)
    const out = []
    if (skill && md?.about) out.push(...summarize(clean(md.about), w, roomy ? 4 : 2).map(l => line(l)), ...gap)
    const facts = [...(skill ? n.facts.filter(([k]) => k === T.FACT.starts) : [[T.FACT.file, file.path]]), ...atStart]
    out.push(...factLines(facts, w))
    out.push(...say([p.truncated ? '' : `${T.VIEW.lines(p.totalLines)}.`, file.focus ? T.PREVIEW.part(file.focus) : '', p.redactedCount ? T.PREVIEW.hidden(p.redactedCount) : ''].filter(Boolean).join(' '), DIM).filter(l => l.t))
    if (p.truncated) out.push(...say(T.VIEW.cut(p.lines.length), GOLD))
    out.push(...gap)
    if (parts?.items.length || parts?.singles.length) {
      out.push(heading(parts.kind === 'sections' ? T.VIEW.sections : T.VIEW.outline), ...structureLines(parts, w, Math.max(2, Math.floor((h - out.length) / 2))), line())
      if (roomy) out.push(heading(T.VIEW.text))
    }
    const room = Math.max(0, h - out.length - 1) // the last row says how to read on
    const enough = l => clean(l).slice(0, (room + 1) * w) // a file can be one huge line: wrap no more of it than can be seen
    let text
    if (md?.items.length) {
      const body = md.body.filter((l, i, all) => l.text.trim() || (i && all[i - 1].text.trim())) // one blank line is enough
      while (body.length && !body[0].text.trim()) body.shift()
      text = fill(body, room, l => wrap(enough(l.text), w - (l.code ? 2 : 0)).map(x => ({ ...line(x, l.heading ? BOLD : ''), indent: l.code ? 2 : 0 })))
    } else {
      const at = file.mark ? p.lines.findIndex(l => l.includes(`"${file.mark}"`)) : -1, from = at >= room ? at - Math.floor(room / 2) : 0
      text = fill(p.lines.slice(from), room, (l, i) => wrap(enough(l), w - 6).map((x, j) => numbered({ x, n: j ? 0 : from + i + 1, mark: from + i === at })))
      text.whole &&= from === 0
    }
    out.push(...text.rows)
    if (!text.whole || p.truncated) out.push(...say(p.truncated ? T.VIEW.readCut : T.VIEW.readOn, DIM))
    return out
  }
  function toolLines(id, w) {
    const n = node(id), { tools = [], linkedOnly } = n.go ? node(n.go) : n
    if (!tools.length) return wrap(T.VIEW.noTools, w).map(l => line(l, DIM))
    const dots = { [T.REACH.loads]: 'on', [T.REACH.linked]: 'linked', [T.REACH.off]: 'off', [T.REACH.none]: 'off' }, names = tools.map(([a]) => clean(agentName(a))), col = Math.max(...names.map(sw)) + 3
    // Every row gets the same kind of dot, so they line up however wide the terminal draws it.
    return [heading(T.VIEW.whichTools), ...(tools.every(([, how]) => dots[how]) ? tools.map(([, how], i) => line(`${theme.dot(dots[how])} ${theme.pair(names[i], tint(how), col)}`)) : factLines(tools.map(([, how], i) => [names[i], how]), w)), ...(linkedOnly ? [line(), ...wrap(T.VIEW.linkedNote, w).map(l => line(l, DIM))] : [])]
  }
  function weightLines(id, items, w) {
    const measured = r => { const at = r.id.indexOf(':'); return measuredItem({ skill: 'skill', file: 'instruction' }[r.id.slice(0, at)], r.id.slice(at + 1)) }
    const own = measured({ id }), n = node(id), fact = n.facts.find(([k]) => k === T.FACT.memory)
    if (own) {
      const { rank, of, share } = rankOf(own.bytes, items.map(measured).filter(Boolean).map(m => m.bytes))
      return factLines([fact, [T.VIEW.rank, T.VIEW.ranked(rank, of)], [T.VIEW.share, T.VIEW.shared(share), share, { dot: own.confirmed ? 'on' : 'linked' }]], w)
    }
    if (fact) return factLines(n.facts.filter(([k]) => k === T.FACT.memory || Object.values(T.MEMORY.kind).includes(k)), w) // a tool, or a group
    const why = state.loading.memory ? T.VALUE.counting : !state.memory ? T.MEMORY.failed : { skill: T.VIEW.skillNotRead, mcp: T.VIEW.serverNotMeasured }[n.kind] || T.VIEW.notRead
    return wrap(why, w).map(l => line(l))
  }
  function viewLines(v, w, h, { roomy }) {
    const bar = line(VIEWS.map(x => x === chosen ? `${GREEN}${BOLD}[${T.VIEW.names[x]}]${PLAIN}${NO_INK}` : T.VIEW.names[x]).join('  '))
    const head = roomy ? [bar, line(), ...(chosen === 'overview' || inFrame(node(v.sel).title, w) ? [] : [...titleLines(node(v.sel).title, w), line()])] : [bar]
    const room = Math.max(1, h - head.length)
    const body = { overview: () => glance(v.sel, w, { h: room }), read: () => readLines(v.sel, w, room, roomy), tools: () => toolLines(v.sel, w), memory: () => weightLines(v.sel, v.fr.id === 'cat:memory' && !v.fr.filter ? itemsOf(node(v.fr.id).rows(true)) : v.items, w) }[chosen]()
    return [...head, ...body].slice(0, h)
  }

  function explainPane(v, w) { // Explain beside a list, and below it the facts, when there is room
    const n = node(v.target), head = [...titleLines(n.title, w), ...(n.badge ? [badgeLine(n.badge)] : [])]
    return [...head, ...(head.length ? [line()] : []), ...explainLines(v.target, w), line()]
  }
  function moreFacts(v, w) {
    const facts = glance(v.sel, w, { head: false })
    return facts.length ? [heading(node(v.sel).kind === 'skill' ? T.LABEL.aboutSkill : T.LABEL.about), ...facts] : []
  }

  let frameNo = 0, forceClear = false, page = 10 // page = how far PageUp and PageDown go: what the last frame could show
  function footer(v, cols, wide) {
    const items = v.items.length > 0
    const keys = change.phase === 'preview' ? [confirmable() ? 'apply' : null, 'cancel', change.more ? 'scroll' : null, 'quit'].filter(Boolean)
      : change.phase === 'help' ? [change.more ? 'scroll' : null, 'closeKeys', 'quit'].filter(Boolean)
      : change.phase === 'result' ? [change.undo ? 'undo' : null, 'done', change.more ? 'scroll' : null, 'quit'].filter(Boolean)
      : typing ? ['typing', 'endTyping', 'clear']
      : [leaf() ? 'scroll' : items ? 'move' : null, !leaf() && items ? 'open' : null,
        !explaining && !leaf() && v.fr.filter ? 'clearSearch' : stack.length > 1 ? (explaining ? 'backOnly' : 'back') : null, // each key is named once
        explaining ? 'close' : 'explain', listing() && items && !explaining ? 'view' : null, canStart() && fixTarget() ? 'fix' : null, canStart() && undo.length ? 'undo' : null, leaf() || v.fr.filter ? null : 'search', scope === 'repo' ? 'scopeAll' : state.project.inRepo ? 'scopeProject' : 'scopeFolder', 'theme', 'keys', 'quit'].filter(Boolean)
    const say = long => keys.map(k => T.FOOTER[k][long ? 1 : 0]).join(long ? '    ' : '  ')
    const long = wide && sw(say(true)) <= cols - 4, text = () => say(long) // shorter words before fewer keys
    const tab = ['scopeAll', 'scopeProject', 'scopeFolder']
    for (const k of stack.length > 1 ? ['theme', ...tab, 'search', 'move', 'scroll', 'undo', 'fix', 'view', 'explain', 'keys'] : ['theme', 'search', 'move', 'undo', 'fix', 'view', 'explain', 'keys', ...tab]) if (sw(text()) > cols - 4 && keys.includes(k)) keys.splice(keys.indexOf(k), 1)
    return text()
  }
  const pending = () => state.loading.codex ? T.LABEL.checkingCodex : state.loading.worktrees ? T.LABEL.checkingFolders : ''
  // The brand and the scope are always there. What is left goes to the page names, or on the first screen the theme, and then to the numbers.
  function header(segs, pieces, cols) {
    const x = 2, full = cols - x * 2, at = x + T.APP_NAME.length, found = findings(), keys = count(found, f => f.key === 'secret'), rest = found.length - keys
    const place = clean(scope === 'repo' ? T.SCOPE.here(state.project) : T.SCOPE.mac), placeW = Math.min(sw(place), full - T.APP_NAME.length - 2)
    pieces([{ row: 0, x, t: theme.brand, s: '' }])
    segs.push({ row: 0, x: cols - x - placeW, w: placeW, t: place, s: scope === 'repo' ? BOLD : DIM })
    const wait = themeChanged && stack.length > 1 ? T.THEME.now(themeName) : pending(), sums = [keys && `${CORAL}${T.HEAD.keys(keys)}${NO_INK}`, rest && `${GOLD}${T.HEAD.check(rest)}${NO_INK}`, `${DIM}${T.HEAD.tools(scoped().agents.length)}${PLAIN}`].filter(Boolean).join(`${DIM}${utf8 ? ' · ' : ', '}${PLAIN}`)
    const left = full - T.APP_NAME.length - placeW - 2, names = stack.slice(1).map(f => clean(node(f.id).title)), room = left - (wait ? sw(wait) + 2 : 0)
    let crumbs = names.map(n => ` > ${n}`).join('')
    while (names.length > 1 && sw(crumbs) > room) { names.shift(); crumbs = [ELL, ...names].map(n => ` > ${n}`).join('') } // drop whole steps, never half a word
    if (!names.length) crumbs = '  ' + themeName
    if (room > 0) segs.push({ row: 0, x: at, w: room, t: crumbs, s: names.length ? '' : DIM })
    const info = wait || sums, infoW = sw(info), free = left - Math.min(sw(crumbs), Math.max(0, room))
    if (infoW + 2 <= free) segs.push({ row: 0, x: cols - x - placeW - 3 - infoW, w: infoW, t: info, s: wait ? DIM : '' })
  }
  function buildSegments() { // [{ row, x, w, t, s, bar }]
    const { cols, rows } = size(), wide = cols >= WIDE_MIN_COLS, v = view()
    // Pieces of the theme are printed as they are; everything else is cut or filled to w cells.
    const segs = [], frames = [], pieces = list => { for (const p of list) if (p.row < rows) segs.push({ ...p, exact: true }) }
    const box = (x, w, title, { y = bodyTop - 1, rows: high = h, inner = w - M * 2, ...more } = {}) => { const f = { x, y, w, h: high + 2 }; frames.push(f); pieces(theme.frame({ ...f, title: inFrame(title, inner), ambiguous, ...more })) }
    const put = (r, x, w, l) => {
      if (r < 0 || r >= rows || w <= 0 || !l) return
      if (l.pieces) return pieces(l.pieces.map(p => ({ ...p, row: r, x: x + p.x })))
      if (l.item) {
        const bx = x + 2 + dotW(l.item)
        if (l.sel) pieces([{ row: r, x, t: theme.cursor, s: GREEN + BOLD }])
        if (l.item.dot) pieces([{ row: r, x: x + 2, t: theme.dot(l.item.dot), s: '' }])
        segs.push({ row: r, x: bx, w: w - (bx - x), t: l.sel && !leaf() ? uncolored(l.t) : l.t, s: l.sel && !leaf() ? REV : l.sel ? BOLD : '', bar: l.sel && !leaf() })
      } else if (l.t || l.s) {
        segs.push({ row: r, x: x + (l.indent || 0), w: w - (l.indent || 0), t: l.t, s: l.s })
        const used = sw(l.t) + 1
        if (l.heading && w > used) pieces([theme.rule(r, x + used, w - used - 1, ambiguous)])
      }
    }
    lastSummary = null
    // Rows: header, (line), (search), frame, body, frame, (line), footer. Low terminals do without the lines: there the frame comes right below the header.
    const M = 2, airy = rows >= 30 ? 1 : 0, searching = typing || !!v.fr.filter, bodyTop = 2 + airy + (searching ? 1 : 0), h = Math.max(1, rows - bodyTop - 2 - airy), full = cols - M * 2
    const shownView = v.sel ? activeView() : null, split = !wide && change.phase === 'idle' && !!shownView && shownView !== 'overview'
    let div = null, fits = true, listEnd = bodyTop + h
    const changing = change.phase !== 'idle', changeTitle = change.phase === 'help' ? T.FRAME.keys : change.undo ? T.FRAME.undo : T.FRAME.fix
    const stacked = v.fr.id === 'top' && !v.fr.filter && !leaf() && !changing && h >= 10 && (wide || !explaining || explainLines(v.target, full).length <= h - 5) // without the room everything is one list
    const sweep = v.fr.id === 'top' && !v.fr.filter && findings().length > 0
    const where = !leaf() && v.fr.id !== 'top' && !v.fr.filter && v.items.length > 1 ? T.LABEL.position(v.at + 1, v.items.length) : ''
    const lineNow = () => { const p = preview(top().id); return p.ok && !p.blocked ? T.PREVIEW.position(top().srcLine || 1, p.totalLines) : '' } // once previewLines() has scrolled
    const listBox = [v.fr.id !== 'top' ? node(v.fr.id).title : v.fr.filter ? T.LABEL.search : sweep ? T.FRAME.sweep : T.FRAME.home, { count: where, attention: sweep }]
    const listW = Math.max(52, Math.min(68, Math.floor(cols * 0.4 / 8) * 8 - 4)) // one width per terminal size, never per screen
    let lists = [{ y: bodyTop, h, x: M, w: wide ? listW : full }], pane = null
    if (wide) { div = M + listW + 3; pane = { y: bodyTop, h, x: div + 3, w: cols - div - 3 - M } }
    if (stacked) {
      // The first screen: what is worth a sweep with the bean on top, everything there is below it, and beside that the selected row.
      const bean = beanSays(), isFind = r => r.id?.startsWith('find:'), isCat = r => r.id?.startsWith('cat:'), onCat = isCat({ id: v.sel })
      const beanW = full - bean.width - 1 >= 50 ? bean.width + 1 : 0, spots = v.rows.filter(isFind), all = v.rows.filter(isCat)
      const said = [bean.say, ...v.rows.filter(r => r.note && !r.id && ![T.LABEL.allClear, T.SCOPE.allClear].includes(r.note)).map(r => r.note)] // the bean already says that all is clear
      const spotLines = said.length + spots.length, wantTop = Math.max(beanW ? bean.rows.length : 0, spotLines), room = h - 2
      const drawAll = (y, high, w) => { lists.push({ y, h: high, x: M, w }); listLines(v, w, high, { rows: all }).forEach((l, i) => put(y + i, M, w, l)) }
      const drawSpots = high => {
        const x = M + (high >= bean.rows.length ? beanW : 0), w = full - x + M, y = bodyTop + said.length, left = Math.max(0, high - said.length)
        if (x > M) bean.rows.forEach((t, i) => put(bodyTop + i, M, full, { pieces: [{ x: 0, t, s: '' }] }))
        said.slice(0, high).forEach((t, i) => put(bodyTop + i, x, w, { ...line(t, i ? DIM : BOLD), indent: 2 }))
        lists.unshift({ y, h: left, x, w })
        const shown = left ? listLines(v, w, left, { rows: spots }) : []
        shown.forEach((l, i) => put(y + i, x, w, l))
        box(0, cols, listBox[0], { ...listBox[1], rows: high, count: spots.length > shown.length ? T.FRAME.more(spots.length - shown.length) : '' })
      }
      lists = []
      if (!wide && explaining) { // the list with the selected row stays, the other one makes room for the words
        const words = explainLines(v.target, full), high = Math.max(3, Math.min(onCat ? all.length : wantTop, room - words.length))
        listEnd = bodyTop + high; fits = words.length <= room - high
        pane = { y: listEnd + 2, h: room - high, x: M, w: full }
        if (onCat) { drawAll(bodyTop, high, full); box(0, cols, T.FRAME.overview, { rows: high }) } else drawSpots(high)
        box(0, cols, node(v.target).title, { y: listEnd + 1, rows: pane.h })
        words.slice(0, pane.h).forEach((l, i) => put(pane.y + i, M, full, l))
      } else {
        const right = wide && explaining ? explainPane(v, pane.w) : []
        const wantLow = Math.max(all.length, explaining ? right.length : 0), high = Math.max(Math.min(wantTop, explaining ? 3 : 5), Math.min(wantTop, room - wantLow)), y = bodyTop + high + 2, low = room - high
        fits = !explaining || right.length <= low
        drawSpots(high); drawAll(y, low, wide ? listW : full)
        box(0, wide ? M + listW + 2 : cols, T.FRAME.overview, { y: y - 1, rows: low })
        if (wide) {
          pane = { ...pane, y, h: low }
          right.push(...(explaining ? moreFacts(v, pane.w) : glance(v.sel, pane.w, { h: low })))
          box(div, cols - div, node(v.sel).title, { y: y - 1, rows: low, inner: pane.w })
          right.slice(0, low).forEach((l, i) => put(y + i, pane.x, pane.w, l))
        }
      }
    } else if (wide) {
      const { x: rx, w: rw } = pane
      listLines(v, listW, h).forEach((l, i) => put(bodyTop + i, M, listW, l))
      box(0, M + listW + 2, ...listBox)
      let right = changing ? changeBlock(rw, h) : []
      if (changing) fits = !change.more
      else if (explaining) {
        right = explainPane(v, rw)
        fits = right.length <= h
      }
      const rest = Math.max(0, h - right.length), alone = !changing && !v.sel && node(v.fr.id).kind === 'cap' // nothing to select, so its explanation stands beside it
      if (changing) {}
      else if (alone && !explaining) right = explainPane(v, rw)
      else if (leaf()) right.push(...previewLines(rw, rest))
      else if (shownView) right = viewLines(v, rw, h, { roomy: true })
      else if (v.sel) {
        right.push(...(right.length ? moreFacts(v, rw) : glance(v.sel, rw, { h })))
      }
      box(div, cols - div, changing ? changeTitle : leaf() || explaining || alone ? node(v.target).title : v.sel ? node(v.sel).title : '', { count: leaf() && !changing ? lineNow() : '', inner: rw })
      right.slice(0, h).forEach((l, i) => put(bodyTop + i, rx, rw, l))
    } else if (changing) {
      lists = []
      box(0, cols, changeTitle)
      changeBlock(full, h).forEach((l, i) => put(bodyTop + i, M, full, l))
      fits = !change.more
    } else if (leaf()) {
      const block = explaining ? [...explainLines(v.target, full), line()] : []
      fits = block.length < h
      ;[...block, ...previewLines(full, h - block.length)].slice(0, h).forEach((l, i) => put(bodyTop + i, M, full, l))
      box(0, cols, node(v.target).title, { count: lineNow() })
    } else if (split) {
      const listH = Math.min(5, Math.max(1, h - 4))
      listEnd = bodyTop + listH
      lists[0].h = listH; pane = { y: listEnd + 1, h: h - listH - 1, x: M, w: full }
      box(0, cols, listBox[0], { ...listBox[1], joint: listEnd })
      listLines(v, full, listH).forEach((l, i) => put(bodyTop + i, M, full, l))
      viewLines(v, full, h - listH - 1, { roomy: false }).forEach((l, i) => put(listEnd + 1 + i, M, full, l))
    } else {
      box(0, cols, ...listBox)
      const inline = explaining ? explainLines(v.target, full - 4) : null
      fits = !inline || inline.length + 3 <= h
      const noRows = inline && !v.sel
      const ls = noRows ? [...inline, line(), ...listLines(v, full, h)].slice(0, h) : listLines(v, full, h, { inlineAt: inline })
      ls.forEach((l, i) => put(bodyTop + i, M, full, l))
    }
    header(segs, pieces, cols)
    if (airy) pieces([theme.rule(1, 0, cols, ambiguous), theme.rule(rows - 2, 0, cols, ambiguous)])
    if (searching) {
      const found = v.fr.filter && v.fr.id === 'top' ? T.LABEL.found(v.items.length) : v.fr.filter ? T.LABEL.matches(v.items.length, itemsOf(node(v.fr.id).rows(true)).length) : '', fw = sw(found)
      if (fw) segs.push({ row: 1 + airy, x: cols - M - fw, w: fw, t: found, s: DIM })
      segs.push({ row: 1 + airy, x: M, w: full - (fw ? fw + 2 : 0), t: `${v.fr.id === 'top' ? T.LABEL.searchAll : T.LABEL.search}: ${plain(v.fr.filter)}${typing ? '_' : ''}`, s: GREEN + BOLD })
    }
    segs.push({ row: rows - 1, x: M, w: full, t: footer(v, cols, wide), s: DIM })
    return { segs, info: { theme: themeName, scope, frame: v.fr.id, page: change.phase === 'help' ? 'help' : changing ? 'change:' + change.phase : top().id, sel: v.sel, index: v.at, items: v.items.length, explain: explaining && !changing, fits, typing, filter: v.fr.filter, mode: wide ? 'wide' : 'narrow', cols, rows, div, frames, ambiguous, bodyTop, bodyEnd: bodyTop + h, listEnd, lists, pane, stacked, view: listing() ? chosen || 'overview' : null, split, summary: lastSummary, ready: !Object.values(state.loading).some(Boolean) } }
  }
  function render() {
    const { rows } = size(), { segs, info } = buildSegments()
    let out = '\x1b[?2026h' // synchronized update: one atomic frame
    if (forceClear) { out += '\x1b[2J'; forceClear = false }
    for (let r = 0; r < rows; r++) out += `\x1b[${r + 1};1H\x1b[2K`
    for (const sg of segs) { // every segment is re-anchored, so a width disagreement can never shift its neighbour
      const at = `\x1b[${sg.row + 1};${sg.x + 1}H`
      if (sg.exact) { out += `${at}${sg.s}${sg.t}${RESET}`; continue }
      if (sg.bar) out += `${at}${sg.s}${' '.repeat(sg.w)}` // full-width bar first; text may be narrower than its budget
      out += `${at}${sg.s}${sg.bar ? fit(sg.t, sg.w) : fit(sg.t, sg.w).trimEnd()}\x1b[0m`
    }
    process.stdout.write(out + '\x1b[?2026l')
    change.seen = true
    if (stateFd) try { fs.writeSync(stateFd, JSON.stringify({ f: ++frameNo, ...info }) + '\n') } catch {}
  }

  // ---- input ----
  function move(d) {
    if (leaf()) { top().scroll = Math.max(0, (top().scroll || 0) + d); return }
    const v = view()
    if (v.items.length) v.fr.sel = v.items[Math.max(0, Math.min(v.at + d, v.items.length - 1))].id
  }
  function open() {
    const v = view()
    if (leaf() || !v.sel) return
    const id = (activeView() === 'read' && fileOf(v.sel)) || node(v.sel).go || v.sel
    if (node(id).kind === 'gone') return
    explaining = false
    stack.push({ id, sel: null, filter: '', scroll: null })
  }
  function escape() { // Esc undoes the latest thing: Explain, then the search, then the page
    if (explaining) explaining = false
    else if (!leaf() && top().filter) top().filter = ''
    else if (stack.length > 1) stack.pop()
  }
  // The page stays open in the other scope, and view() keeps the cursor on its item. Lists and tools have a page in both scopes, even an empty one.
  // An item that is neither in the new scope nor linked from the page below it closes, with everything opened from it.
  function switchScope() {
    scope = scope === 'repo' ? 'global' : 'repo'
    const leadsTo = r => /^(find|folder):/.test(r.id) ? node(r.id).go : r.id
    const targets = rows => itemsOf(rows).map(leadsTo), listed = new Set(targets(searchAll('')))
    const gone = stack.findIndex(({ id }, i) => i > 0 && !['cat', 'list', 'agent', 'cap'].includes(node(id).kind) && !listed.has(id) && !targets(node(stack[i - 1].id).rows(true)).includes(id))
    if (gone < 0) return
    stack.length = gone
    typing = explaining = false
  }
  function back() { // Left always leaves the page, as the footer says
    explaining = false
    if (stack.length > 1) stack.pop()
    else top().filter = ''
  }
  function switchTheme() { // only this key ever saves a theme. Where that is not possible, the theme still holds until the end
    wear(nextTheme(themeName))
    saveTheme(themeName)
    themeChanged = true
  }
  let stopLoading = () => {}
  function refresh() {
    if (!state.loading.codex) reload(undefined, { runCodex: true })
  }
  // Read everything again. The cursor goes to `want`, or stays on its row, or moves to the nearest row that is left.
  function reload(want, options) { load(want, options); startLoading(options) }
  const startLoading = ({ runCodex = false } = {}) => { stopLoading = startPhase2(state, render, { runCodex }) }
  function load(want, { runCodex = false } = {}) {
    const { fr, items, at } = view(), ids = items.map(r => r.id)
    stopLoading()
    const old = state
    state = loadPhase1()
    Object.assign(state, { worktrees: old.worktrees, memory: old.memory }) // keep showing what we have until the new answers arrive
    if (!runCodex) state.codexFailed = old.codexFailed
    for (const a of state.apps) if (a.state === 'checking') a.state = old.apps.find(x => x.app === a.app)?.state || a.state
    previews.clear()
    for (const f of stack) f.wrapW = null
    while (stack.length > 1 && (node(top().id).kind === 'gone' || leaf() && !onDisk(node(top().id).file.path))) stack.pop() // its page went away with it
    const left = new Set(itemsOf(rowsOf(fr)).map(r => r.id))
    fr.sel = [want, ...ids.slice(at), ...ids.slice(0, at).reverse()].find(id => left.has(id)) ?? null
  }
  const KEYS = { '[A': 'up', '[B': 'down', '[C': 'right', '[D': 'left', '[5~': 'pageUp', '[6~': 'pageDown' }
  function handleChange(k, nav) { // while the help, a preview or a result is open, no other key does anything
    const c = change, yes = k === '\r' || k === 'y'
    if (nav === 'up' || nav === 'down') c.scroll += nav === 'up' ? -1 : 1
    else if (nav === 'pageUp' || nav === 'pageDown') c.scroll += nav === 'pageUp' ? -page : page
    else if (k === 'q') quit(0)
    else if (k === '\x1b' || k === '\x7f' || nav === 'left' || c.phase === 'result' && k === '\r' || c.phase === 'help' && k === '?') change = { phase: 'idle' }
    else if (c.phase === 'help' && k === 't') switchTheme() // the marks it explains change with the theme
    else if (c.phase === 'preview' && yes && c.seen && confirmable()) c.undo ? applyUndo(c.undo, c.expect) : applyFix()
    else if (c.phase === 'result' && k === 'u' && c.undo && c.seen) startUndo(c.undo, true)
  }
  function handle(k) {
    if (k === '\x03') quit(130)
    const told = /^\x1b\[1;([23])R$/.exec(k)
    if (told) { ambiguous = Number(told[1]) - 1; return }
    themeChanged = false
    const nav = k[0] === '\x1b' ? KEYS[k.slice(1).replace('O', '[')] : null
    if (change.phase !== 'idle') return handleChange(k, nav)
    if (k === '\t') return switchScope()
    if (typing) {
      const fr = top(), before = fr.filter
      if (k === '\r' || nav && nav !== 'left' && nav !== 'right') typing = false
      else if (k === '\x1b') { typing = false; fr.filter = '' }
      else if (k === '\x7f') fr.filter = [...seg.segment(fr.filter)].slice(0, -1).map(x => x.segment).join('')
      else if (!k.startsWith('\x1b') && k >= ' ') fr.filter += k
      if (fr.id === 'top' && fr.filter !== before) fr.sel = null // the best match, not whatever was selected before
      if (!nav) return
    }
    if (nav === 'up') return move(-1)
    if (nav === 'down') return move(1)
    if (nav === 'pageUp') return move(-page)
    if (nav === 'pageDown') return move(page)
    if (nav === 'right' || k === '\r') return open()
    if (nav === 'left') return back()
    if (k === '\x1b' || k === '\x7f') return escape()
    if (k === ' ') { explaining = !explaining; return }
    if (k === '/' && !leaf()) { typing = true; explaining = false; return }
    if (k === 'v' && listing()) { chosen = VIEWS[(VIEWS.indexOf(chosen || 'overview') + 1) % VIEWS.length]; explaining = false; return }
    if (k === '?') { change = { phase: 'help', scroll: 0 }; return }
    if (k === 't') return switchTheme()
    if (k === 'r') return refresh()
    if (k === 'f' && canStart()) { const id = fixTarget(); if (id) previewFix(proposal(id)); return }
    if (k === 'u' && canStart() && undo.length) return startUndo(undo.at(-1))
    if (k === 'q') quit(0)
  }
  function onData(s) {
    while (s.length) {
      let k
      if (s[0] === '\x1b') { const m = /^\x1b(\[[0-9;]*[A-Za-z~]|O[A-Z])/.exec(s); k = m ? m[0] : '\x1b' } else k = String.fromCodePoint(s.codePointAt(0))
      s = s.slice(k.length)
      handle(k)
    }
    render()
  }

  // ---- terminal lifecycle ----
  let restored = true // until the alternate screen is entered
  function cleanup() {
    if (restored) return
    restored = true
    try { process.stdin.setRawMode(false) } catch {}
    try { process.stdout.write('\x1b[?2026l\x1b[0m\x1b[?7h\x1b[?25h\x1b[?1049l') } catch {}
  }
  function quit(code) { cleanup(); process.exit(code) }
  process.on('exit', cleanup)
  for (const [sig, n] of [['SIGINT', 2], ['SIGTERM', 15], ['SIGHUP', 1]]) process.on(sig, () => quit(128 + n))
  const crash = e => { cleanup(); console.error(T.LABEL.crashed, String(e?.stack || e).split('\n').map(redactInline).join('\n')); process.exit(1) }
  process.on('uncaughtException', crash)
  process.on('unhandledRejection', crash)

  restored = false
  process.stdin.setRawMode(true)
  process.stdout.write('\x1b[?1049h\x1b[?25l\x1b[?7l\x1b[2J' + (utf8 ? WIDTH_PROBE : ''))
  process.stdin.setEncoding('utf8') // keeps characters split across reads whole
  process.stdin.on('data', onData)
  process.stdout.on('resize', () => { forceClear = true; render() })
  render() // first interactive frame: file reads only
  stopLoading = startPhase2(state, render)
  if (process.env.MAMEMOP_TUI_SIMULATE_CRASH === '1') setTimeout(() => { throw new Error('simulated crash after first render') }, 60)
}
