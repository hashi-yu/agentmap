// The redaction gate against a mock HOME full of made-up secrets. Run: node --test test/redact.test.mjs
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { safeReadPreview, redactInline, isBlockedCredentialFile, stripAnsiControls, REDACTED } from '../src/redact.mjs'

const MIN = 6 // a leak is any 6 characters of a secret in a row
const secrets = []
let seed = 7
const secret = (prefix = '') => { // opaque unless given a prefix, so only structure or a name can give it away
  let s = ''
  while (s.length < 28) { seed = (seed * 48271) % 2147483647; s += 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789'[seed % 56] }
  secrets.push(s)
  return prefix + s
}
let checks = 0
function assertClean(text, where) {
  const flat = String(text).replace(/\s/g, '')
  for (const s of secrets) for (let i = 0; i + MIN <= s.length; i++) { checks++; assert.ok(!flat.includes(s.slice(i, i + MIN)), `secret #${secrets.indexOf(s)} leaked in ${where}`) }
  assert.ok(!/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(text), `control character in ${where}`)
}

const realHome = process.env.HOME
let home
before(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmap-redact-')); process.env.HOME = home })
after(() => { process.env.HOME = realHome; fs.rmSync(home, { recursive: true, force: true }); console.log(`${secrets.length} secrets, ${checks} leak checks`) })
function preview(rel, content, opts) {
  const file = path.join(home, rel)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
  const r = safeReadPreview('~/' + rel, opts)
  const text = r.lines.join('\n')
  assertClean(text, rel)
  return { ...r, text }
}

test('credential files are never opened', () => {
  for (const f of ['.claude/.credentials.json', '.codex/auth.json', '.pi/agent/auth.json', '.mytool/api-key.enc', '.env', '.env.local', '.netrc', '.npmrc', '.ssh/config', '.ssh/id_ed25519', '.aws/credentials', 'k.pem', 'secrets.toml', '.git-credentials']) {
    assert.ok(isBlockedCredentialFile('/x/' + f), f)
    const r = preview(f, `{"access_token": "${secret()}"}`)
    assert.equal(r.blocked, true, f)
  }
  for (const f of ['/x/settings.json', '/x/SKILL.md', '/x/config.toml', '/x/author.json', '/x/environment.md']) assert.ok(!isBlockedCredentialFile(f), f)
})

test('a link to a credential file is blocked too', () => {
  preview('.codex/auth.json', `{"token":"${secret()}"}`)
  fs.symlinkSync(path.join(home, '.codex/auth.json'), path.join(home, 'notes.md'))
  assert.equal(safeReadPreview('~/notes.md').blocked, true)
})

test('JSON: secret tables, secret names, and secrets inside strings', () => {
  const doc = {
    model: 'claude-opus-5-6',
    env: { OPENCODE_API_KEY: secret(), HARMLESS_NAME: secret(), PIN: 12345678 },
    openaiApiKey: secret(), githubToken: secret(), nested: [{ clientSecret: { value: secret() } }],
    mcpServers: { demo: { url: `https://user:${secret()}@api.example.com/v1?api_key=${secret()}`, headers: { 'X-Custom': secret() }, args: ['--api-key', secret(), '--port', '80'], http_headers: { A: secret() } } },
    permissions: { allow: [`Bash(DEPLOY_TOKEN=${secret()} ./deploy.sh)`] },
    pem: `-----BEGIN PRIVATE KEY-----\n${secret()}\n-----END PRIVATE KEY-----`,
    approved: { [secret('sk-ant-api03-')]: true },
    skillOverrides: { 'anthropic-skills:skill-creator': 'enabled' },
  }
  const r = preview('.claude/settings.json', JSON.stringify(doc))
  for (const keep of ['claude-opus-5-6', 'skill-creator', '"OPENCODE_API_KEY": "<REDACTED>"', 'api.example.com', './deploy.sh', '--port']) assert.ok(r.text.includes(keep), keep)
  assert.ok(!r.text.includes('12345678'))
  assert.ok(r.redactedCount >= 14)
  const focus = preview('.claude/settings.json', JSON.stringify(doc), { jsonFocusKey: 'env' })
  assert.ok(focus.text.includes('OPENCODE_API_KEY') && !focus.text.includes('claude-opus'))
})

test('JSON that does not parse shows key names only', () => {
  const r = preview('broken.json', `{ "env": { "PLAIN": "${secret()}" }, "list": ["${secret()}"], bare ${secret()}, // ${secret()}\n "open": "${secret()}`)
  assert.ok(r.text.includes('"PLAIN"'))
})

test('TOML: tables, inline tables, dotted keys, multi-line values', () => {
  const r = preview('.codex/config.toml', `model = "gpt-6"
api_token = "${secret()}"
tokens = [
  "${secret()}",
]
[mcp_servers.demo]
command = "npx"
args = ["--token", "${secret()}", "--api-key=${secret()}"]
env = { PLAIN = "${secret()}" }
env.OTHER = "${secret()}"
more = [
  "--password",
  "${secret()}",
]
[mcp_servers.demo.env]
PLAIN = "${secret()}"
# OLD = "${secret()}"
CERT = """
${secret()}
"""
[mcp_servers.demo.http_headers]
"X-Custom" = "${secret()}"
[servers]
one = { command = "x", http_headers = { A = "${secret()}" } }
[projects."/tmp/env"]
trust_level = "trusted"
`)
  for (const keep of ['model = "gpt-6"', 'command = "npx"', '[mcp_servers.demo.env]', 'trust_level = "trusted"']) assert.ok(r.text.includes(keep), keep)
})

test('scripts: assignments, flags, headers, key blocks, escape sequences', () => {
  const r = preview('hook.sh', `#!/bin/sh
export MY_TOKEN="${secret()}"
DB_PASSWORD='${secret()}' API_KEY=ab#,)${secret()} ./run --secret ${secret()} --verbose
curl -u me:${secret()} -H "X-Custom: ${secret()}" -H 'Authorization: token ${secret()}' https://${secret()}@example.com/?sig=${secret()}
OTHER_TOKEN=$MY_TOKEN
printf "\x1b[31m\x1b]52;c;${secret()}\x07"
-----BEGIN OPENSSH PRIVATE KEY-----
${secret()}
-----END OPENSSH PRIVATE KEY-----
echo done
`)
  for (const keep of ['--verbose', 'OTHER_TOKEN=$MY_TOKEN', 'echo done']) assert.ok(r.text.includes(keep), keep)
})

test('JavaScript and TypeScript literals', () => {
  preview('ext.ts', `const apiKey: string = "${secret()}"
const token = process.env.TOKEN ?? "${secret()}"
headers["X-Api-Key"] = \`${secret()}\`
fetch(u, { headers: { "X-Custom": "${secret()}" } })
const o = { headers: {
}, }
const args = ["--password", "${secret()}"]
const init = {
  headers: {
    "X-Custom": "${secret()}",
  },
}
`)
})

test('Markdown keeps its prose and loses token shapes', () => {
  const r = preview('.agents/skills/demo/SKILL.md', `---
name: skill-creator
description: Safe Japanese テスト説明 for API-key handling. keywords: one, two. author: someone
---
password: ${secret()}
${secret('sk-proj-')} ${secret('ghp_')} ${secret('xoxb-1111111111-')} ${secret('AIza')} ${secret('github_pat_')} ${secret('glpat-')}
Bearer ${secret()}
eyJhbGciOiJIUzI1NiJ9.${secret()}.${secret()}
`)
  assert.ok(r.text.includes('Safe Japanese テスト説明 for API-key handling. keywords: one, two. author: someone'))
})

test('redactInline covers commands, URLs and descriptions', () => {
  for (const s of [`API_KEY=${secret()} node hook.js`, `server --api-key ${secret()}`, `https://u:${secret()}@h/p?token=${secret()}`, `x "Authorization: Basic ${secret()}"`, `TOKEN="a"${secret()}`]) assertClean(redactInline(s), 'inline')
  assert.equal(redactInline('PreToolUse: /bin/sh ~/.claude/hook.sh --verbose'), 'PreToolUse: /bin/sh ~/.claude/hook.sh --verbose')
  assert.equal(redactInline(null), '')
  assert.equal(stripAnsiControls('\x1b[31mred\x1b[0m\x07 \u202eok'), 'red ok')
})

test('service lists: private links, headers, arguments, and one part of a big file', () => {
  const mcpServers = {
    web: { type: 'http', url: `https://mcp.example.com/s/${secret('aB3')}/mcp`, headers: { 'X-Custom': secret() } },
    login: { url: `https://me:${secret()}@mcp.example.com/${secret('aB3')}/mcp?key=${secret()}` },
    tool: { command: `run --token ${secret()}`, args: ['-y', 'server', '--api-key', secret(), `--token=${secret()}`], env: { PLAIN: secret() } },
  }
  for (const rel of ['projects/app/.mcp.json', 'projects/app/.claude/settings.local.json']) {
    const r = preview(rel, JSON.stringify({ mcpServers, env: { ANY: secret() }, permissions: { allow: [`Bash(API_KEY=${secret()} ./x)`] } }))
    for (const keep of ['"web"', 'mcp.example.com/s/', '"command"', '"PLAIN": "<REDACTED>"']) assert.ok(r.text.includes(keep), keep)
  }
  const doc = { note: secret(), oauthAccount: { emailAddress: secret() }, customApiKeyResponses: { approved: [secret()] }, padding: 'x'.repeat(400 * 1024), mcpServers }
  const part = preview('.claude.json', JSON.stringify(doc), { jsonFocusKey: 'mcpServers' })
  assert.ok(part.text.includes('"web"') && !/oauthAccount|note|padding/.test(part.text))
  assert.equal(preview('.claude.json', JSON.stringify({ note: secret() }), { jsonFocusKey: 'mcpServers' }).text, '{}')
  for (const s of Object.values(mcpServers)) assertClean(redactInline(s.url || s.command), 'service target')
  assert.equal(redactInline('https://github.com/a/b/commit/0123456789abcdef0123456789abcdef01234567'), 'https://github.com/a/b/commit/0123456789abcdef0123456789abcdef01234567')
})

test('a secret after a colon and other words is still found', () => {
  preview('skill.md', `description: Only for this app. API_KEY=${secret()}\nnote: use it with password=${secret()}\n`)
})

test('unreadable, binary, oversized and hostile files fail closed', () => {
  assert.equal(safeReadPreview('~/nope').ok, false)
  assert.equal(safeReadPreview('~').ok, false)
  assert.equal(safeReadPreview(null).ok, false)
  assert.equal(preview('bin.dat', Buffer.concat([Buffer.alloc(9000, 65), Buffer.from([0]), Buffer.from(secret())])).blocked, true)
  assert.equal(preview('long.txt', 'x'.repeat(300 * 1024) + secret()).blocked, true)
  const pad = 'a\n'.repeat(131050) // the 256 KB limit falls inside the token
  assert.equal(preview('cut.txt', pad + secret('sk-ant-')).truncated, true)
  const start = performance.now()
  for (const unit of ['a', '"', 'a.b-', 'x="', 'key: ', '--key ', 'env:{', '?a=']) preview('slow.txt', unit.repeat(Math.floor(250000 / unit.length)))
  assert.ok(performance.now() - start < 3000, 'pathological lines must not hang the screen')
  assert.equal(REDACTED, '<REDACTED>')
})

test('sync-instructions: @file includes are synced, real divergence is still flagged', async () => {
  const { planFix } = await import('../src/mutate.mjs')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmap-sync-'))
  try {
    const makeProject = (name, claude, agents) => {
      const homeDir = path.join(root, name + '-home')
      const cwd = path.join(root, name)
      fs.mkdirSync(homeDir, { recursive: true })
      fs.mkdirSync(cwd, { recursive: true })
      if (claude !== null) fs.writeFileSync(path.join(cwd, 'CLAUDE.md'), claude)
      if (agents !== null) fs.writeFileSync(path.join(cwd, 'AGENTS.md'), agents)
      return { homeDir, cwd }
    }
    const syncRows = opts => planFix({ ...opts, kinds: ['sync-instructions'] }).rows

    for (const [name, claude, agents] of [
      ['at-agents', '@AGENTS.md\n', '# Agents\nUse small steps.\n'],
      ['at-dot-agents', '@./AGENTS.md', '# Agents\nUse small steps.\n'],
    ]) {
      assert.deepEqual(syncRows(makeProject(name, claude, agents)), [], name)
    }

    const diverged = syncRows(makeProject('diverged', '# Claude\nBe brief.\n', '# Agents\nUse small steps.\n'))
    assert.equal(diverged.length, 1, 'diverged pair is reported')
    assert.equal(diverged[0].blocked, 'files differ — merge manually')

    const mixed = syncRows(makeProject('mixed', '@AGENTS.md\n\n# Extra rules\n', '# Agents\nUse small steps.\n'))
    assert.equal(mixed.length, 1, 'include plus extra content is still diverged')

    const wrongTarget = syncRows(makeProject('wrong-target', '@OTHER.md\n', '# Agents\nUse small steps.\n'))
    assert.equal(wrongTarget.length, 1, 'include of another file is still diverged')

    const unreadableRef = syncRows(makeProject('trailing-slash', '@AGENTS.md/\n', '# Agents\nUse small steps.\n'))
    assert.equal(unreadableRef.length, 1, 'a reference that cannot be opened is still diverged')

    const viaSymlink = makeProject('symlink-dotdot', '@alias/../AGENTS.md\n', 'shared\n')
    fs.mkdirSync(path.join(viaSymlink.cwd, 'elsewhere', 'child'), { recursive: true })
    fs.writeFileSync(path.join(viaSymlink.cwd, 'elsewhere', 'AGENTS.md'), 'different\n')
    fs.symlinkSync('elsewhere/child', path.join(viaSymlink.cwd, 'alias'))
    assert.equal(syncRows(viaSymlink).length, 1, 'a reference through a symlink to another file is still diverged')

    const throughAlias = makeProject('symlink-same', '@alias/AGENTS.md\n', 'shared\n')
    fs.symlinkSync('.', path.join(throughAlias.cwd, 'alias'))
    assert.deepEqual(syncRows(throughAlias), [], 'a reference reaching the same file through a symlink is synced')

    assert.equal(syncRows(makeProject('reverse-only', '# Claude\nBe brief.\n', '@CLAUDE.md\n')).length, 1, 'a reverse include alone is still diverged')

    const missingWithReverse = makeProject('missing-with-reverse', '@absent\n', '@CLAUDE.md\n')
    assert.equal(syncRows(missingWithReverse).length, 1, 'a reverse include does not hide a missing forward reference')

    const otherWithReverse = makeProject('other-with-reverse', '@other.md\n', '@CLAUDE.md\n')
    fs.writeFileSync(path.join(otherWithReverse.cwd, 'other.md'), 'different\n')
    assert.equal(syncRows(otherWithReverse).length, 1, 'a reverse include does not hide a wrong forward reference')

    const spacedRef = makeProject('spaced-ref', '@ AGENTS.md\n', 'shared\n')
    fs.writeFileSync(path.join(spacedRef.cwd, ' AGENTS.md'), 'different\n')
    assert.equal(syncRows(spacedRef).length, 1, 'whitespace after @ is not an include')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
