// projectRoot() memoization: repeated lookups reuse one git rev-parse spawn. Run: npm test
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { claudeConfigDir, codexHome, piAgentDir } from '../src/config-roots.mjs'

const MODULE = new URL('../src/collect-extra.mjs', import.meta.url).href
const COLLECT = new URL('../src/collect.mjs', import.meta.url).href
const LOADER = new URL('../src/tui-loader.mjs', import.meta.url).href
const CONFIG_ENV = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'PI_CODING_AGENT_DIR']
const realGit = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()

function probeDir(t, name) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `mamemop-rootcache-${name}-`)))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const bin = path.join(root, 'bin')
  const log = path.join(root, 'git.log')
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "$GIT_LOG"\nexec "$REAL_GIT" "$@"\n`)
  fs.chmodSync(path.join(bin, 'git'), 0o755)
  const env = {
    ...process.env,
    HOME: root,
    GIT_LOG: log,
    REAL_GIT: realGit,
    GIT_CEILING_DIRECTORIES: root,
    PATH: bin + ':' + process.env.PATH,
  }
  for (const k of CONFIG_ENV) delete env[k]
  const calls = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []
  const run = (body, cwd = root) => {
    const script = `const path = await import('node:path'); const { projectRoot, clearProjectRootCache } = await import(${JSON.stringify(MODULE)}); ${body}`
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd, env, encoding: 'utf8', timeout: 15000 })
    assert.equal(r.error, undefined, String(r.error))
    assert.equal(r.status, 0, r.stderr)
    return r.stdout
  }
  return { root, run, calls }
}

test('projectRoot memoizes the git toplevel for repeated calls inside a repo', t => {
  const h = probeDir(t, 'repo')
  const repo = path.join(h.root, 'repo')
  const sub = path.join(repo, 'sub', 'dir')
  fs.mkdirSync(sub, { recursive: true })
  execFileSync(realGit, ['init', '-q', repo])
  const out = JSON.parse(h.run(`
    const sub = ${JSON.stringify(sub)};
    const results = [projectRoot(sub), projectRoot(sub + '/'), projectRoot(path.join(sub, '.')), projectRoot()];
    clearProjectRootCache();
    const afterClear = projectRoot(sub);
    console.log(JSON.stringify({ results, afterClear }));
  `, sub))
  assert.deepEqual(out.results, Array(4).fill({ abs: sub, repoRoot: repo }))
  assert.deepEqual(out.afterClear, { abs: sub, repoRoot: repo })
  assert.equal(h.calls().length, 2, 'one git spawn before clearProjectRootCache() and one after')
})

test('projectRoot memoizes non-git directories as null without spawning again', t => {
  const h = probeDir(t, 'plain')
  const plain = path.join(h.root, 'plain', 'dir')
  fs.mkdirSync(plain, { recursive: true })
  const out = JSON.parse(h.run(`
    const plain = ${JSON.stringify(plain)};
    const results = [projectRoot(plain), projectRoot(plain + '/'), projectRoot(path.join(plain, '.'))];
    console.log(JSON.stringify(results));
  `))
  assert.deepEqual(out, Array(3).fill({ abs: plain, repoRoot: null }))
  assert.equal(h.calls().length, 1, 'a cached non-git result must not spawn git again')
})

test('config root helpers read env at call time, trim, expand ~ and fall back on blanks', () => {
  const saved = Object.fromEntries(CONFIG_ENV.map(k => [k, process.env[k]]))
  try {
    for (const k of CONFIG_ENV) delete process.env[k]
    const home = os.homedir()
    assert.equal(claudeConfigDir(), path.resolve(home, '.claude'))
    assert.equal(codexHome(), path.resolve(home, '.codex'))
    assert.equal(piAgentDir(), path.resolve(home, '.pi/agent'))
    process.env.CLAUDE_CONFIG_DIR = '  ~/alt-claude  '
    process.env.CODEX_HOME = '~/alt-codex/../codex-root'
    process.env.PI_CODING_AGENT_DIR = '  /tmp/../custom-pi-root  '
    assert.equal(claudeConfigDir(), path.join(home, 'alt-claude'))
    assert.equal(codexHome(), path.resolve(home, 'codex-root'))
    assert.equal(piAgentDir(), '/custom-pi-root')
    for (const k of CONFIG_ENV) process.env[k] = '   '
    assert.equal(claudeConfigDir(), path.resolve(home, '.claude'))
    assert.equal(codexHome(), path.resolve(home, '.codex'))
    assert.equal(piAgentDir(), path.resolve(home, '.pi/agent'))
    assert.equal(claudeConfigDir('/home/other'), '/home/other/.claude')
  } finally {
    for (const k of CONFIG_ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] }
  }
})

function configFixture(t, name) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `mamemop-roots-${name}-`)))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const home = path.join(base, 'home'), tmp = path.join(base, 'tmp'), repo = path.join(home, 'projects/app')
  fs.mkdirSync(repo, { recursive: true })
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true })
  fs.mkdirSync(tmp, { recursive: true })
  const write = (rel, body, mode = 0o644) => {
    const file = path.isAbsolute(rel) ? rel : path.join(home, rel)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body))
    fs.chmodSync(file, mode)
    return file
  }
  const script = `
    const { collectSkills, collectHooks, collectUnused } = await import(${JSON.stringify(COLLECT)})
    const { collectHere, collectPlugins, collectMcp, collectBloat, collectAudit } = await import(${JSON.stringify(MODULE)})
    const { loadPhase1 } = await import(${JSON.stringify(LOADER)})
    const cwd = process.cwd()
    const skills = collectSkills(), hooks = collectHooks(), unused = collectUnused()
    const here = collectHere({ cwd }), plugins = collectPlugins(), mcp = collectMcp({ cwd })
    const bloat = collectBloat({ cwd, skills, mcp })
    const audit = collectAudit({ cwd, skills, hooks })
    const phase1 = loadPhase1({ cwd })
    console.log(JSON.stringify({ skills, hooks, unused, here, plugins, mcp, bloat, audit, phase1 }))
  `
  const run = env => {
    const baseEnv = { HOME: home, TMPDIR: tmp, PATH: '/usr/bin:/bin', NO_COLOR: '1', ...env }
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: repo, env: baseEnv, encoding: 'utf8', timeout: 20000 })
    assert.equal(r.error, undefined, String(r.error))
    assert.equal(r.status, 0, r.stderr)
    return JSON.parse(r.stdout)
  }
  return { base, home, tmp, repo, write, run }
}

const skillFile = name => `---\nname: ${name}\ndescription: Skill ${name}.\n---\n# ${name}\n`

test('CLAUDE_CONFIG_DIR, CODEX_HOME and PI_CODING_AGENT_DIR redirect collectors and the TUI loader', t => {
  const fx = configFixture(t, 'custom')
  fx.write('alt-claude/settings.json', {
    model: 'opus-alt', permissions: { defaultMode: 'plan' },
    env: { MY_API_KEY: 'placeholder-value-for-audit' },
    hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo claude-alt' }] }] },
    enabledPlugins: { 'alt-off@m': false, 'alt-on@m': true },
    mcpServers: { 'claude-alt-server': { command: 'npx' } },
  })
  fx.write('alt-claude/settings.local.json', { hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'echo claude-local' }] }] } })
  fx.write('alt-claude/CLAUDE.md', '# custom claude\n')
  fx.write('alt-claude/skills/alt-cc/SKILL.md', skillFile('alt-cc'))
  fx.write('alt-claude/plugins/installed_plugins.json', { plugins: { 'alt-on@m': [{ version: '1.0.0' }] } })
  fx.write('alt-codex/config.toml', 'model = "gpt-alt"\n[projects."/no/such/alt-project"]\ntrust_level = "trusted"\n[mcp_servers.cx-alt-server]\ncommand = "npx"\n[plugins."cx-alt@m"]\nenabled = true\n')
  fx.write('alt-codex/hooks.json', { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo codex-alt' }] }] } })
  fx.write('alt-codex/AGENTS.md', '# custom codex\n')
  fx.write('alt-codex/skills/alt-cx/SKILL.md', skillFile('alt-cx'))
  fx.write('alt-codex/helper.sh', '#!/bin/sh\necho alt helper\n', 0o755)
  fx.write('alt-pi/settings.json', { defaultProvider: 'alt', defaultModel: 'alt-model', defaultThinkingLevel: 'high' })
  fx.write('alt-pi/AGENTS.md', '# custom pi\n')
  fx.write('alt-pi/mcp.json', { mcpServers: { 'pi-alt-server': { command: 'npx' } } })
  fx.write('alt-pi/extensions/alt-ext.ts', 'export default function alt() {}\n')
  fx.write('alt-pi/skills/alt-pi-skill/SKILL.md', skillFile('alt-pi-skill'))
  // Default home files must not be read while the overrides are set.
  fx.write('.claude/settings.json', { model: 'old-claude', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo old-claude' }] }] }, enabledPlugins: { 'old-off@m': false } })
  fx.write('.claude/CLAUDE.md', '# old claude\n')
  fx.write('.claude/skills/old-cc/SKILL.md', skillFile('old-cc'))
  fx.write('.codex/config.toml', '[mcp_servers.cx-old-server]\ncommand = "npx"\n')
  fx.write('.codex/hooks.json', { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo old-codex' }] }] } })
  fx.write('.codex/AGENTS.md', '# old codex\n')
  fx.write('.codex/skills/old-cx/SKILL.md', skillFile('old-cx'))
  fx.write('.pi/agent/settings.json', { defaultProvider: 'old', defaultModel: 'old-model' })
  fx.write('.pi/agent/AGENTS.md', '# old pi\n')
  fx.write('.pi/agent/mcp.json', { mcpServers: { 'pi-old-server': { command: 'npx' } } })
  fx.write('.pi/agent/extensions/old-ext.ts', 'export default function old() {}\n')
  fx.write('.pi/agent/skills/old-pi/SKILL.md', skillFile('old-pi'))

  const out = fx.run({ CLAUDE_CONFIG_DIR: '~/alt-claude', CODEX_HOME: '  ~/alt-codex  ', PI_CODING_AGENT_DIR: '~/alt-pi' })
  const hookFiles = out.hooks.rows.map(h => h.file)
  for (const file of ['~/alt-claude/settings.json', '~/alt-claude/settings.local.json', '~/alt-codex/hooks.json', '~/alt-codex/helper.sh', '~/alt-pi/extensions/alt-ext.ts']) {
    assert.ok(hookFiles.includes(file), file)
  }
  assert.ok(out.hooks.rows.some(h => h.what.includes('claude-alt')) && out.hooks.rows.some(h => h.what.includes('codex-alt')))
  assert.ok(!hookFiles.some(f => f.startsWith('~/.claude/') || f.startsWith('~/.codex/') || f.startsWith('~/.pi/agent/')))

  assert.deepEqual(out.skills.rows.map(r => [r.name, r.path]).sort(), [
    ['alt-cc', '~/alt-claude/skills/alt-cc'],
    ['alt-cx', '~/alt-codex/skills/alt-cx'],
    ['alt-pi-skill', '~/alt-pi/skills/alt-pi-skill'],
  ])
  assert.ok(out.unused.rows.some(r => r.kind === 'secret' && r.name === 'MY_API_KEY' && r.file === '~/alt-claude/settings.json'))
  assert.ok(out.unused.rows.some(r => r.kind === 'plugin' && r.name === 'alt-off@m'))
  assert.ok(out.unused.rows.some(r => r.kind === 'project' && r.name === '/no/such/alt-project'))

  for (const file of ['~/alt-claude/CLAUDE.md', '~/alt-codex/AGENTS.md', '~/alt-pi/AGENTS.md']) {
    assert.ok(out.here.instructions.some(i => i.scope === 'global' && i.path === file), file)
  }
  assert.ok(!out.here.instructions.some(i => ['~/.claude/CLAUDE.md', '~/.codex/AGENTS.md', '~/.pi/agent/AGENTS.md'].includes(i.path)))

  const pluginNames = out.plugins.rows.map(p => `${p.agent}:${p.name}`)
  for (const name of ['claude-code:alt-on', 'claude-code:alt-off', 'codex:cx-alt', 'pi:alt-ext.ts']) assert.ok(pluginNames.includes(name), name)
  assert.ok(!pluginNames.some(n => n.includes('old')))
  assert.ok(out.plugins.rows.find(p => p.agent === 'pi' && p.name === 'alt-ext.ts').path === '~/alt-pi/extensions/alt-ext.ts')

  assert.deepEqual(out.mcp.rows.map(r => [r.agent, r.name, r.file]).sort(), [
    ['claude-code', 'claude-alt-server', '~/alt-claude/settings.json'],
    ['codex', 'cx-alt-server', '~/alt-codex/config.toml'],
    ['pi', 'pi-alt-server', '~/alt-pi/mcp.json'],
  ].sort())

  const bloatPaths = out.bloat.rows.map(r => r.path)
  for (const file of ['~/alt-claude/CLAUDE.md', '~/alt-codex/AGENTS.md', '~/alt-pi/AGENTS.md']) assert.ok(bloatPaths.includes(file), file)
  assert.ok(!bloatPaths.includes('~/.claude/CLAUDE.md') && !bloatPaths.includes('~/.codex/AGENTS.md'))
  assert.ok(out.audit.rows.some(r => r.category === 'secret' && r.target === '~/alt-claude/settings.json' && r.summary.includes('MY_API_KEY')))

  const p1 = out.phase1
  assert.ok(p1.hooks.some(h => h.agent === 'claude-code' && h.file === '~/alt-claude/settings.json'))
  assert.ok(p1.hooks.some(h => h.agent === 'codex' && h.file === '~/alt-codex/hooks.json'))
  assert.ok(p1.hooks.some(h => h.agent === 'codex' && h.file === '~/alt-codex/helper.sh'))
  assert.ok(p1.plugins.some(p => p.agent === 'claude-code' && p.name === 'alt-on' && p.configFile === '~/alt-claude/settings.json'))
  assert.ok(p1.plugins.some(p => p.agent === 'codex' && p.name === 'cx-alt' && p.configFile === '~/alt-codex/config.toml'))
  assert.ok(p1.plugins.some(p => p.agent === 'pi' && p.name === 'alt-ext.ts' && p.configFile === '~/alt-pi/extensions/alt-ext.ts'))
  for (const file of ['~/alt-claude/settings.json', '~/alt-claude/settings.local.json', '~/alt-codex/config.toml', '~/alt-codex/hooks.json', '~/alt-claude/CLAUDE.md', '~/alt-codex/AGENTS.md', '~/alt-pi/AGENTS.md']) {
    assert.ok(p1.configFiles.some(f => f.scope === 'global' && f.path === file), file)
  }
  assert.ok(!p1.configFiles.some(f => ['~/.claude/settings.json', '~/.codex/config.toml', '~/.pi/agent/AGENTS.md'].includes(f.path)))
  assert.deepEqual(p1.secretKeys, [{ key: 'MY_API_KEY', file: '~/alt-claude/settings.json', scope: 'global' }])
  assert.ok(p1.skills.some(s => s.name === 'alt-cc' && s.linked['claude-code'] === true))
  assert.ok(p1.skills.some(s => s.name === 'alt-cx' && s.linked.codex === true))
  assert.ok(p1.skills.some(s => s.name === 'alt-pi-skill' && s.linked.pi === true))
  assert.ok(!p1.skills.some(s => s.name.startsWith('old-')))
  assert.equal(p1.codexConfigFile, '~/alt-codex/config.toml')
  assert.deepEqual(p1.deadProjects, ['/no/such/alt-project'])
  const setting = (tool, id) => p1.overview[tool].settings.global.rows.find(r => r.id === id)
  assert.equal(setting('claude-code', 'model').value, 'opus-alt')
  assert.equal(setting('codex', 'model').value, 'gpt-alt')
  assert.equal(setting('pi', 'provider').value, 'alt')
  assert.ok(p1.overview['claude-code'].caps.instructions.items.some(i => i.path === '~/alt-claude/CLAUDE.md'))
})

test('blank config root overrides fall back to home paths across collectors and the TUI loader', t => {
  const fx = configFixture(t, 'blank')
  fx.write('.claude/settings.json', {
    model: 'home-claude', env: { HOME_API_KEY: 'placeholder-value' },
    hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo home-claude' }] }] },
    enabledPlugins: { 'home-on@m': true }, mcpServers: { 'cc-home-server': { command: 'npx' } },
  })
  fx.write('.claude/CLAUDE.md', '# home claude\n')
  fx.write('.claude/skills/home-cc/SKILL.md', skillFile('home-cc'))
  fx.write('.codex/config.toml', 'model = "home-codex"\n[mcp_servers.cx-home-server]\ncommand = "npx"\n')
  fx.write('.codex/hooks.json', { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo home-codex' }] }] } })
  fx.write('.codex/AGENTS.md', '# home codex\n')
  fx.write('.codex/skills/home-cx/SKILL.md', skillFile('home-cx'))
  fx.write('.pi/agent/settings.json', { defaultProvider: 'home', defaultModel: 'home-pi' })
  fx.write('.pi/agent/AGENTS.md', '# home pi\n')
  fx.write('.pi/agent/mcp.json', { mcpServers: { 'pi-home-server': { command: 'npx' } } })
  fx.write('.pi/agent/extensions/home-ext.ts', 'export default function home() {}\n')
  fx.write('.pi/agent/skills/home-pi/SKILL.md', skillFile('home-pi'))

  const out = fx.run({ CLAUDE_CONFIG_DIR: '   ', CODEX_HOME: '\t', PI_CODING_AGENT_DIR: '' })
  const hookFiles = out.hooks.rows.map(h => h.file)
  for (const file of ['~/.claude/settings.json', '~/.codex/hooks.json', '~/.pi/agent/extensions/home-ext.ts']) assert.ok(hookFiles.includes(file), file)
  assert.deepEqual(out.skills.rows.map(r => r.name).sort(), ['home-cc', 'home-cx', 'home-pi'])
  for (const file of ['~/.claude/CLAUDE.md', '~/.codex/AGENTS.md', '~/.pi/agent/AGENTS.md']) {
    assert.ok(out.here.instructions.some(i => i.scope === 'global' && i.path === file), file)
  }
  assert.deepEqual(out.mcp.rows.map(r => [r.agent, r.name, r.file]).sort(), [
    ['claude-code', 'cc-home-server', '~/.claude/settings.json'],
    ['codex', 'cx-home-server', '~/.codex/config.toml'],
    ['pi', 'pi-home-server', '~/.pi/agent/mcp.json'],
  ].sort())
  assert.ok(out.plugins.rows.some(p => p.agent === 'pi' && p.name === 'home-ext.ts' && p.path === '~/.pi/agent/extensions/home-ext.ts'))
  assert.ok(out.audit.rows.some(r => r.category === 'secret' && r.target === '~/.claude/settings.json'))
  const p1 = out.phase1
  for (const file of ['~/.claude/settings.json', '~/.codex/config.toml', '~/.pi/agent/AGENTS.md', '~/.claude/CLAUDE.md', '~/.codex/AGENTS.md']) {
    assert.ok(p1.configFiles.some(f => f.scope === 'global' && f.path === file), file)
  }
  assert.deepEqual(p1.secretKeys, [{ key: 'HOME_API_KEY', file: '~/.claude/settings.json', scope: 'global' }])
  assert.ok(p1.skills.some(s => s.name === 'home-cc' && s.linked['claude-code'] === true))
  assert.ok(p1.skills.some(s => s.name === 'home-cx' && s.linked.codex === true))
  assert.ok(p1.skills.some(s => s.name === 'home-pi' && s.linked.pi === true))
  assert.equal(p1.overview['claude-code'].settings.global.rows.find(r => r.id === 'model').value, 'home-claude')
  assert.equal(p1.overview.codex.settings.global.rows.find(r => r.id === 'model').value, 'home-codex')
  assert.equal(p1.overview.pi.settings.global.rows.find(r => r.id === 'provider').value, 'home')
})

test('usage cache is keyed by resolved CLAUDE_CONFIG_DIR', t => {
  const fx = configFixture(t, 'usage-cache')
  const writeTranscript = (dir, skill) => {
    const line = JSON.stringify({ name: 'Skill', input: { skill } })
    fx.write(`${dir}/projects/session.jsonl`, `${line}\n${line}\n${skill === 'beta' ? line + '\n' : ''}`)
  }
  writeTranscript('profiles/a', 'alpha')
  writeTranscript('profiles/b', 'beta')
  const use = dir => {
    const script = `const { collectAll } = await import(${JSON.stringify(COLLECT)}); console.log(JSON.stringify(collectAll().usage))`
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: fx.repo, env: { HOME: fx.home, TMPDIR: fx.tmp, PATH: '/usr/bin:/bin', NO_COLOR: '1', CLAUDE_CONFIG_DIR: dir }, encoding: 'utf8', timeout: 20000,
    })
    assert.equal(r.error, undefined, String(r.error))
    assert.equal(r.status, 0, r.stderr)
    return JSON.parse(r.stdout)
  }
  assert.deepEqual(use('~/profiles/a'), { alpha: 2 })
  assert.deepEqual(use('~/profiles/b'), { beta: 3 })
  assert.deepEqual(use('~/profiles/a'), { alpha: 2 })
  assert.deepEqual(use('~/profiles/b'), { beta: 3 })
})

test('collectHere skips blocked credential files without reading them', t => {
  const fx = configFixture(t, 'blocked-here')
  const sentinel = 'COLLECTHERE_BLOCKED_SENTINEL'
  fx.write('alt-claude/.credentials.json', JSON.stringify({ apiKey: sentinel }), 0o000)
  fs.mkdirSync(path.join(fx.home, 'alt-claude'), { recursive: true })
  fs.symlinkSync('.credentials.json', path.join(fx.home, 'alt-claude/CLAUDE.md'))
  fx.write('store.json', JSON.stringify({ apiKey: sentinel }))
  fx.write('alt-pi/placeholder', '')
  fs.symlinkSync('../store.json', path.join(fx.home, 'alt-pi/models.json'))
  fs.symlinkSync('models.json', path.join(fx.home, 'alt-pi/AGENTS.md'))
  fx.write('projects/app/CLAUDE.md', 'Project instructions\n')
  const script = `const { collectHere } = await import(${JSON.stringify(MODULE)}); console.log(JSON.stringify(collectHere({ cwd: process.cwd() })))`
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: fx.repo,
    env: { HOME: fx.home, TMPDIR: fx.tmp, PATH: '/usr/bin:/bin', NO_COLOR: '1', CLAUDE_CONFIG_DIR: '~/alt-claude', PI_CODING_AGENT_DIR: '~/alt-pi' },
    encoding: 'utf8', timeout: 20000,
  })
  assert.equal(r.error, undefined, String(r.error))
  assert.equal(r.status, 0, r.stderr)
  const here = JSON.parse(r.stdout)
  assert.ok(here.instructions.some(i => i.path === '~/projects/app/CLAUDE.md'))
  assert.ok(!here.instructions.some(i => i.path === '~/alt-claude/CLAUDE.md' || i.path === '~/alt-pi/AGENTS.md'))
  assert.ok(!r.stdout.includes(sentinel))
})

function runDiff({ home, tmp, repo }, ...args) {
  const cli = fileURLToPath(new URL('../mamemop.mjs', import.meta.url))
  const env = { HOME: home, TMPDIR: tmp, PATH: '/usr/bin:/bin', NO_COLOR: '1' }
  const result = spawnSync(process.execPath, [cli, 'diff', ...args], { cwd: repo, env, encoding: 'utf8', timeout: 15000 })
  assert.ifError(result.error)
  return result
}

for (const args of [[], ['--json']]) {
  test(`${['diff', ...args].join(' ')} rejects a symlinked cache without writing through it`, t => {
    const fx = configFixture(t, 'diff-link')
    const target = path.join(fx.tmp, 'target')
    const snapshot = fx.write(path.join(target, 'snapshot.json'), 'untouched')
    fs.symlinkSync(target, path.join(fx.tmp, 'mamemop-cache'))
    const result = runDiff(fx, ...args)
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
    assert.equal(result.stderr, 'mamemop: Invalid snapshot directory\n')
    assert.deepEqual(fs.readdirSync(target), ['snapshot.json'])
    assert.equal(fs.readFileSync(snapshot, 'utf8'), 'untouched')
  })
}

test('diff initializes a snapshot and diff --save replaces it in a regular cache', t => {
  const fx = configFixture(t, 'diff-save')
  const file = path.join(fx.tmp, 'mamemop-cache', 'snapshot.json')
  const first = runDiff(fx)
  assert.equal(first.status, 0, first.stderr)
  assert.match(first.stdout, /first snapshot saved/)
  const original = fs.readFileSync(file, 'utf8')
  fx.write('.claude/skills/new-skill/SKILL.md', skillFile('new-skill'))
  const saved = runDiff(fx, '--save')
  assert.equal(saved.status, 0, saved.stderr)
  assert.match(saved.stdout, /saved as the new baseline/)
  assert.notEqual(fs.readFileSync(file, 'utf8'), original)
})
