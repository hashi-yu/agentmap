// What the page of a tool may say: only settings on the allowlist, and "not set up" only when every place was read. Run: npm test
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ORDER, SETTINGS, TOOLS, readOverview, tomlIsWhole } from '../src/capabilities.mjs'
import { CAPABILITY, SETTING, explain } from '../src/tui-copy.mjs'

const IDS = ['claude-code', 'codex', 'antigravity', 'pi', 'opencode']
const CONFIG_ENV = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'PI_CODING_AGENT_DIR']
// Files are { 'path under HOME': text or value }; the project is ~/app unless `root` says otherwise.
function setUp(t, files = {}, root = 'app', env = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mamemop-capabilities-')))
  const saved = Object.fromEntries(CONFIG_ENV.map(k => [k, process.env[k]]))
  for (const k of CONFIG_ENV) delete process.env[k]
  for (const [k, v] of Object.entries(env)) process.env[k] = v
  t.after(() => {
    for (const k of CONFIG_ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] }
    fs.rmSync(home, { recursive: true, force: true })
  })
  fs.mkdirSync(path.join(home, 'app'))
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(home, rel)), { recursive: true })
    fs.writeFileSync(path.join(home, rel), typeof body === 'string' ? body : JSON.stringify(body))
  }
  return { home, read: () => readOverview({ home, root: path.join(home, root), tilde: p => p.replace(home, '~') }) }
}
const values = (tool, scope = 'global') => Object.fromEntries(tool.settings[scope].rows.map(r => [r.id, r.value ?? r.state]))
const labels = (tool, cap) => tool.caps[cap].items.map(i => i.label)
/** Capabilities that nothing was found of and every place was read for: what may be called "not set up". */
const free = tool => ORDER.filter(cap => tool.caps[cap] && !tool.caps[cap].items.length && !tool.caps[cap].unsure.global.length && !tool.caps[cap].unsure.repo.length)
let n = 0
const SECRETS = []
const secret = () => { const s = `Zq${String(n++).padStart(3, '0')}hiddenVALUE${'x7Kp'.repeat(4)}`; SECRETS.push(s); return s }
const assertClean = value => { const all = JSON.stringify(value); for (const s of SECRETS) for (let i = 0; i + 8 <= s.length; i++) if (!/^(?:x7Kp|7Kpx|Kpx7|px7K)+$/.test(s.slice(i, i + 8))) assert.ok(!all.includes(s.slice(i, i + 8)), `leaked ${s.slice(i, i + 8)}`) }

test('all 5 tools show the settings on their list, as the files have them', t => {
  const o = setUp(t, {
    '.claude/settings.json': { model: 'opus[1m]', permissions: { defaultMode: 'acceptEdits' }, sandbox: { enabled: true } },
    '.codex/config.toml': 'model = "gpt-6" # mine\n"model_reasoning_effort" = \'high\'\napproval_policy = "on-request"\nsandbox_mode = "workspace-write"\n[profiles.x]\nmodel = "other"\n',
    '.gemini/antigravity-cli/settings.json': '{ // a note\n "model": "Gemini Pro (High)", "agentMode": "plan", "enableTerminalSandbox": false, "colorScheme": "tokyo night", }',
    '.pi/agent/settings.json': { defaultProvider: 'example', defaultModel: 'example/large', defaultThinkingLevel: 'xhigh', theme: 'dark' },
    '.config/opencode/opencode.jsonc': '{ "model": "openai/gpt-6", /* x */ "default_agent": "build" }',
    '.config/opencode/cli.json': { theme: { name: 'ocean', mode: 'dark' } },
  }).read()
  assert.deepEqual(Object.keys(o).sort(), [...IDS].sort())
  assert.deepEqual(values(o['claude-code']), { model: 'opus[1m]', mode: 'acceptEdits', sandbox: 'true' })
  assert.deepEqual(values(o.codex), { model: 'gpt-6', effort: 'high', approval: 'on-request', sandbox: 'workspace-write' })
  assert.deepEqual(values(o.antigravity), { model: 'Gemini Pro (High)', mode: 'plan', sandbox: 'false', theme: 'tokyo night' })
  assert.deepEqual(values(o.pi), { provider: 'example', model: 'example/large', thinking: 'xhigh', theme: 'dark' })
  assert.deepEqual(values(o.opencode), { model: 'openai/gpt-6', agent: 'build', theme: 'ocean' })
  assert.deepEqual(o.opencode.settings.global.files.map(f => f.path), ['~/.config/opencode/opencode.jsonc', '~/.config/opencode/cli.json'])
  for (const id of IDS) assert.ok(o[id].found && SETTINGS[id].rows.length >= 2 && SETTINGS[id].rows.length <= 4)
})

test('the allowlist cannot be changed while the app runs, and every row has a name', () => {
  assert.throws(() => { SETTINGS.pi.rows.push({}) }, TypeError)
  assert.throws(() => { SETTINGS['claude-code'].rows[0].at[0] = 'env' }, TypeError)
  assert.throws(() => { TOOLS.pi.caps.themes.home = [] }, TypeError)
  for (const { rows } of Object.values(SETTINGS)) for (const r of rows) assert.ok(SETTING.name[r.id])
})

test('0 characters of a secret come out, whatever key it is under and whatever shape an allowed key has', t => {
  const s = secret
  const { read } = setUp(t, {
    '.claude/settings.json': { model: { name: s() }, permissions: { defaultMode: s(), allow: [s()] }, sandbox: { enabled: s(), [`x`]: s() }, outputStyle: `${s()} ${s()}`, env: { A: s() }, apiKeyHelper: s(), httpProxy: s(), sandboxProxy: s(), statusLine: { command: s() }, unknown: s(), hooks: { Stop: [{ hooks: [{ command: s() }] }] }, mcpServers: { a: { env: { B: s() } } } },
    '.claude.json': { primaryApiKey: s(), mcpServers: { a: { command: s() } }, projects: { x: { history: [s()] } } },
    '.codex/config.toml': `model = "${s()}"\nmodel_reasoning_effort = "${s()}"\napproval_policy = { granular = "${s()}" }\nsandbox_mode = ["${s()}"]\nnotify = "${s()}"\n[model_providers.own]\nkey = "${s()}"\n[mcp_servers.a.env]\nA = "${s()}"\n[agents.helper]\ndescription = "${s()}"\n`,
    '.gemini/antigravity-cli/settings.json': { model: s(), agentMode: s(), enableTerminalSandbox: s(), colorScheme: `arn:aws:x:123456789012:${s()}`, trustedWorkspaces: [s()], gcp: { project: s() } },
    '.gemini/config/hooks.json': { 'my-hook': { Stop: [{ command: s() }] } },
    '.pi/agent/settings.json': { defaultProvider: `https://me:${s()}@x.example`, defaultModel: `sk-ant-${s()}`, defaultThinkingLevel: [s()], theme: 'two\nlines ' + s(), shellCommandPrefix: s(), npmCommand: [s()], httpProxy: s(), packages: [`git:https://me:${s()}@example.com/pack`, { source: 'npm:web', token: s() }] },
    '.pi/agent/auth.json': { a: s() }, '.pi/agent/models.json': { a: s() }, '.pi/agent/mcp-auth.json': { a: s() },
    '.config/opencode/opencode.json': { model: s(), default_agent: { x: s() }, provider: { own: { options: { apiKey: s() } } }, agents: { writer: { system: s() } }, plugins: [{ package: './local', options: { key: s() } }] },
    '.config/opencode/cli.json': { theme: { name: s() }, other: s() },
    'app/.claude/settings.local.json': { model: s(), env: { A: s() } },
  })
  const o = read()
  assertClean(o)
  assert.deepEqual(values(o['claude-code']), { model: 'custom', mode: 'custom', sandbox: 'custom' })
  assert.deepEqual(values(o.codex), { model: 'custom', effort: 'custom', approval: 'custom', sandbox: 'custom' })
  assert.deepEqual(values(o.antigravity), { model: 'custom', mode: 'custom', sandbox: 'custom', theme: 'custom' })
  assert.deepEqual(values(o.pi), { provider: 'custom', model: 'custom', thinking: 'custom', theme: 'custom' })
  assert.deepEqual(values(o.opencode), { model: 'custom', agent: 'custom', theme: 'custom' })
  assert.deepEqual(labels(o.pi, 'plugins'), ['git:https://<REDACTED>@example.com/pack', 'npm:web'])
  assert.ok(o.pi.caps.plugins.items.every(i => i.entry && i.pack && i.id.startsWith('entry:pi/plugins/')))
})

test('a value from the environment, an empty one and one that is not there each say so', t => {
  const o = setUp(t, { '.config/opencode/opencode.json': { model: '{env:MY_MODEL}' }, '.gemini/antigravity-cli/settings.json': { agentMode: '' }, '.claude/settings.json': { permissions: null }, '.pi/x': '' }).read()
  assert.deepEqual(values(o.opencode), { model: 'env', agent: 'absent', theme: 'absent' })
  assert.equal(values(o.antigravity).mode, 'absent')
  assert.deepEqual(values(o['claude-code']), { model: 'absent', mode: 'absent', sandbox: 'absent' })
  assert.deepEqual(o.pi.settings.global.files, [{ path: '~/.pi/agent/settings.json', state: 'absent' }])
})

test('with empty folders every tool has everything still to set up, but what is out of date is marked', t => {
  const o = setUp(t, { '.claude/x': '', '.codex/x': '', '.gemini/x': '', '.pi/x': '', '.config/opencode/x': '' }).read()
  for (const id of IDS) assert.deepEqual(free(o[id]), ORDER.filter(cap => o[id].caps[cap]), id)
  assert.deepEqual(IDS.filter(id => o[id].caps.prompts.old), ['claude-code', 'codex', 'antigravity'])
  for (const id of IDS) for (const cap of Object.keys(o[id].caps)) assert.ok(ORDER.includes(cap) && CAPABILITY[cap].short.length <= 40, cap)
})

test('what is set up is found in folders, subfolders and settings files', t => {
  const o = setUp(t, {
    '.claude/rules/a.md': '', '.claude/rules/web/b.md': '', '.claude/agents/c.md': '', '.claude/commands/d.md': '', '.claude/output-styles/e.md': '', '.claude/themes/f.json': '{}', '.claude/themes/notes.txt': '',
    '.codex/agents/a.toml': '', '.codex/config.toml': '[agents.b]\ndescription = "x"\n[[hooks.Stop]]\nx = 1\n[[hooks.Stop.hooks]]\ncommand = "y"\n[hooks.state."z"]\nok = true\n', '.codex/prompts/c.md': '',
    '.gemini/config/agents/a/agent.md': '', '.gemini/config/agents/b.md': '', '.gemini/config/plugins/p/plugin.json': '{}', '.gemini/config/rules/r.md': '', '.gemini/config/hooks.json': { lint: {} }, '.gemini/config/global_workflows/w.md': '',
    '.pi/agent/SYSTEM.md': '', '.pi/agent/settings.json': { prompts: ['./more', '!./not'], packages: ['npm:a'] }, '.pi/agent/prompts/p.md': '',
    '.config/opencode/agents/team/a.md': '', '.config/opencode/opencode.json': { agents: { b: {} }, commands: { c: {} }, plugins: ['-x', 'y'] }, '.claude/CLAUDE.md': 'x',
  }).read()
  assert.deepEqual(['rules', 'agents', 'prompts', 'styles', 'themes'].map(cap => labels(o['claude-code'], cap)), [['a.md', 'web/b.md'], ['c.md'], ['d.md'], ['e.md'], ['f.json']])
  assert.deepEqual(['agents', 'hooks', 'prompts'].map(cap => labels(o.codex, cap)), [['a.toml', 'b'], ['Stop'], ['c.md']])
  assert.deepEqual(['agents', 'plugins', 'rules', 'hooks', 'prompts'].map(cap => labels(o.antigravity, cap)), [['a', 'b.md'], ['p'], ['r.md'], ['lint'], ['w.md']])
  assert.deepEqual(['instructions', 'prompts', 'plugins'].map(cap => labels(o.pi, cap)), [['SYSTEM.md'], ['p.md', './more'], ['npm:a']])
  assert.deepEqual(['agents', 'prompts', 'plugins'].map(cap => labels(o.opencode, cap)), [['team/a.md', 'b'], ['c'], ['y']])
  assert.deepEqual(o.opencode.caps.instructions.items.map(i => [i.path, i.shared]), [['~/.claude/CLAUDE.md', true]])
  assert.equal(o.antigravity.caps.agents.items[0].id, 'file:~/.gemini/config/agents/a/agent.md')
  for (const id of IDS) { const ids = Object.values(o[id].caps).flatMap(c => c.items.map(i => i.id)); assert.equal(new Set(ids).size, ids.length) }
})

test('a file that cannot be read cleanly never makes anything "not set up"', t => {
  const { home, read } = setUp(t, {
    '.claude/settings.json': '{ "model": "opus", ', '.claude.json': '[]', '.codex/config.toml': 'model = "gpt-6\n[mcp_servers.a]\n', '.codex/hooks.json': 'nope',
    '.gemini/config/mcp_config.json': '{ // comments are not allowed here\n}', '.gemini/config/hooks.json': '{', '.gemini/config/plugins/unknown/readme.md': '',
    '.pi/agent/settings.json': { packages: 'npm:a', prompts: {} }, '.config/opencode/opencode.json': '{ "agents": }', '.config/opencode/themes': 'a file, not a folder',
  })
  fs.symlinkSync('/no/such/file', path.join(home, '.pi/agent/AGENTS.md'))
  const o = read()
  assert.deepEqual(values(o['claude-code']), { model: 'unchecked', mode: 'unchecked', sandbox: 'unchecked' })
  assert.deepEqual(o['claude-code'].settings.global.files, [{ path: '~/.claude/settings.json', state: 'broken' }])
  assert.deepEqual(free(o['claude-code']), ['instructions', 'rules', 'skills', 'agents', 'prompts', 'themes'])
  assert.deepEqual(values(o.codex), { model: 'unchecked', effort: 'unchecked', approval: 'unchecked', sandbox: 'unchecked' })
  assert.deepEqual(free(o.codex), ['instructions', 'skills', 'prompts'])
  assert.deepEqual(free(o.antigravity), ['instructions', 'rules', 'skills', 'agents', 'prompts', 'themes'])
  assert.deepEqual(free(o.pi), ['skills', 'mcp', 'themes'])
  assert.deepEqual(free(o.opencode), ['instructions', 'skills'])
  assert.deepEqual(o.antigravity.caps.plugins.unsure.global, [{ path: '~/.gemini/config/plugins/', broken: false }])
})

// Every settings file there is, and every key anything looks at, with values nobody expects there.
const FILES = ['.claude/settings.json', '.claude/settings.local.json', '.claude.json', '.claude/plugins/installed_plugins.json', '.codex/hooks.json', '.agents/.skill-lock.json', '.pi/agent/settings.json', '.pi/agent/mcp.json',
  '.gemini/antigravity-cli/settings.json', '.gemini/settings.json', '.gemini/config/hooks.json', '.gemini/config/mcp_config.json', '.gemini/antigravity/mcp_config.json', '.config/opencode/opencode.json', '.config/opencode/opencode.jsonc', '.config/opencode/cli.json',
  ...['.claude/settings.json', '.claude/settings.local.json', '.mcp.json', '.codex/hooks.json', '.pi/settings.json', '.pi/mcp.json', '.agents/mcp_config.json', '.agents/hooks.json', 'opencode.json', 'opencode.jsonc', '.opencode/opencode.json', '.opencode/opencode.jsonc'].map(f => 'app/' + f)]
const KEYS = ['top', 'sections', 'constructor', '__proto__', 'toString', 'hasOwnProperty', 'model', 'permissions', 'sandbox', 'outputStyle', 'hooks', 'env', 'enabledPlugins', 'skillOverrides', 'skillUsage', 'mcpServers', 'mcp', 'projects', 'disabledMcpjsonServers', 'plugins', 'plugin', 'skills', 'packages', 'extensions',
  'prompts', 'themes', 'theme', 'agents', 'agent', 'commands', 'command', 'default_agent', 'defaultProvider', 'defaultModel', 'defaultThinkingLevel', 'agentMode', 'enableTerminalSandbox', 'colorScheme']
const ODD = ['true', 'false', '0', '7', 'null', '""', '"x"', '[]', '{}', '[null]', '[true, 7, "x", [], {}]', '{"a":null}', '{"a":true}', '{"a":7}', '{"a":"x"}', '{"a":[null, true, {}]}', '{"a":[{"hooks":true}]}', '{"a":[{"hooks":[null, 7, {"command":7}, {"command":{"toString":1}}]}]}',
  '{"a":{"command":true,"args":[{"toString":1}],"env":[1]}}', '{"a":{"version":{},"projectPath":7,"source":{},"installedAt":7}}', '{"a":{"usageCount":"3","lastUsedAt":"x"}}', '{"__proto__":{"a":1},"constructor":true}', '['.repeat(3000) + ']'.repeat(3000)]
const oddDocs = () => [...ODD, ...ODD.map(v => `{${KEYS.map(k => `${JSON.stringify(k)}:${v}`).join()}}`), ...KEYS.map(k => `{${JSON.stringify(k)}:true}`)]

test('a key or a value that nobody expects stops nothing, in any settings file', t => {
  const { home, read } = setUp(t, Object.fromEntries(FILES.map(f => [f, '{}'])))
  for (const doc of oddDocs()) {
    for (const f of FILES) fs.writeFileSync(path.join(home, f), doc)
    let o
    assert.doesNotThrow(() => { o = read() }, doc.slice(0, 200))
    for (const id of IDS) for (const c of Object.values(o[id].caps)) assert.ok(c.items.every(i => typeof i.label === 'string' && i.label), doc.slice(0, 200))
  }
  for (const f of FILES) fs.writeFileSync(path.join(home, f), '{"top":true}')
  assert.deepEqual(values(read().opencode), { model: 'absent', agent: 'absent', theme: 'absent' })
  assert.ok(free(read().opencode).includes('mcp'), 'an unknown key says nothing about what is set up')
})

test('and none of them stops the app from starting', t => {
  const { home } = setUp(t, { ...Object.fromEntries(FILES.map(f => [f, '{}'])), '.agents/skills/a/SKILL.md': '---\nname: a\n---\n', '.codex/config.toml': 'top = true\nsections = 1\nhooks = true\nagents = 1\nplugins = []\nmcp_servers = 7\n[mcp_servers.a]\ncommand = true\nargs = 7\n' })
  const script = `import fs from 'node:fs'; import path from 'node:path'
    const { loadPhase1 } = await import(${JSON.stringify(new URL('../src/tui-loader.mjs', import.meta.url).href)}), [files, docs] = JSON.parse(fs.readFileSync(0, 'utf8')), failed = []
    for (const doc of docs) { for (const f of files) fs.writeFileSync(path.join(process.env.HOME, f), doc); try { loadPhase1() } catch (e) { failed.push([doc.slice(0, 200), e.stack.split('\\n').slice(0, 2).join(' ')]) } }
    process.stdout.write(JSON.stringify(failed))`
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: path.join(home, 'app'), env: { ...process.env, HOME: home, TMPDIR: home }, input: JSON.stringify([FILES, oddDocs()]), encoding: 'utf8' })
  assert.deepEqual(JSON.parse(out), [])
})

test('an output style that cannot be named is not called "not set up"', t => {
  for (const outputStyle of [true, 7, ['x'], 'a name\nwith two lines']) assert.ok(!free(setUp(t, { '.claude/settings.json': { outputStyle } }).read()['claude-code']).includes('styles'))
  for (const outputStyle of [null, '', 'default']) assert.ok(free(setUp(t, { '.claude/settings.json': { outputStyle } }).read()['claude-code']).includes('styles'))
})

test('a settings file that leads to a store of keys is neither read nor listed, however the links hide it', t => {
  const { home, read } = setUp(t, { 'elsewhere/models.json': { defaultModel: 'in-the-store', packages: ['npm:in-the-store'] } })
  fs.mkdirSync(path.join(home, '.pi'))
  fs.symlinkSync(path.join(home, 'elsewhere'), path.join(home, '.pi/agent'))
  fs.symlinkSync('models.json', path.join(home, 'elsewhere/settings.json'))
  fs.symlinkSync('models.json', path.join(home, 'elsewhere/AGENTS.md'))
  const { pi } = read()
  assert.ok(!/in-the-store|models\.json/.test(JSON.stringify(pi)))
  assert.equal(values(pi).model, 'unchecked')
  assert.deepEqual([pi.files, pi.caps.instructions.items], [[], []])
})

test('a folder that may not be opened makes no claim', { skip: process.getuid?.() === 0 }, t => {
  const { home, read } = setUp(t, { '.claude/agents/a.md': '' }), dir = path.join(home, '.claude/agents')
  fs.chmodSync(dir, 0)
  try { assert.deepEqual(read()['claude-code'].caps.agents.unsure.global, [{ path: '~/.claude/agents/', broken: false }]) } finally { fs.chmodSync(dir, 0o755) }
})

test('what the loader would list is no claim here either', t => {
  const o = setUp(t, { '.claude/settings.json': { hooks: { Stop: [{ hooks: [] }] }, enabledPlugins: { 'a@b': true } }, '.codex/config.toml': 'mcp_servers.a.command = "x"\n[plugins."a@b"]\nenabled = true\n', '.pi/agent/mcp.json': { mcpServers: {} } }).read()
  assert.ok(free(o['claude-code']).includes('hooks') && !free(o['claude-code']).includes('plugins'))
  assert.ok(!free(o.codex).includes('mcp') && !free(o.codex).includes('plugins'))
  assert.ok(free(o.pi).includes('mcp'))
})

test('a tool without its folder is not found', t => {
  const o = setUp(t, { '.codex/config.toml': '', '.pi': 'a file' }).read()
  assert.deepEqual(IDS.filter(id => o[id].found), ['codex'])
})

test('custom CLAUDE_CONFIG_DIR, CODEX_HOME and PI_CODING_AGENT_DIR are read across settings and capabilities', t => {
  const o = setUp(t, {
    'alt-claude/settings.json': { model: 'opus-alt', permissions: { defaultMode: 'plan' }, sandbox: { enabled: true } },
    'alt-claude/CLAUDE.md': 'alt', 'alt-claude/rules/style.md': 'rule',
    'alt-claude/skills/alt-skill/SKILL.md': '---\nname: alt-skill\n---\n',
    'alt-claude/plugins/installed_plugins.json': { plugins: { 'alt@m': [{ version: '1' }] } },
    'alt-codex/config.toml': 'model = "gpt-alt"\nmodel_reasoning_effort = "high"\n',
    'alt-codex/AGENTS.md': 'alt', 'alt-codex/hooks.json': { hooks: { Stop: [{ hooks: [{ command: 'x' }] }] } },
    'alt-pi/settings.json': { defaultProvider: 'alt', defaultModel: 'alt-model', defaultThinkingLevel: 'high', theme: 'dark' },
    'alt-pi/AGENTS.md': 'alt', 'alt-pi/mcp.json': { mcpServers: { docs: { command: 'npx' } } },
    'alt-pi/extensions/ext.ts': 'export default function ext() {}\n', 'alt-pi/prompts/p.md': '# p\n',
    '.claude/settings.json': { model: 'old-claude' }, '.codex/config.toml': 'model = "old-codex"\n', '.pi/agent/settings.json': { defaultModel: 'old-pi' },
  }, 'app', { CLAUDE_CONFIG_DIR: '~/alt-claude', CODEX_HOME: '  ~/alt-codex  ', PI_CODING_AGENT_DIR: '~/alt-pi' }).read()
  assert.deepEqual(values(o['claude-code']), { model: 'opus-alt', mode: 'plan', sandbox: 'true' })
  assert.deepEqual(values(o.codex), { model: 'gpt-alt', effort: 'high', approval: 'absent', sandbox: 'absent' })
  assert.deepEqual(values(o.pi), { provider: 'alt', model: 'alt-model', thinking: 'high', theme: 'dark' })
  assert.deepEqual(o['claude-code'].settings.global.files, [{ path: '~/alt-claude/settings.json', state: 'ok' }])
  assert.deepEqual(o.codex.settings.global.files, [{ path: '~/alt-codex/config.toml', state: 'ok' }])
  assert.deepEqual(o.pi.settings.global.files, [{ path: '~/alt-pi/settings.json', state: 'ok' }])
  assert.deepEqual(o['claude-code'].caps.instructions.items.map(i => i.path), ['~/alt-claude/CLAUDE.md'])
  assert.deepEqual(o['claude-code'].caps.rules.items.map(i => i.path), ['~/alt-claude/rules/style.md'])
  assert.equal(o['claude-code'].caps.skills.main.global, '~/alt-claude/skills/')
  assert.equal(o.codex.caps.skills.main.global, '~/.agents/skills/')
  assert.deepEqual(o.codex.caps.instructions.items.map(i => i.path), ['~/alt-codex/AGENTS.md'])
  assert.deepEqual(o.pi.caps.instructions.items.map(i => i.path), ['~/alt-pi/AGENTS.md'])
  assert.deepEqual(o.pi.caps.prompts.items.map(i => i.path), ['~/alt-pi/prompts/p.md'])
  assert.deepEqual(o.pi.caps.mcp.unsure.global, [{ path: '~/alt-pi/mcp.json', broken: false }])
  assert.ok(['claude-code', 'codex', 'pi'].every(id => o[id].found), 'custom folders count as the tool being here')
})

test('blank config root overrides fall back to the default home paths', t => {
  const o = setUp(t, {
    '.claude/settings.json': { model: 'home-claude' },
    '.codex/config.toml': 'model = "home-codex"\n',
    '.pi/agent/settings.json': { defaultProvider: 'home', defaultModel: 'home-pi' },
  }, 'app', { CLAUDE_CONFIG_DIR: '   ', CODEX_HOME: '\t', PI_CODING_AGENT_DIR: '' }).read()
  assert.deepEqual(values(o['claude-code']).model, 'home-claude')
  assert.deepEqual(values(o.codex).model, 'home-codex')
  assert.deepEqual(values(o.pi).model, 'home-pi')
  assert.deepEqual(o['claude-code'].settings.global.files, [{ path: '~/.claude/settings.json', state: 'ok' }])
  assert.deepEqual(o.codex.settings.global.files, [{ path: '~/.codex/config.toml', state: 'ok' }])
  assert.deepEqual(o.pi.settings.global.files, [{ path: '~/.pi/agent/settings.json', state: 'ok' }])
})

test('a project has its own settings and items, and a file never counts twice', t => {
  const files = {
    '.claude/settings.json': { model: 'opus' }, '.claude/rules/a.md': '',
    'app/.claude/settings.json': { model: 'sonnet', sandbox: { enabled: true } }, 'app/.claude/settings.local.json': { permissions: { defaultMode: 'plan' }, model: 'haiku' },
    'app/.pi/prompts/p.md': '', 'app/AGENTS.md': '', 'app/.agents/agents/x.md': '',
  }
  const o = setUp(t, files).read(), claude = o['claude-code']
  assert.deepEqual(values(claude, 'repo'), { model: 'haiku', mode: 'plan', sandbox: 'true' })
  assert.deepEqual(claude.settings.repo.files.map(f => f.path), ['~/app/.claude/settings.local.json', '~/app/.claude/settings.json'])
  assert.deepEqual(claude.caps.rules.items.map(i => i.scope), ['global'])
  assert.deepEqual(o.pi.caps.prompts.items.map(i => [i.scope, i.path]), [['repo', '~/app/.pi/prompts/p.md']])
  assert.deepEqual(['codex', 'pi', 'opencode', 'antigravity'].map(id => o[id].caps.instructions.items.map(i => i.scope).join()), ['repo', 'repo', 'repo', 'repo'])
  assert.equal(o.antigravity.settings.repo, null)
  assert.equal(claude.caps.themes.main.repo, null)
  const atHome = setUp(t, files, '.').read()['claude-code']
  assert.equal(atHome.settings.repo, null)
  assert.deepEqual(atHome.caps.rules.items.map(i => i.scope), ['global'])
})

test('TOML that is not whole is told apart from TOML that is', () => {
  for (const good of ['', '# x\n', 'a = 1\r\nb = "x # y"\r\n', 'a.b = [1,\n  "]", # note\n]\n[x."y.z"]\n[[l]]\nt = { a = 1 }\n', 'a = """\n[not a table]\nit\'s "fine"\n"""\n', "a = '''\n'x\n'''\n", 'd = 1979-05-27 07:32:00Z\nf = -1.5e+3\n']) assert.ok(tomlIsWhole(good), good)
  for (const bad of ['a = "x\n', 'a = """x\n', 'a = [1, 2\n', '[table\n', 'a\n', 'a = \n', 'a = 1 b = 2\n', 'a = }\n']) assert.ok(!tomlIsWhole(bad), bad)
})

test('every capability explains itself in 3 parts, whether set up or not', () => {
  for (const cap of ORDER.filter(c => c !== 'memory')) for (const state of ['set', 'unset', 'unsure', 'global']) {
    const e = explain('cap:' + cap, { tool: 'pi', state, at: '~/x/', plugins: 'An extension' })
    assert.ok(e.means.includes('pi') && e.matters && e.todo, cap)
    assert.ok(!/recommend|you should|missing/i.test(Object.values(e).join(' ')), cap)
  }
})

test('the package holds this module, and no tests', () => {
  const [{ files }] = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json'], { cwd: new URL('..', import.meta.url), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }))
  const paths = files.map(f => f.path)
  assert.ok(paths.includes('src/capabilities.mjs') && !paths.some(p => p.startsWith('test/')))
})
