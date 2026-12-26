// What each AI tool can be given, where that is kept, and the few settings its page may show.
// File reads only, from the fixed lists below. Of a settings file nothing leaves this module but the values on the allowlist
// (SETTINGS), each checked for its shape, and the names of what is set up. A file that cannot be read cleanly makes no claim:
// its capability is "unsure", never "not set up". All wording lives in tui-copy.mjs.
import fs from 'node:fs'
import path from 'node:path'
import { isBlockedCredentialFile, redactInline } from './redact.mjs'
import { fileReader, jsonReader, parseTomlSections, tomlGet, tomlKeyNames } from './mcp.mjs'
import { claudeConfigDir, codexHome, piAgentDir } from './config-roots.mjs'

const isObject = v => !!v && typeof v === 'object' && !Array.isArray(v)
const globalPath = (home, rel) => {
  if (rel === '.claude' || rel.startsWith('.claude/')) return rel === '.claude' ? claudeConfigDir(home) : path.join(claudeConfigDir(home), rel.slice('.claude/'.length))
  if (rel === '.codex' || rel.startsWith('.codex/')) return rel === '.codex' ? codexHome(home) : path.join(codexHome(home), rel.slice('.codex/'.length))
  if (rel === '.pi/agent' || rel.startsWith('.pi/agent/')) return rel === '.pi/agent' ? piAgentDir(home) : path.join(piAgentDir(home), rel.slice('.pi/agent/'.length))
  return path.join(home, rel)
}
const toolFolderPath = (home, tool, folder) => {
  if (tool === 'claude-code' && folder === '.claude') return claudeConfigDir(home)
  if (tool === 'codex' && folder === '.codex') return codexHome(home)
  if (tool === 'pi' && folder === '.pi') return piAgentDir(home)
  return path.join(home, folder)
}

// ---- the allowlist: every setting that can be shown, and nothing else ----
// words: shown only when it is one of these. flag: true or false. text: a short name, see shortText().
const text = (id, ...at) => ({ id, at, type: 'text' })
const flag = (id, ...at) => ({ id, at, type: 'flag' })
const word = (id, words, ...at) => ({ id, at, type: 'word', words })
const EFFORT = ['none', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']
const freeze = v => { if (v && typeof v === 'object') { Object.values(v).forEach(freeze); Object.freeze(v) } return v }
/** Files are in the order that wins: the first one that has the setting is the one shown. home: under HOME, repo: under the project. */
export const SETTINGS = freeze({
  'claude-code': {
    home: ['.claude/settings.json'], repo: ['.claude/settings.local.json', '.claude/settings.json'],
    rows: [text('model', 'model'), word('mode', ['default', 'manual', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'], 'permissions', 'defaultMode'), flag('sandbox', 'sandbox', 'enabled')],
  },
  codex: {
    home: ['.codex/config.toml'], repo: ['.codex/config.toml'],
    rows: [text('model', 'model'), word('effort', EFFORT, 'model_reasoning_effort'), word('approval', ['untrusted', 'on-failure', 'on-request', 'never'], 'approval_policy'), word('sandbox', ['read-only', 'workspace-write', 'danger-full-access'], 'sandbox_mode')],
  },
  pi: {
    home: ['.pi/agent/settings.json'], repo: ['.pi/settings.json'],
    rows: [text('provider', 'defaultProvider'), text('model', 'defaultModel'), word('thinking', EFFORT, 'defaultThinkingLevel'), text('theme', 'theme')],
  },
  opencode: {
    home: ['.config/opencode/opencode.jsonc', '.config/opencode/opencode.json'], repo: ['.opencode/opencode.jsonc', '.opencode/opencode.json', 'opencode.jsonc', 'opencode.json'],
    rows: [text('model', 'model'), text('agent', 'default_agent'), { ...text('theme', 'theme', 'name'), home: ['.config/opencode/cli.json'], repo: [] }],
  },
  antigravity: {
    home: ['.gemini/antigravity-cli/settings.json'], repo: [],
    rows: [text('model', 'model'), word('mode', ['auto', 'default', 'accept-edits', 'plan'], 'agentMode'), flag('sandbox', 'enableTerminalSandbox'), text('theme', 'colorScheme')],
  },
})

/** A name such as "opus[1m]" or "openai/gpt-5", or null when it could be anything else: an account number, a key, a sentence. */
function shortText(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._\-/:@#[\]() ]{0,63}$/.test(value)) return null
  if (/arn:/i.test(value) || /\d{12}/.test(value) || /[A-Za-z0-9]{24}/.test(value) || redactInline(value) !== value) return null
  return value
}
/** One setting as { id, state, value? }. state: value, absent, env (taken from the environment), custom (set, but not shown), unchecked. */
function settingOf({ id, at, type, words }, doc) {
  let value = doc
  for (const [i, key] of at.entries()) {
    if (value === undefined || value === null) break
    if (!isObject(value)) return i ? { id, state: 'custom' } : { id, state: 'absent' }
    value = Object.hasOwn(value, key) ? value[key] : undefined
  }
  if (value === undefined || value === null || value === '') return { id, state: 'absent' }
  if (type === 'flag') return typeof value === 'boolean' ? { id, state: 'value', value: String(value) } : { id, state: 'custom' }
  if (type === 'word') return words.includes(value) ? { id, state: 'value', value } : { id, state: 'custom' }
  if (typeof value === 'string' && /^\{env:\w+\}$/.test(value)) return { id, state: 'env' }
  const shown = shortText(value)
  return shown === null ? { id, state: 'custom' } : { id, state: 'value', value: shown }
}

// ---- where each capability is kept ----
// A place is a file that counts when it is there, a folder of files, or part of a settings file.
//   file(rel):              an instruction file
//   dir(rel, match, more):  files that match; folder: a subfolder counts when it holds one of these; deep: look in subfolders too
//   part(rel, names):       names(doc) gives what is set up in it.
//   listed(rel, ...keys):   the loader lists what these parts of the file hold. When it found nothing and they are not empty, that is no claim either.
// listed on a folder: the same.
const file = (at, more) => ({ kind: 'file', at, ...more })
const dir = (at, match, more) => ({ kind: 'dir', at, match, ...more })
const part = (at, names, more) => ({ kind: 'part', at, names, ...more })
const listed = (at, ...keys) => ({ kind: 'part', at, holds: keys })
const MD = /\.md$/i, JSON_FILE = /\.jsonc?$/i, CODE = /\.[cm]?[jt]s$/i, NOTHING = /^$/
const keysOf = v => v == null ? [] : isObject(v) ? Object.keys(v) : null // null: not the shape this knows, so no claim
const keysIn = (...keys) => doc => { const all = keys.map(k => keysOf(doc[k])); return all.includes(null) ? null : all.flat() }
const sourcesIn = (...keys) => doc => {
  const all = keys.flatMap(k => doc[k] ?? []), names = all.map(x => typeof x === 'string' ? x : [x?.source, x?.package].find(v => typeof v === 'string'))
  return keys.some(k => doc[k] != null && !Array.isArray(doc[k])) || names.includes(undefined) ? null : names.filter(n => !/^[-!*]/.test(n)) // "-name" and "*" only choose among others
}
class Toml { constructor(top, sections) { Object.assign(this, { top, sections }) } } // top: the lines above the first table
// Tables of a TOML file directly below `name`: [name.x], [[name.x]] and [name.x.y] are all "x". keys: what [name] itself lists counts too.
const tablesIn = (name, { skip = [], keys = false } = {}) => doc => {
  const below = doc.sections.filter(s => s.name.startsWith(name + '.')).map(s => /^(?:"([^"]*)"|'([^']*)'|([^.]+))/.exec(s.name.slice(name.length + 1)))
  if (below.includes(null) || tomlKeyNames(doc.top).some(k => k === name || k.startsWith(name + '.'))) return null
  const inside = keys ? doc.sections.filter(s => s.name === name).flatMap(s => tomlKeyNames(s.lines)) : []
  return [...new Set([...below.map(m => m[1] ?? m[2] ?? m[3]), ...inside])].filter(n => !skip.includes(n))
}
const CODEX_HOOKS = tablesIn('hooks', { skip: ['state'], keys: true })
const filled = (v, depth = 0) => v !== null && typeof v === 'object' ? depth > 50 || Object.values(v).some(x => filled(x, depth + 1)) : v != null
/** Does a file hold anything under one of these keys? Without keys: anything at all. */
const holdsAny = (doc, keys) => doc instanceof Toml ? keys.some(k => [...doc.sections.map(s => s.name), ...tomlKeyNames(doc.top)].some(n => n === k || n.startsWith(k + '.')))
  : keys.length ? keys.some(k => filled(doc[k])) : filled(doc)
const styleIn = ({ outputStyle: style }) => { if (style == null || style === '' || style === 'default') return []; const name = shortText(style); return name === null ? null : [name] }
const skills = at => dir(at, NOTHING, { folder: ['SKILL.md'], listed: true })
const newSkills = at => dir(at, NOTHING, { folder: ['SKILL.md'] }) // the loader does not read these
const each = (files, names) => files.map(f => part(f, names)), listedIn = (files, ...keys) => files.map(f => listed(f, ...keys))
const OPENCODE_HOME = ['.config/opencode/opencode.json', '.config/opencode/opencode.jsonc'], OPENCODE_REPO = ['opencode.json', 'opencode.jsonc', '.opencode/opencode.json', '.opencode/opencode.jsonc']
const CLAUDE_REPO = ['.claude/settings.json', '.claude/settings.local.json']
const HOOK_EVENTS = doc => keysOf(Object.hasOwn(doc, 'hooks') ? doc.hooks : doc)

export const ORDER = Object.freeze(['instructions', 'rules', 'skills', 'agents', 'hooks', 'mcp', 'plugins', 'prompts', 'styles', 'themes', 'memory', 'files'])
/**
 * tool -> { folders: one of these means the tool is here, caps: { capability: { home, repo: places, main: [home, repo] the place to name,
 * example: a file name to start with, old: the tool now points elsewhere, so it is never suggested } } }. No entry: the tool has no such thing.
 */
export const TOOLS = freeze({
  'claude-code': { folders: ['.claude'], caps: {
    instructions: { main: ['.claude/CLAUDE.md', 'CLAUDE.md'], home: [file('.claude/CLAUDE.md')], repo: [file('CLAUDE.md'), file('.claude/CLAUDE.md'), file('CLAUDE.local.md')] },
    rules: { main: ['.claude/rules/', '.claude/rules/'], example: 'style.md', home: [dir('.claude/rules', MD, { deep: true })], repo: [dir('.claude/rules', MD, { deep: true })] },
    skills: { main: ['.claude/skills/', '.claude/skills/'], example: 'review/SKILL.md', home: [skills('.claude/skills')], repo: [skills('.claude/skills')] },
    agents: { main: ['.claude/agents/', '.claude/agents/'], example: 'reviewer.md', home: [dir('.claude/agents', MD, { deep: true })], repo: [dir('.claude/agents', MD, { deep: true })] },
    hooks: { main: ['.claude/settings.json', '.claude/settings.json'], home: listedIn(['.claude/settings.json', '.claude/settings.local.json'], 'hooks'), repo: listedIn(CLAUDE_REPO, 'hooks') },
    mcp: { main: ['.claude.json', '.mcp.json'], home: listedIn(['.claude.json', '.claude/settings.json'], 'mcpServers'), repo: [part('.claude.json', () => [], { home: true }), listed('.mcp.json'), ...listedIn(CLAUDE_REPO, 'mcpServers')] },
    plugins: { main: ['.claude/settings.json', '.claude/settings.json'], home: [listed('.claude/settings.json', 'enabledPlugins'), listed('.claude/plugins/installed_plugins.json', 'plugins')], repo: listedIn(CLAUDE_REPO, 'enabledPlugins') },
    prompts: { main: ['.claude/commands/', '.claude/commands/'], old: true, home: [dir('.claude/commands', MD, { deep: true })], repo: [dir('.claude/commands', MD, { deep: true })] },
    styles: { main: ['.claude/output-styles/', '.claude/output-styles/'], example: 'short.md', home: [dir('.claude/output-styles', MD), part('.claude/settings.json', styleIn)], repo: [dir('.claude/output-styles', MD), ...each(CLAUDE_REPO, styleIn)] },
    themes: { main: ['.claude/themes/', null], example: 'mine.json', home: [dir('.claude/themes', JSON_FILE)], repo: [] },
  } },
  codex: { folders: ['.codex'], caps: {
    instructions: { main: ['.codex/AGENTS.md', 'AGENTS.md'], home: [file('.codex/AGENTS.md'), file('.codex/AGENTS.override.md')], repo: [file('AGENTS.md'), file('AGENTS.override.md'), file('.codex/AGENTS.md')] },
    skills: { main: ['.agents/skills/', '.agents/skills/'], example: 'review/SKILL.md', home: [skills('.agents/skills'), skills('.codex/skills')], repo: [skills('.agents/skills'), skills('.codex/skills')] },
    agents: { main: ['.codex/agents/', '.codex/agents/'], example: 'reviewer.toml', home: [dir('.codex/agents', /\.toml$/i), part('.codex/config.toml', tablesIn('agents'))], repo: [dir('.codex/agents', /\.toml$/i), part('.codex/config.toml', tablesIn('agents'))] },
    hooks: { main: ['.codex/hooks.json', '.codex/hooks.json'], home: [listed('.codex/hooks.json'), part('.codex/config.toml', CODEX_HOOKS)], repo: [part('.codex/hooks.json', HOOK_EVENTS), part('.codex/config.toml', CODEX_HOOKS)] },
    mcp: { main: ['.codex/config.toml', '.codex/config.toml'], home: [listed('.codex/config.toml', 'mcp_servers')], repo: [listed('.codex/config.toml', 'mcp_servers')] },
    plugins: { main: ['.codex/config.toml', '.codex/config.toml'], home: [listed('.codex/config.toml', 'plugins')], repo: [part('.codex/config.toml', tablesIn('plugins'))] },
    prompts: { main: ['.codex/prompts/', null], old: true, home: [dir('.codex/prompts', MD)], repo: [] },
  } },
  antigravity: { folders: ['.gemini'], caps: {
    instructions: { main: ['.gemini/GEMINI.md', 'GEMINI.md'], home: ['.gemini/GEMINI.md', '.gemini/AGENTS.md', '.gemini/config/GEMINI.md', '.gemini/config/AGENTS.md'].map(f => file(f)), repo: ['GEMINI.md', 'AGENTS.md', '.agents/GEMINI.md', '.agents/AGENTS.md'].map(f => file(f)) },
    rules: { main: ['.gemini/config/rules/', '.agents/rules/'], example: 'style.md', home: [dir('.gemini/config/rules', MD)], repo: [dir('.agents/rules', MD)] },
    skills: { main: ['.gemini/config/skills/', '.agents/skills/'], example: 'review/SKILL.md', home: [...['.gemini/config/skills', '.agents/skills', '.gemini/skills'].map(skills), newSkills('.gemini/antigravity-cli/skills')], repo: [skills('.agents/skills')] },
    agents: { main: ['.gemini/config/agents/', '.agents/agents/'], example: 'reviewer.md', home: [dir('.gemini/config/agents', MD, { folder: ['agent.md'] })], repo: [dir('.agents/agents', MD, { folder: ['agent.md'] })] },
    hooks: { main: ['.gemini/config/hooks.json', '.agents/hooks.json'], home: [part('.gemini/config/hooks.json', keysOf)], repo: [part('.agents/hooks.json', keysOf)] },
    mcp: { main: ['.gemini/config/mcp_config.json', '.agents/mcp_config.json'], home: [{ ...listed('.gemini/config/mcp_config.json', 'mcpServers'), blank: true }, { ...listed('.gemini/antigravity/mcp_config.json', 'mcpServers'), blank: true }, listed('.gemini/settings.json', 'mcpServers')], repo: [{ ...listed('.agents/mcp_config.json', 'mcpServers'), blank: true }] },
    plugins: { main: ['.gemini/config/plugins/', '.agents/plugins/'], home: [dir('.gemini/config/plugins', NOTHING, { folder: ['plugin.json', '.antigravity-plugin/plugin.json', '.gemini-plugin/plugin.json'] })], repo: [dir('.agents/plugins', NOTHING, { folder: ['plugin.json', '.antigravity-plugin/plugin.json', '.gemini-plugin/plugin.json'] })] },
    prompts: { main: ['.gemini/config/global_workflows/', '.agents/workflows/'], old: true, home: [dir('.gemini/config/global_workflows', MD)], repo: [dir('.agents/workflows', MD)] },
    themes: { main: ['.gemini/antigravity-cli/themes/', null], example: 'mine.json', home: [dir('.gemini/antigravity-cli/themes', JSON_FILE)], repo: [] },
  } },
  pi: { folders: ['.pi'], caps: {
    instructions: { main: ['.pi/agent/AGENTS.md', 'AGENTS.md'], home: ['AGENTS.md', 'AGENTS.override.md', 'CLAUDE.md', 'SYSTEM.md', 'APPEND_SYSTEM.md'].map(f => file('.pi/agent/' + f)), repo: ['AGENTS.md', 'AGENTS.override.md', 'CLAUDE.md', '.pi/SYSTEM.md', '.pi/APPEND_SYSTEM.md'].map(f => file(f)) },
    skills: { main: ['.pi/agent/skills/', '.pi/skills/'], example: 'review/SKILL.md', home: [skills('.pi/agent/skills'), skills('.agents/skills'), part('.pi/agent/settings.json', sourcesIn('skills'))], repo: [newSkills('.pi/skills'), skills('.agents/skills'), part('.pi/settings.json', sourcesIn('skills'))] },
    mcp: { main: ['.pi/agent/mcp.json', '.pi/mcp.json'], home: [listed('.pi/agent/mcp.json', 'mcpServers')], repo: [listed('.pi/mcp.json', 'mcpServers')] },
    plugins: { main: ['.pi/agent/extensions/', '.pi/extensions/'], example: 'hello.ts', home: [dir('.pi/agent/extensions', CODE, { folder: ['index.ts', 'index.js', 'package.json'], listed: true }), part('.pi/agent/settings.json', sourcesIn('extensions')), part('.pi/agent/settings.json', sourcesIn('packages'), { pack: true })], repo: [dir('.pi/extensions', CODE, { folder: ['index.ts', 'index.js', 'package.json'] }), part('.pi/settings.json', sourcesIn('extensions')), part('.pi/settings.json', sourcesIn('packages'), { pack: true })] },
    prompts: { main: ['.pi/agent/prompts/', '.pi/prompts/'], example: 'review.md', home: [dir('.pi/agent/prompts', MD), part('.pi/agent/settings.json', sourcesIn('prompts'))], repo: [dir('.pi/prompts', MD), part('.pi/settings.json', sourcesIn('prompts'))] },
    themes: { main: ['.pi/agent/themes/', '.pi/themes/'], example: 'mine.json', home: [dir('.pi/agent/themes', JSON_FILE), part('.pi/agent/settings.json', sourcesIn('themes'))], repo: [dir('.pi/themes', JSON_FILE), part('.pi/settings.json', sourcesIn('themes'))] },
  } },
  opencode: { folders: ['.config/opencode'], caps: {
    instructions: { main: ['.config/opencode/AGENTS.md', 'AGENTS.md'], home: [file('.config/opencode/AGENTS.md'), file('.claude/CLAUDE.md', { shared: true })], repo: [file('AGENTS.md'), file('CLAUDE.md', { shared: true })] },
    skills: { main: ['.config/opencode/skills/', '.opencode/skills/'], example: 'review/SKILL.md', home: ['.config/opencode/skills', '.claude/skills', '.agents/skills'].map(skills), repo: [newSkills('.opencode/skills'), skills('.claude/skills'), skills('.agents/skills')] },
    agents: { main: ['.config/opencode/agents/', '.opencode/agents/'], example: 'reviewer.md', home: [...['agents', 'agent'].map(d => dir('.config/opencode/' + d, MD, { deep: true })), ...each(OPENCODE_HOME, keysIn('agents', 'agent'))], repo: [...['agents', 'agent'].map(d => dir('.opencode/' + d, MD, { deep: true })), ...each(OPENCODE_REPO, keysIn('agents', 'agent'))] },
    mcp: { main: ['.config/opencode/opencode.json', 'opencode.json'], home: listedIn([...OPENCODE_HOME, '.config/opencode/cli.json'], 'mcp', 'mcpServers'), repo: listedIn(OPENCODE_REPO, 'mcp', 'mcpServers') },
    plugins: { main: ['.config/opencode/plugins/', '.opencode/plugins/'], example: 'hello.ts', home: [dir('.config/opencode/plugins', CODE, { folder: ['index.ts', 'index.js', 'package.json'], listed: true }), dir('.config/opencode/plugin', CODE), ...each(OPENCODE_HOME, sourcesIn('plugins', 'plugin'))], repo: [...['plugins', 'plugin'].map(d => dir('.opencode/' + d, CODE, { folder: ['index.ts', 'index.js', 'package.json'] })), ...each(OPENCODE_REPO, sourcesIn('plugins', 'plugin'))] },
    prompts: { main: ['.config/opencode/commands/', '.opencode/commands/'], example: 'review.md', home: [...['commands', 'command'].map(d => dir('.config/opencode/' + d, MD, { deep: true })), ...each(OPENCODE_HOME, keysIn('commands', 'command'))], repo: [...['commands', 'command'].map(d => dir('.opencode/' + d, MD, { deep: true })), ...each(OPENCODE_REPO, keysIn('commands', 'command'))] },
    themes: { main: ['.config/opencode/themes/', '.opencode/themes/'], example: 'mine.json', home: [dir('.config/opencode/themes', JSON_FILE)], repo: [dir('.opencode/themes', JSON_FILE)] },
  } },
})
// Settings files beside the ones the loader already lists for a tool.
const MORE_FILES = freeze({
  pi: { home: ['.pi/agent/settings.json', '.pi/agent/mcp.json'], repo: ['.pi/settings.json', '.pi/mcp.json'] },
  opencode: { home: [...OPENCODE_HOME, '.config/opencode/cli.json'], repo: OPENCODE_REPO },
  antigravity: { home: ['.gemini/antigravity-cli/settings.json', '.gemini/settings.json', '.gemini/config/mcp_config.json', '.gemini/config/hooks.json'], repo: ['.agents/mcp_config.json', '.agents/hooks.json'] },
  codex: { home: [], repo: ['.codex/hooks.json'] },
})

// ---- reading, where "not there" and "could not tell" are never the same answer ----
const missing = e => e?.code === 'ENOENT'
const isMissing = at => { try { fs.lstatSync(at); return false } catch (e) { return missing(e) } }
/** Is all of a TOML file well formed, as far as its lines go? The readers in mcp.mjs skip what they do not understand, and that must not read as "not set". */
export function tomlIsWhole(source) {
  let bare = '', at = 0
  const token = /#[^\n]*|"""(?:[^"\\]|\\[\s\S]|"(?!""))*"{3,5}|'''[\s\S]*?'{3,5}|"(?!"")(?:[^"\\\n]|\\.)*"|'(?!'')[^'\n]*'|[^#"']+/y
  while (at < source.length) {
    token.lastIndex = at
    const found = token.exec(source)?.[0]
    if (!found) return false // a quote that never closes
    bare += found[0] === '#' ? '' : /^["']/.test(found) ? '""' : found
    at += found.length
  }
  let depth = 0
  const lines = bare.replace(/[[\]{}\n]/g, c => { if (c === '\n') return depth > 0 ? ' ' : c; depth += c === '[' || c === '{' ? 1 : -1; return c }).split('\n')
  const name = '(?:""|[\\w-]+)', names = `\\s*${name}(?:\\s*\\.\\s*${name})*\\s*`
  const line = new RegExp(`^\\s*(?:|\\[${names}\\]|\\[\\[${names}\\]\\]|${names}=\\s*(?:""|\\[.*\\]|\\{.*\\}|[\\w+-][\\w+.:-]*(?: [\\d:.+Z-]+)?))\\s*$`)
  return depth === 0 && lines.every(l => line.test(l.replace(/\r$/, '')))
}

/** Does this place lead, through links, to a file that is never opened? Judged from the folder it was asked for too: links can hide that one. */
const isPrivate = at => { try { const real = fs.realpathSync(at); return [at, real, path.join(path.dirname(at), path.basename(real))].some(isBlockedCredentialFile) } catch { return false } }
const COMMENTS = /\/opencode\.jsonc?$|\/opencode\/cli\.json$|\/\.gemini\/(?:antigravity-cli\/)?settings\.json$/ // as the tool itself reads them, and as mcp.mjs does
/** One settings file: { state: 'absent' | 'ok' | 'broken', doc }. A TOML doc is a Toml, so that no key of a JSON file can pass for one. */
function openSettings(at, { blank = false } = {}, { read, json }) {
  const toml = at.endsWith('.toml'), found = isPrivate(at) ? null : toml ? read(at) : json(at, { comments: COMMENTS.test(at) })
  if (!found) return { state: isMissing(at) ? 'absent' : 'broken' }
  if (!toml) return isObject(found.doc) ? { state: 'ok', doc: found.doc } : { state: blank && !found.text.trim() ? 'absent' : 'broken' }
  if (!tomlIsWhole(found.text)) return { state: 'broken' }
  const [top, ...sections] = parseTomlSections('[top]\n' + found.text.replace(/^(\s*)(["'])([\w-]+)\2(\s*=)/gm, '$1$3$4'))
  return { state: 'ok', doc: new Toml(top.lines, sections) }
}
const valuesOf = (doc, at) => doc instanceof Toml ? { [at[0]]: tomlGet(doc.top, at[0]) ?? undefined } : doc

const MOST = 500, DEEPEST = 3
/** Files of one folder: { items: [{ label, path }], unsure }. unsure: something is there that this cannot name, or the folder cannot be read. */
function listFolder({ at, match, folder = null, deep = false }, fullAt) {
  const out = { items: [], unsure: false }
  const visit = (dir, prefix, depth) => {
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch (e) { if (depth || !missing(e)) out.unsure = true; return }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.name.startsWith('.')) continue
      if (out.items.length >= MOST) { out.unsure = true; return }
      const label = prefix ? `${prefix}/${e.name}` : e.name, full = path.join(dir, e.name)
      let st = e
      if (e.isSymbolicLink()) try { st = fs.statSync(full) } catch { out.unsure = true; continue }
      if (st.isFile()) { if (match.test(e.name)) out.items.push({ label, path: full }) } else if (st.isDirectory()) {
        const inside = folder?.find(f => { try { return fs.statSync(path.join(full, f)).isFile() } catch { return false } })
        if (inside) out.items.push({ label, path: path.join(full, inside) })
        else if (deep && !e.isSymbolicLink() && depth < DEEPEST) visit(full, label, depth + 1)
        else out.unsure = true
      }
    }
  }
  visit(fullAt, '', 0)
  return out
}

/**
 * tool id -> { found, settings: { global, repo }, files, caps }, or for a capability a tool does not have, no entry.
 *   settings: null, or { rows: [{ id, state, value? }], files: [{ path, state }] }: the files the shown values are written in
 *   caps[id]: { items: [{ id, scope, label, path, entry, pack, shared }], unsure: { global, repo }: [{ path, broken }], main: { global, repo }, example, old }
 * Labels and paths are redacted. `tilde` shortens a path under HOME.
 */
export function readOverview({ home, root, tilde, read = fileReader(), json = jsonReader(read) }) {
  const io = { read, json }, real = p => { try { return fs.realpathSync(p) } catch { return p } }
  const show = p => redactInline(tilde(p))
  const exists = p => { try { return fs.statSync(p).isFile() && !isPrivate(p) } catch { return false } }
  const homeReal = real(home), sameHome = real(root) === homeReal

  function settings(tool, scope) {
    const spec = SETTINGS[tool], side = scope === 'global' ? 'home' : 'repo'
    if (scope === 'repo' && sameHome) return null // the same files are global then
    const resolve = rel => scope === 'global' ? globalPath(home, rel) : path.join(root, rel)
    const rows = [], used = new Map(), known = new Map()
    for (const row of spec.rows) {
      const files = row[side] || spec[side]
      if (!files.length) continue
      let best = { id: row.id, state: 'absent' }
      for (const rel of files) {
        const at = resolve(rel), opened = openSettings(at, {}, io)
        known.set(rel, opened.state)
        if (opened.state === 'absent') continue
        if (opened.state === 'broken') { best = { id: row.id, state: 'unchecked' }; used.set(rel, 'broken'); break }
        const got = settingOf(row, valuesOf(opened.doc, row.at))
        if (got.state !== 'absent') { best = got; used.set(rel, 'ok'); break }
      }
      rows.push(best)
    }
    if (!rows.length) return null
    // No value anywhere: name the files that were read, or else the one that would hold them.
    if (!used.size) for (const [rel, state] of known) if (state === 'ok') used.set(rel, 'ok')
    if (!used.size) used.set(spec[side].at(-1), 'absent')
    return { rows, files: [...used].map(([rel, state]) => ({ path: show(resolve(rel)), state })) }
  }

  function capability(tool, cap, spec) {
    const items = [], unsure = { global: [], repo: [] }, seen = new Set()
    for (const scope of ['global', 'repo']) for (const place of spec[scope === 'global' ? 'home' : 'repo']) {
      const global = scope === 'global' || place.home
      const at = global ? globalPath(home, place.at) : path.join(root, place.at)
      if (scope === 'global') seen.add(real(at))
      else if (!place.home && (sameHome || seen.has(real(at)))) continue // a project file can be a global one
      const doubt = (where, broken = true) => unsure[scope].push({ path: show(where), broken })
      const add = (label, file, more = {}) => items.push({ scope, label: redactInline(label).slice(0, 80), path: show(file), entry: false, pack: false, shared: false, ...more })
      if (place.kind === 'file') {
        if (exists(at)) { if (!place.shared || !items.some(i => i.scope === scope)) add(path.basename(at), at, { shared: !!place.shared }) } else if (!isMissing(at)) doubt(at)
      } else if (place.kind === 'dir') {
        const found = listFolder(place, at)
        if (!place.listed) for (const i of found.items) add(i.label, i.path)
        if (found.unsure) unsure[scope].push({ path: show(at) + '/', broken: false })
      } else {
        const { state, doc } = openSettings(at, place, io), names = state !== 'ok' ? [] : place.names ? place.names(doc) : holdsAny(doc, place.holds) ? null : []
        if (state === 'broken' || names === null) doubt(at, state === 'broken')
        else for (const name of names) if (name) add(String(name), at, { entry: true, pack: !!place.pack })
      }
    }
    // An entry of a settings file has no file of its own. Its id is built from the redacted name, like everything a screen could show.
    const taken = new Map()
    for (const i of items) {
      const id = i.entry ? `entry:${tool}/${cap}/${i.scope}/${i.label}` : `file:${i.path}`, n = (taken.get(id) || 0) + 1
      taken.set(id, n); i.id = n > 1 ? `${id}#${n}` : id
    }
    const globalMain = spec.main[0] && (spec.main[0].endsWith('/') ? spec.main[0].slice(0, -1) : spec.main[0])
    const main = { global: globalMain && show(globalPath(home, globalMain)) + (spec.main[0].endsWith('/') ? '/' : ''), repo: spec.main[1] }
    return { items, unsure, main, example: spec.example || null, old: !!spec.old }
  }

  return Object.fromEntries(Object.entries(TOOLS).map(([tool, { folders, caps }]) => {
    const more = MORE_FILES[tool] || { home: [], repo: [] }
    return [tool, {
      found: folders.some(f => { try { return fs.statSync(toolFolderPath(home, tool, f)).isDirectory() } catch { return false } }),
      settings: { global: settings(tool, 'global'), repo: settings(tool, 'repo') },
      files: [
        ...more.home.map(f => ({ at: globalPath(home, f), scope: 'global' })),
        ...(sameHome ? [] : more.repo.map(f => ({ at: path.join(root, f), scope: 'repo' }))),
      ].filter(({ at }) => exists(at)).map(({ at, scope }) => ({ path: show(at), scope })),
      caps: Object.fromEntries(Object.entries(caps).map(([id, spec]) => [id, capability(tool, id, spec)])),
    }]
  }))
}
