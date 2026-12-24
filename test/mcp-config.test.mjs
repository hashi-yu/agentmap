// Malformed MCP config fixtures: a bad JSON file is reported by mcp, audit and status. Run: node --test test/mcp-config.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const cli = fileURLToPath(new URL('../agentmap.mjs', import.meta.url))

function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmap-mcp-config-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const project = path.join(root, 'work')
  fs.mkdirSync(project)
  const env = {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    TMPDIR: root,
    TMP: root,
    TEMP: root,
    APPDATA: root,
    LOCALAPPDATA: root,
    NO_COLOR: '1',
  }
  const runIn = (cwd, ...args) => spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: 'utf8', timeout: 60000 })
  const run = (...args) => runIn(project, ...args)
  const write = (rel, text) => {
    const file = path.join(root, rel)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, text)
  }
  return { root, project, run, runIn, write }
}

test('a malformed project .mcp.json is reported by audit, status and mcp, without echoing its contents', t => {
  const { project, run } = sandbox(t)
  const sentinel = 'MCP_SENTINEL_VALUE_7f3a'
  fs.writeFileSync(path.join(project, '.mcp.json'), `{"mcpServers":{"demo":{"command":"echo","args":["${sentinel}"]},}}`)
  for (const command of ['audit', 'status', 'mcp']) {
    const r = run(command)
    assert.equal(r.status, 0, `${command} exited ${r.status}: ${r.stderr}`)
    assert.match(r.stdout, /malformed JSON in .*\.mcp\.json/, `${command} did not report the malformed project .mcp.json`)
    assert.ok(!r.stdout.includes('all checks passed'), `${command} still says all checks passed`)
    assert.ok(!r.stdout.includes('all clear'), `${command} still says all clear`)
    assert.ok(!r.stdout.includes('nothing to flag'), `${command} still says nothing to flag`)
    assert.ok(!r.stdout.includes(sentinel) && !r.stderr.includes(sentinel), `${command} echoed the malformed file contents`)
  }
})

test('malformed ~/.claude.json and ~/.cursor/mcp.json are reported; valid configs list their servers and stay clean', t => {
  const { run, write } = sandbox(t)
  write('.cursor/mcp.json', '{"mcpServers":{"cursor-demo":{"url":"https://example.test/mcp"},}}')
  const cursor = run('audit')
  assert.equal(cursor.status, 0, cursor.stderr)
  assert.ok(cursor.stdout.includes('malformed JSON in ~/.cursor/mcp.json'), cursor.stdout)
  assert.match(cursor.stdout, /1 bad/)

  write('.claude.json', '{"mcpServers":{"claude-demo":{"command":"npx","args":["demo"]},}}')
  const both = run('status')
  assert.equal(both.status, 0, both.stderr)
  assert.ok(both.stdout.includes('malformed JSON in ~/.claude.json'), both.stdout)
  assert.ok(both.stdout.includes('malformed JSON in ~/.cursor/mcp.json'), both.stdout)
  assert.match(both.stdout, /2 bad/)

  write('.cursor/mcp.json', '{"mcpServers":{"cursor-demo":{"url":"https://example.test/mcp"}}}')
  write('.claude.json', '{"mcpServers":{"claude-demo":{"command":"npx","args":["demo"]}}}')
  const listed = run('mcp', '--all')
  assert.equal(listed.status, 0, listed.stderr)
  assert.ok(listed.stdout.includes('claude-demo'), listed.stdout)
  assert.ok(listed.stdout.includes('cursor-demo'), listed.stdout)
  assert.ok(!listed.stdout.includes('malformed JSON'), listed.stdout)
  const clean = run('audit')
  assert.equal(clean.status, 0, clean.stderr)
  assert.ok(!clean.stdout.includes('malformed JSON'), clean.stdout)
})

test('a valid project .mcp.json still lists its servers', t => {
  const { project, run } = sandbox(t)
  fs.writeFileSync(path.join(project, '.mcp.json'), '{"mcpServers":{"project-demo":{"command":"node","args":["demo"]}}}')
  const mcp = run('mcp', '--all')
  assert.equal(mcp.status, 0, mcp.stderr)
  assert.ok(mcp.stdout.includes('project-demo'), mcp.stdout)
  assert.ok(!mcp.stdout.includes('malformed JSON'), mcp.stdout)
})

test('a malformed .mcp.json at the git repo root is reported from a subdirectory', t => {
  const { project, runIn } = sandbox(t)
  const init = spawnSync('git', ['init', '-q', project], { encoding: 'utf8' })
  if (init.status !== 0) return t.skip('git is not available')
  fs.writeFileSync(path.join(project, '.mcp.json'), '{"mcpServers":{"demo":{},}}')
  const sub = path.join(project, 'sub')
  fs.mkdirSync(sub)
  for (const command of ['audit', 'mcp']) {
    const r = runIn(sub, command)
    assert.equal(r.status, 0, `${command} exited ${r.status}: ${r.stderr}`)
    assert.match(r.stdout, /malformed JSON in .*\.mcp\.json/, `${command} did not report the repo-root .mcp.json from a subdirectory`)
  }
})
