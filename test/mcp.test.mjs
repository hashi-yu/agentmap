// The shared MCP reader, alone and through the CLI and the TUI's data. Every HOME here is made up and temporary.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { readMcp, stripJsonc } from '../src/mcp.mjs'

const CLI = fileURLToPath(new URL('../mamemop.mjs', import.meta.url))
const LOADER = new URL('../src/tui-loader.mjs', import.meta.url).href

const CONFIG_ENV = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'PI_CODING_AGENT_DIR']
function setup(t, files, { env: overrides = {} } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mamemop-mcp-'))), root = path.join(home, 'app')
  const saved = Object.fromEntries(CONFIG_ENV.map(k => [k, process.env[k]]))
  for (const k of CONFIG_ENV) delete process.env[k]
  for (const [k, v] of Object.entries(overrides)) process.env[k] = v
  t.after(() => {
    for (const k of CONFIG_ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] }
    fs.rmSync(home, { recursive: true, force: true })
  })
  const put = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(home, rel)), { recursive: true })
    fs.writeFileSync(path.join(home, rel), typeof text === 'string' ? text : JSON.stringify(text))
  }
  fs.mkdirSync(path.join(root, '.git'), { recursive: true })
  for (const [rel, text] of Object.entries(files)) put(rel, (typeof text === 'string' ? text : JSON.stringify(text)).replaceAll('HOME/', home + '/'))
  const env = { HOME: home, TMPDIR: home, PATH: '/usr/bin:/bin', NO_COLOR: '1', ...overrides }
  const cli = (...args) => execFileSync(process.execPath, [CLI, ...args], { cwd: root, env, encoding: 'utf8' })
  const tui = (cwd = root) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `const L = await import(${JSON.stringify(LOADER)}); console.log(JSON.stringify(L.loadPhase1().mcp))`], { cwd, env, encoding: 'utf8' }))
  const read = (at = root) => readMcp({ home, root: at })
  return { home, root, put, cli, tui, read, find: name => read().rows.find(r => r.name === name) }
}
const servers = (...names) => ({ mcpServers: Object.fromEntries(names.map(n => [n, { command: 'npx' }])) })

const EVERYWHERE = [
  ['claude-code', 'global', '.claude.json'], ['claude-code', 'global', '.claude/settings.json'],
  ['claude-code', 'project', 'app/.mcp.json'], ['claude-code', 'project', 'app/.claude/settings.json'], ['claude-code', 'project', 'app/.claude/settings.local.json'],
  ['codex', 'global', '.codex/config.toml'], ['codex', 'project', 'app/.codex/config.toml'],
  ['cursor', 'global', '.cursor/mcp.json'], ['cursor', 'project', 'app/.cursor/mcp.json'],
  ...['.config/opencode/opencode.json', '.config/opencode/opencode.jsonc'].map(f => ['opencode', 'global', f]),
  ...['opencode.json', 'opencode.jsonc', '.opencode/opencode.json', '.opencode/opencode.jsonc'].map(f => ['opencode', 'project', 'app/' + f]),
  ['antigravity', 'global', '.gemini/config/mcp_config.json'], ['antigravity', 'project', 'app/.agents/mcp_config.json'],
  ['pi', 'global', '.pi/agent/mcp.json'], ['pi', 'project', 'app/.pi/mcp.json'],
]
const everywhere = () => Object.fromEntries(EVERYWHERE.map(([agent, , file], i) => [file,
  agent === 'codex' ? `[mcp_servers.s${i}]\ncommand = "npx"\n` : agent === 'opencode' ? { mcp: { [`s${i}`]: { type: 'local', command: ['npx', '-y', 'x'] } } } : servers(`s${i}`)]))

test('all 6 tools are read from their global and project files, and the CLI and TUI agree', t => {
  const h = setup(t, everywhere())
  const { rows, malformed } = h.read()
  assert.deepEqual(malformed, [])
  const where = r => `${r.agent} ${r.scope} ${path.relative(h.home, r.file)} ${r.name}`
  assert.deepEqual(rows.map(where).sort(), EVERYWHERE.map(([a, s, f], i) => `${a} ${s} ${f} s${i}`).sort())
  assert.equal(new Set(rows.map(r => r.agent)).size, 6)
  const facts = r => [r.agent, r.scope === 'repo' ? 'project' : r.scope, r.name, r.transport, r.enabled, r.envKeys.join(), r.file].join(' ')
  assert.deepEqual(h.tui().map(facts).sort(), JSON.parse(h.cli('mcp', '--json')).map(facts).sort())
})

test('custom config roots replace global MCP files', t => {
  const h = setup(t, {
    'alt-claude/settings.json': servers('cc-alt'),
    'alt-codex/config.toml': '[mcp_servers.cx-alt]\ncommand = "npx"\n',
    'alt-pi/mcp.json': servers('pi-alt'),
    '.claude/settings.json': servers('cc-old'),
    '.codex/config.toml': '[mcp_servers.cx-old]\ncommand = "npx"\n',
    '.pi/agent/mcp.json': servers('pi-old'),
    'app/.mcp.json': servers('project'),
  }, { env: { CLAUDE_CONFIG_DIR: '~/alt-claude', CODEX_HOME: '  ~/alt-codex  ', PI_CODING_AGENT_DIR: '~/alt-pi' } })
  const names = list => list.map(r => r.name).sort()
  const want = ['cc-alt', 'cx-alt', 'pi-alt', 'project']
  assert.deepEqual(names(h.read().rows), want)
  assert.deepEqual(names(h.tui()), want)
  assert.deepEqual(names(JSON.parse(h.cli('mcp', '--json'))), want)
  assert.equal(h.find('cc-alt').file, path.join(h.home, 'alt-claude/settings.json'))
  assert.equal(h.find('cx-alt').file, path.join(h.home, 'alt-codex/config.toml'))
  assert.equal(h.find('pi-alt').file, path.join(h.home, 'alt-pi/mcp.json'))
  for (const row of JSON.parse(h.cli('mcp', '--json'))) {
    if (row.name === 'cc-alt') assert.equal(row.file, '~/alt-claude/settings.json')
    if (row.name === 'cx-alt') assert.equal(row.file, '~/alt-codex/config.toml')
    if (row.name === 'pi-alt') assert.equal(row.file, '~/alt-pi/mcp.json')
  }
})

test('blank config root overrides fall back to the default home MCP files', t => {
  const h = setup(t, {
    '.claude/settings.json': servers('cc-home'),
    '.codex/config.toml': '[mcp_servers.cx-home]\ncommand = "npx"\n',
    '.pi/agent/mcp.json': servers('pi-home'),
  }, { env: { CLAUDE_CONFIG_DIR: '   ', CODEX_HOME: '\t', PI_CODING_AGENT_DIR: '' } })
  const names = list => list.map(r => r.name).sort()
  assert.deepEqual(names(h.read().rows), ['cc-home', 'cx-home', 'pi-home'])
  assert.deepEqual(names(h.tui()), ['cc-home', 'cx-home', 'pi-home'])
  assert.deepEqual(names(JSON.parse(h.cli('mcp', '--json'))), ['cc-home', 'cx-home', 'pi-home'])
})

test('the older Antigravity file counts only while the new one is absent, and a blank one is fine', t => {
  const h = setup(t, { '.gemini/antigravity/mcp_config.json': servers('old') })
  assert.deepEqual(h.read().rows.map(r => r.name), ['old'])
  h.put('.gemini/config/mcp_config.json', servers('new'))
  assert.deepEqual(h.read().rows.map(r => r.name), ['new'])
  h.put('.gemini/config/mcp_config.json', '\n')
  assert.deepEqual(h.read(), { rows: [], malformed: [] })
})

test('url, httpUrl and serverUrl are all addresses', t => {
  const h = setup(t, { '.gemini/config/mcp_config.json': { mcpServers: Object.fromEntries(['url', 'httpUrl', 'serverUrl'].map(k => [k, { [k]: `https://example.org/${k}` }])) } })
  for (const list of [JSON.parse(h.cli('mcp', '--json')), h.tui()]) {
    assert.deepEqual(list.map(r => [r.name, r.transport, r.target]), ['url', 'httpUrl', 'serverUrl'].map(k => [k, 'http', `https://example.org/${k}`]))
  }
})

test('a server is off when enabled is false or disabled is true, in every format', t => {
  const cases = { plain: {}, on: { enabled: true }, off: { enabled: false }, disabled: { disabled: true }, notDisabled: { disabled: false }, both: { enabled: true, disabled: true } }
  const want = { plain: true, on: true, off: false, disabled: false, notDisabled: true, both: false }
  const defs = Object.fromEntries(Object.entries(cases).map(([n, c]) => [n, { command: 'x', ...c }]))
  const toml = Object.entries(cases).map(([n, c]) => `[mcp_servers.${n}]\ncommand = "x"\n${Object.entries(c).map(([k, v]) => `${k} = ${v}\n`).join('')}`).join('')
  const h = setup(t, { '.claude.json': { mcpServers: defs }, '.cursor/mcp.json': { mcpServers: defs }, '.config/opencode/opencode.json': { mcp: defs }, '.config/opencode/opencode.jsonc': { mcp: { servers: defs } }, '.gemini/config/mcp_config.json': { mcpServers: defs }, '.pi/agent/mcp.json': { mcpServers: defs }, '.codex/config.toml': toml })
  for (const list of [JSON.parse(h.cli('mcp', '--json')), h.tui()]) {
    assert.equal(list.length, 7 * 6)
    for (const r of list) assert.equal(r.enabled, want[r.name], `${r.file} ${r.name}`)
  }
})

test('opencode: mcp.servers.<name>, mcp.<name>, and an older server that is itself called "servers"', t => {
  const file = '.config/opencode/opencode.json', h = setup(t, { [file]: { mcp: { timeout: { startup: 5 }, servers: { docs: { type: 'local', command: ['npx', '-y', 'docs'], disabled: true }, web: { type: 'remote', url: 'https://example.org/mcp' } } } } })
  const brief = () => h.read().rows.map(r => [r.name, r.transport, r.target, r.connects, r.enabled])
  assert.deepEqual(brief(), [['docs', 'stdio', 'npx', 'npx', false], ['web', 'http', 'https://example.org/mcp', 'https://example.org/mcp', true]])
  h.put(file, { mcp: { servers: { docs: { command: ['new'] } }, docs: { command: ['old'] }, other: { command: ['b'] } } })
  assert.deepEqual(brief(), [['docs', 'stdio', 'new', 'new', true], ['other', 'stdio', 'b', 'b', true]])
  h.put(file, { mcp: { servers: { type: 'local', command: ['a'] } } })
  assert.deepEqual(brief(), [['servers', 'stdio', 'a', 'a', true]])
  assert.equal(h.tui()[0].focus, 'mcp')
})

test('a project entry that only switches a server keeps what the global file says about it', t => {
  const h = setup(t, {
    '.pi/agent/mcp.json': { mcpServers: { docs: { url: 'https://example.org/docs' }, tool: { command: 'tool', enabled: false } } },
    'app/.pi/mcp.json': { mcpServers: { docs: { enabled: false }, tool: { enabled: true }, same: { exposure: 'x' } } },
  })
  const own = h.read().rows.filter(r => r.scope === 'project')
  assert.deepEqual(own.map(r => [r.name, r.transport, r.connects, r.enabled]), [['docs', 'http', 'https://example.org/docs', false], ['tool', 'stdio', 'tool', true], ['same', 'unknown', '', true]])
  assert.deepEqual(h.read().rows.filter(r => r.scope === 'global').map(r => r.enabled), [true, false])
})

test('servers of .mcp.json that project settings turn off are off in the CLI too', t => {
  const h = setup(t, { 'app/.mcp.json': servers('a', 'b'), 'app/.claude/settings.local.json': { disabledMcpjsonServers: ['a'] } })
  for (const list of [JSON.parse(h.cli('mcp', '--json')), h.tui()]) assert.deepEqual(list.map(r => [r.name, r.enabled]), [['a', false], ['b', true]])
})

// Every way a server can be shown, as one text each.
function shown(h) {
  const script = `const C = await import(${JSON.stringify(new URL('../src/collect-extra.mjs', import.meta.url).href)}); console.log(JSON.stringify(C.collectMcp()))`
  return {
    collectMcp: execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: h.root, env: { HOME: h.home, TMPDIR: h.home, PATH: '/usr/bin:/bin' }, encoding: 'utf8' }),
    all: h.cli('mcp', '--all'), json: h.cli('mcp', '--json'), dashboard: h.cli('mcp'), tui: JSON.stringify(h.tui()),
  }
}

test('Codex: nothing inside a multi-line string or list is read as a setting', t => {
  const fake = '[profile]\nPRIVATE_CANARY=abc\n[mcp_servers.spoof]\ncommand = "PRIVATE_ENV_VALUE"\nenabled = false\n'
  const values = {
    basic: `"""\n${fake}"""`, literal: `\'\'\'\n${fake}\'\'\'`,
    'escaped quotes': `"""\\"""\n${fake}\\\\"""`, 'other quotes': `"""\n\'\'\'\n"" ${fake}"""`, 'literal with the other quotes': `\'\'\'\n"""\\\n${fake}\'\'\'`,
    'quotes before the end': `"""\n${fake}"""""`, 'after a string that looks like a start': `"\\"" # """\nX = """\n${fake}"""`,
    list: `[\n"""\n${fake}""", # ]\n\'\'\'\n${fake}\'\'\',\n]`,
  }
  for (const eol of ['\n', '\r\n']) for (const [what, value] of Object.entries(values)) {
    const text = `[mcp_servers.demo]\ncommand = "npx"\n[mcp_servers.demo.env]\nCONFIG = ${value}\nAFTER = "x"\n[mcp_servers.last]\ncommand = """\nlast"""\n`
    const h = setup(t, { '.codex/config.toml': text.replaceAll('\n', eol), 'app/.codex/config.toml': text.replaceAll('\n', eol) })
    const { rows } = h.read()
    assert.deepEqual(rows.map(r => [r.scope, r.name, r.connects, r.enabled]), ['global', 'project'].flatMap(s => [[s, 'demo', 'npx', true], [s, 'last', 'last', true]]), what)
    assert.deepEqual(rows[0].envKeys.filter(k => k !== 'X'), ['CONFIG', 'AFTER'], what)
    assert.doesNotMatch(JSON.stringify(rows), /PRIVATE|spoof/, what)
  }
  const h = setup(t, { 'app/.codex/config.toml': `[mcp_servers.demo]\ncommand = "npx"\n[mcp_servers.demo.env]\nCONFIG = """\n${fake}"""\nOTHER = \'\'\'\n${fake}\'\'\'\n[mcp_servers.demo2.env]\nOPEN = """\n${fake}` })
  for (const [where, out] of Object.entries(shown(h))) {
    assert.match(out, /demo/, where)
    assert.doesNotMatch(out, /PRIVATE|spoof/, where)
  }
  assert.doesNotMatch(h.cli('audit', '--all'), /PRIVATE|spoof/)
})

test('headers passed to a command are never shown, whatever they are called', t => {
  const url = 'https://example.org/mcp', headers = [['--header', 'X-Session: PRIVATE_SESSION'], ['-H', 'X-Api-Key: PRIVATE_KEY'], ['--header=X-Custom-Auth: PRIVATE_AUTH'], ['-HX-Other: PRIVATE_OTHER']]
  const lists = Object.fromEntries(headers.map((h, i) => [`list${i}`, { type: 'local', command: ['npx', '-y', 'mcp-remote', url, ...h, 'PRIVATE_LAST'] }]))
  const texts = Object.fromEntries(headers.flatMap(([flag, value = ''], i) => [`${flag} ${value}`, `${flag} "${value}"`, `"${flag}" '${value}'`].map((h, n) => [`text${i}${n}`, { command: `npx mcp-remote ${url} ${h}` }])))
  const h = setup(t, { '.config/opencode/opencode.json': { mcp: { servers: lists } }, 'app/opencode.jsonc': { mcp: lists }, '.cursor/mcp.json': { mcpServers: texts } })
  for (const [where, out] of Object.entries(shown(h))) {
    assert.match(out, /list3/, where)
    assert.doesNotMatch(out, /PRIVATE/, where)
  }
  const rows = JSON.parse(h.cli('mcp', '--json'))
  for (const r of rows.filter(r => r.agent === 'opencode')) assert.equal(r.target, 'npx')
  h.cli('diff', '--save')
  assert.doesNotMatch(fs.readFileSync(path.join(h.home, 'mamemop-cache/snapshot.json'), 'utf8'), /PRIVATE/)
})

test('comments and trailing commas go, strings stay', t => {
  const text = `{ // note "quoted"
    "mcp": { /* https://x.example */ "web": { "url": "https://example.org/a/*b*/c", "note": "a \\" // b ,] ,}", "list": [1, 2, ], }, },
  }`
  assert.deepEqual(JSON.parse(stripJsonc(text)), { mcp: { web: { url: 'https://example.org/a/*b*/c', note: 'a " // b ,] ,}', list: [1, 2] } } })
  const h = setup(t, { '.config/opencode/opencode.jsonc': text, 'app/opencode.json': text })
  assert.deepEqual(h.read().rows.map(r => [r.scope, r.target, r.key]), [['global', 'https://example.org/a/*b*/c', null], ['project', 'https://example.org/a/*b*/c', null]])
  assert.deepEqual(h.read().malformed, [])
})

test('malformed files of every tool are reported by mcp and audit, and comments count as malformed where the tool refuses them', t => {
  const json = EVERYWHERE.filter(([agent]) => agent !== 'codex')
  const h = setup(t, Object.fromEntries(json.map(([, , file]) => [file, '{"mcpServers": oops_PRIVATE}'])))
  assert.deepEqual(h.read().malformed.map(f => path.relative(h.home, f)).sort(), json.map(([, , f]) => f).sort())
  for (const command of ['mcp', 'audit']) {
    const out = h.cli(command, ...(command === 'audit' ? ['--all'] : []))
    for (const [, , file] of json) assert.ok(out.includes(`~/${file}`), `${command}: ${file}`)
    assert.ok(!out.includes('oops_PRIVATE'))
  }
  for (const [, , file] of json) h.put(file, '{ /* note */ }')
  assert.deepEqual(h.read().malformed.map(f => path.relative(h.home, f)).sort(), json.filter(([agent]) => agent !== 'opencode').map(([, , f]) => f).sort())
})

test('~/.claude.json: the CLI lists the servers of every project, the TUI only those of this one', t => {
  const h = setup(t, {})
  const linked = path.join(h.home, 'link')
  fs.symlinkSync(h.home, linked)
  h.put('.claude.json', { ...servers('user', 'same'), projects: { [path.join(linked, 'app')]: servers('mine', 'same'), '/no/such/app': servers('gone'), '/elsewhere': servers('other') } })
  assert.deepEqual(JSON.parse(h.cli('mcp', '--json')).map(r => r.name).sort(), ['gone', 'mine', 'other', 'same', 'same', 'user'])
  const rows = h.tui()
  assert.deepEqual(rows.map(r => [r.name, r.scope, r.canOpen]), [['user', 'global', true], ['same', 'global', true], ['mine', 'repo', false], ['same', 'repo', false]])
  assert.equal(new Set(rows.map(r => r.id)).size, 4)
})

test('started in the home folder, a global file is not read again as a project file', t => {
  const h = setup(t, { '.cursor/mcp.json': servers('c'), '.claude/settings.json': servers('s'), '.codex/config.toml': '[mcp_servers.x]\ncommand = "x"\n' })
  assert.deepEqual(h.read(h.home).rows.map(r => [r.name, r.scope]), [['s', 'global'], ['x', 'global'], ['c', 'global']])
  assert.deepEqual(h.tui(h.home).map(r => r.scope), ['global', 'global', 'global'])
})

test('no secret leaves the reader, and sign-in stores are never opened', t => {
  let n = 0
  const secrets = [], secret = () => { const s = `Zq${n}vK7x${n++}Lw9TbR4mYc2HdNfJp6s`; secrets.push(s); return s }
  const def = address => ({ [address]: `https://me:${secret()}@example.org/${secret()}/mcp?token=${secret()}`, headers: { Authorization: `Bearer ${secret()}` }, env: { MY_KEY: secret() }, oauth: { clientSecret: secret() } })
  const local = () => ({ command: ['npx', '--token', secret()], environment: { OTHER_KEY: secret() } })
  const h = setup(t, {
    '.cursor/mcp.json': { mcpServers: { a: def('url'), b: { command: `API_KEY=${secret()} run`, args: ['--api-key', secret()], env: { B_KEY: secret() } } } },
    '.gemini/config/mcp_config.json': { mcpServers: { a: def('serverUrl') } }, '.pi/agent/mcp.json': { mcpServers: { a: def('httpUrl') } },
    '.config/opencode/opencode.jsonc': `// ${secret()}\n${JSON.stringify({ mcp: { servers: { a: def('url'), b: local() }, c: local() } })}`,
    '.claude.json': { note: secret(), projects: { 'HOME/app': { history: [secret()], mcpServers: { p: def('url') } } } },
    '.local/share/opencode/mcp-auth.json': { mcpServers: { [secret()]: { url: 'https://example.org' } } }, '.gemini/mcp_oauth_tokens.json': { mcpServers: { [secret()]: { url: 'https://example.org' } } },
  })
  fs.mkdirSync(path.join(h.root, '.cursor')); fs.symlinkSync(path.join(h.home, '.local/share/opencode/mcp-auth.json'), path.join(h.root, '.cursor/mcp.json'))
  fs.symlinkSync(path.join(h.home, '.gemini/mcp_oauth_tokens.json'), path.join(h.root, '.mcp.json'))
  for (const [what, out] of Object.entries({ reader: JSON.stringify(h.read()), tui: JSON.stringify(h.tui()), mcp: h.cli('mcp', '--all'), json: h.cli('mcp', '--json') })) {
    assert.ok(/MY_KEY/.test(out) && /OTHER_KEY/.test(out), what)
    for (const s of secrets) for (let i = 0; i + 6 <= s.length; i++) assert.ok(!out.includes(s.slice(i, i + 6)), `${what}: secret ${secrets.indexOf(s)}`)
  }
  assert.ok(h.tui().some(r => r.name === 'p' && !r.canOpen))
  assert.ok(!h.tui().some(r => /\s/.test(r.target)), 'arguments are never part of what the TUI shows')
})

// ---- the same server in several places ----
const differsOf = (h, name) => h.read().rows.filter(r => r.name === name).map(r => r.differs)
const pair = (t, a, b) => setup(t, { '.cursor/mcp.json': { mcpServers: { s: a } }, '.config/opencode/opencode.json': { mcp: { s: b } } })

test('one setup written in different ways is the same setup', t => {
  const env = { B: '1', A: '2' }
  const h = setup(t, {
    '.cursor/mcp.json': { mcpServers: { s: { command: 'npx', args: ['-y', 'x', '--port', 80], env } } },
    '.config/opencode/opencode.json': { mcp: { s: { type: 'local', command: ['npx', '-y', 'x', '--port', '80'], environment: { A: 'other', B: 'values' }, enabled: true } } },
    '.pi/agent/mcp.json': { mcpServers: { s: { command: 'npx -y x --port 80', env, disabled: false } } },
    '.codex/config.toml': `[mcp_servers.s]\ncommand = "npx"\nargs = [\n  "-y", # yes\n  'x', "--port",\n  "80",\n]\nenv = { "A" = "a, = } b", B = 'c' }\n`,
    'app/.codex/config.toml': `[mcp_servers.s]\ncommand = 'npx'\nargs = ["-y", "x", "--port", 80]\nenv.A = "a"\n[mcp_servers.s.env]\nB = "c"\n`,
  })
  assert.deepEqual(differsOf(h, 's'), [[], [], [], [], []])
  assert.deepEqual(h.read().rows.map(r => [...r.envKeys].sort().join()), Array(5).fill('A,B'))
  assert.ok(h.read().rows.every(r => r.others.length === 4 && r.others.every(o => !o.differs.length)))
  assert.doesNotMatch(h.cli('mcp'), /set up differently/)
})

test('each part that differs is named, and only that part', t => {
  const base = { command: 'npx', args: ['-y', 'x'], env: { A: '1' } }, web = url => ({ url })
  for (const [a, b, want] of [
    [base, { ...base, command: 'bunx' }, ['program']],
    [base, { ...base, args: ['-y', 'x@2'] }, ['arguments']],
    [base, { ...base, args: ['x', '-y'] }, ['arguments']],
    [web('https://example.org/a'), web('https://example.org/b'), ['address']],
    [base, { ...base, env: { B: '1' } }, ['environment']],
    [base, { ...base, enabled: false }, ['status']],
    [base, { command: ['bunx', 'x'], disabled: true }, ['program', 'arguments', 'environment', 'status']],
    [base, { ...web('https://example.org/a'), enabled: false }, ['program', 'arguments', 'address', 'environment', 'status']],
  ]) {
    const h = pair(t, a, b)
    assert.deepEqual(differsOf(h, 's'), [want, want])
    assert.deepEqual(JSON.parse(h.cli('mcp', '--json')).map(r => r.differs), [want, want])
    assert.deepEqual(h.tui().map(r => [r.differs, r.others.map(o => o.differs)]), [[want, [want]], [want, [want]]])
    assert.ok(h.cli('mcp').includes(`set up differently in different places: s (${want.join(', ')})`))
  }
})

test('with three places, each one is compared with each other one', t => {
  const h = setup(t, { '.claude.json': servers('s', 'S'), '.cursor/mcp.json': servers('s'), '.pi/agent/mcp.json': { mcpServers: { s: { command: 'npx', disabled: true } } } })
  assert.deepEqual(h.tui().map(r => [r.agent, r.name, r.differs, r.others]), [
    ['claude-code', 's', ['status'], [{ id: '~/.cursor/mcp.json#s', differs: [] }, { id: '~/.pi/agent/mcp.json#s', differs: ['status'] }]],
    ['claude-code', 'S', [], []],
    ['cursor', 's', ['status'], [{ id: '~/.claude.json#s', differs: [] }, { id: '~/.pi/agent/mcp.json#s', differs: ['status'] }]],
    ['pi', 's', ['status'], [{ id: '~/.claude.json#s', differs: ['status'] }, { id: '~/.cursor/mcp.json#s', differs: ['status'] }]],
  ])
})

test('an entry that only changes another one differs in what it changes', t => {
  const h = setup(t, {
    '.pi/agent/mcp.json': { mcpServers: { off: { command: 'npx', args: ['x'], env: { A: '1' } }, more: { command: 'npx', args: ['x'], env: { A: '1' } } } },
    'app/.pi/mcp.json': { mcpServers: { off: { enabled: false }, more: { args: ['y'], env: { B: '1' } }, alone: { enabled: true } } },
    '.cursor/mcp.json': servers('alone'),
  })
  assert.deepEqual(['off', 'more', 'alone'].map(n => differsOf(h, n)), [[['status'], ['status']], [['arguments', 'environment'], ['arguments', 'environment']], [[], []]])
  h.put('app/.pi/mcp.json', { mcpServers: { alone: { enabled: false } } })
  h.put('.claude.json', { mcpServers: { alone: { command: 'bunx' } } })
  assert.match(h.cli('mcp'), /set up differently in different places: alone \(program, status\) /)
})

test('entries of other projects are never compared, and those of this one are, also from a linked worktree', t => {
  const other = { mcpServers: { s: { command: 'other' }, mine: { command: 'other' } } }
  const h = setup(t, { '.cursor/mcp.json': servers('s', 'mine') })
  h.put('.claude.json', { projects: { '/elsewhere': other, [h.root]: { mcpServers: { mine: { command: 'npx', args: ['y'] } } } } })
  const brief = list => list.map(r => [r.agent, r.name, r.differs.join()])
  const want = [['claude-code', 'mine', ''], ['claude-code', 'mine', 'arguments'], ['claude-code', 's', ''], ['cursor', 'mine', 'arguments'], ['cursor', 's', '']]
  assert.deepEqual(brief(JSON.parse(h.cli('mcp', '--json'))).map(String).sort(), want.map(String).sort())
  assert.deepEqual(brief(h.tui()), [['claude-code', 'mine', 'arguments'], ['cursor', 's', ''], ['cursor', 'mine', 'arguments']])
  assert.match(h.cli('mcp'), /set up differently in different places: mine \(arguments\) /)

  fs.mkdirSync(path.join(h.root, '.git/worktrees/w'), { recursive: true })
  h.put('app/.git/worktrees/w/commondir', '../..\n')
  h.put('w/.git', `gitdir: ${h.root}/.git/worktrees/w\n`)
  assert.deepEqual(brief(h.tui(path.join(h.home, 'w'))), [['claude-code', 'mine', 'arguments'], ['cursor', 's', ''], ['cursor', 'mine', 'arguments']])
})

test('a difference inside a secret is reported by its part alone, and no output holds any of the secret', t => {
  let n = 0
  const secrets = [], secret = () => { const s = `Qx${n}pW4m${n++}Hs8GtZ3kLc6RvBnYf5a`; secrets.push(s); return s }
  const arg = () => ({ command: 'npx', args: ['plain-argument', '--token', secret(), secret()], env: { MY_KEY: secret() } })
  const web = () => ({ url: `https://me:${secret()}@example.org/${secret()}/mcp?token=${secret()}` })
  const h = setup(t, {
    '.cursor/mcp.json': { mcpServers: { args: arg(), web: web(), query: { url: `https://example.org/mcp?token=${secret()}` } } },
    '.config/opencode/opencode.json': { mcp: { args: { command: ['npx', 'plain-argument', '--token', secret()], environment: { MY_KEY: secret() } }, web: web(), query: { url: `https://example.org/mcp?token=${secret()}` } } },
    '.codex/config.toml': `[mcp_servers.args]\ncommand = "npx"\nargs = ["plain-argument", "--token", "${secret()}"]\nenv = { MY_KEY = "${secret()}" }\n`,
    'app/.mcp.json': { mcpServers: { args: arg(), web: web() } },
  })
  const rows = h.read().rows
  for (const r of rows) assert.deepEqual(r.differs, [r.name === 'args' ? 'arguments' : 'address'], `${r.file} ${r.name}`)
  assert.deepEqual(new Set(rows.filter(r => r.name === 'query').map(r => r.target)), new Set(['https://example.org/mcp?<redacted>']))
  const all = JSON.parse(h.cli('json')).mcp.rows
  assert.deepEqual(all.map(r => r.differs), rows.map(r => r.differs))
  h.cli('diff', '--save')
  const outputs = { ...shown(h), reader: JSON.stringify(h.read()), everything: h.cli('json'), snapshot: fs.readFileSync(path.join(h.home, 'mamemop-cache/snapshot.json'), 'utf8') }
  for (const [what, out] of Object.entries(outputs)) {
    assert.doesNotMatch(out, /plain-argument/, what)
    for (const s of secrets) for (let i = 0; i + 6 <= s.length; i++) assert.ok(!out.includes(s.slice(i, i + 6)), `${what}: secret ${secrets.indexOf(s)}`)
  }
  assert.deepEqual(Object.keys(rows[0]).sort(), ['agent', 'connects', 'differs', 'enabled', 'envKeys', 'file', 'key', 'name', 'others', 'project', 'scope', 'target', 'transport'])
})
