// The live preview's parser, on made-up files. Run: npm test
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { safeReadPreview, redactInline } from '../src/redact.mjs'
import { findScript, isMarkdown, outline, parseMarkdown, parseScript, parseSections, rankOf } from '../src/tui-preview.mjs'

const parse = (text, more) => parseMarkdown({ lines: text.split('\n'), ...more })

test('headings carry their line and length, and skip settings and code blocks', () => {
  const { description, headings, body } = parse('---\nname: x\ndescription: "Does x."\n# a comment\n---\n# One #\ntext\n\n```sh\n# not a heading\n```\n## Two\nmore\n#hashtag\n####### seven')
  assert.equal(description, 'Does x.')
  assert.deepEqual(headings.map(h => [h.level, h.text, h.line, h.count, h.open]), [[1, 'One', 6, 6, false], [2, 'Two', 12, 4, false]])
  assert.deepEqual(body.map(l => l.text), ['One', 'text', '', '# not a heading', 'Two', 'more', '#hashtag', '####### seven'])
  assert.deepEqual(body.filter(l => l.code).map(l => l.text), ['# not a heading'])
})

test('a description can be a block on the lines below its name', () => {
  for (const mark of ['>', '|', '>-', '']) assert.equal(parse(`---\ndescription: ${mark}\n  one\n  two\nname: x\n---\n`).description, 'one two')
  assert.equal(parse('---\nname: x\n---\nBody.').description, '')
})

test('files without the expected parts do not break it', () => {
  for (const text of ['', 'just text', '---', '---\nnever: closed', '```\n# never closed']) {
    const got = parse(text)
    assert.deepEqual([got.description, got.headings], ['', []], text)
  }
  assert.deepEqual(parseMarkdown({ lines: [] }), { description: '', headings: [], body: [] })
  assert.equal(parse('~~~\n```\n# in code\n~~~\n# Out').headings.length, 1)
})

test('when the file was cut off, only its last heading has an open end', () => {
  assert.deepEqual(parse('# A\n\n# B\ntext', { truncated: true }).headings.map(h => [h.count, h.open]), [[2, false], [2, true]])
})

test('a real file goes through the gate: secrets stay hidden in every part, and the cut is known', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mamemop-preview-'))
  try {
    const secret = n => `${n}Zq81LmX0vTt5Rb7Nc2Wd9Ke4Hs6Jy3P`, file = path.join(dir, 'SKILL.md')
    fs.writeFileSync(file, `---\ndescription: Use API_KEY=${secret('a')}\n---\n# Title password: ${secret('b')}\ntoken: ${secret('c')}\n\`\`\`\nexport MY_SECRET=${secret('d')}\n\`\`\`\n${'line\n'.repeat(500)}api_key=${secret('e')}\n# Late\n`)
    const p = safeReadPreview(file, { maxLines: 400 }), parsed = parseMarkdown(p), all = JSON.stringify(parsed)
    for (const n of 'abcde') assert.ok(!all.includes(secret(n).slice(0, 6)), n)
    assert.equal(p.truncated, true)
    assert.equal(p.lines.length, 400)
    assert.deepEqual(parsed.headings.map(h => [h.line, h.count, h.open]), [[4, 397, true]])
    assert.match(parsed.description, /API_KEY=<REDACTED>/)
    for (const l of p.lines) assert.equal(redactInline(l), l) // the screen cleans it once more, which must change nothing
  } finally { fs.rmSync(dir, { recursive: true }) }
})

test('rank counts what is bigger, share is a part of the whole', () => {
  assert.deepEqual(rankOf(30, [50, 30, 20]), { rank: 2, of: 3, share: 0.3 })
  assert.deepEqual(rankOf(5, [5, 5]), { rank: 1, of: 2, share: 0.5 })
  assert.deepEqual(rankOf(0, [0]), { rank: 1, of: 1, share: 0 })
  assert.deepEqual(['a/SKILL.md', 'x.json', 'md'].map(isMarkdown), [true, false, false])
})

// ---- settings files, hooks and scripts: always through the gate, as on the screen ----
const inFolder = fn => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mamemop-outline-')); try { return fn((name, text) => { const file = path.join(dir, name); fs.writeFileSync(file, text); return file }) } finally { fs.rmSync(dir, { recursive: true }) } }
const gate = (file, more) => safeReadPreview(file, { maxLines: Infinity, ...more })
const brief = list => list.map(e => [e.name, e.line, e.count, e.open])
const secret = n => `${n}Zq81LmX0vTt5Rb7Nc2Wd9Ke4Hs6Jy3P`
function noSecrets(value, labels) {
  const all = JSON.stringify(value)
  for (const n of labels) for (let i = 0; i + 6 <= secret(n).length; i++) assert.ok(!all.includes(secret(n).slice(i, i + 6)), `${n}: ${all}`)
}

test('JSON settings: every section with its line and number of entries, and never a value', () => inFolder(write => {
  const file = write('settings.json', JSON.stringify({ model: 'opus', env: { API_KEY: secret('a'), PLAIN: secret('b') }, hooks: { Stop: [{ hooks: [1, 2, 3] }] }, list: [1, { a: 2, b: 3 }, [4]], empty: {}, none: [], apiKeyHelper: `echo ${secret('c')}` }))
  const { groups, singles } = parseSections(gate(file))
  assert.deepEqual(brief(groups), [['env', 3, 2, false], ['hooks', 7, 1, false], ['list', 18, 3, false], ['empty', 28, 0, false], ['none', 29, 0, false]])
  assert.deepEqual(singles.map(e => e.name), ['model', 'apiKeyHelper'])
  const o = outline(file, gate(file))
  assert.deepEqual([o.kind, o.items.map(i => i.text), o.code, o.body], ['sections', ['env', 'hooks', 'list', 'empty', 'none'], [], []])
  assert.doesNotMatch(JSON.stringify(o), /REDACTED|opus|echo/)
  noSecrets(o, 'abc')
}))

test('one part of a JSON file: what is inside it, and nothing of the rest', () => inFolder(write => {
  const file = write('all.json', JSON.stringify({ history: { chat: 1 }, mcpServers: { web: { url: 'x', headers: { A: 'b' } }, tool: { command: 'y' } } })), focus = 'mcpServers'
  assert.deepEqual(brief(parseSections(gate(file, { jsonFocusKey: focus }), { focus }).groups), [['web', 3, 2, false], ['tool', 9, 1, false]])
  assert.deepEqual(brief(parseSections(gate(file), { focus }).groups).map(e => e[0]), ['web', 'tool'])
  assert.deepEqual(parseSections(gate(file, { jsonFocusKey: 'nothing' }), { focus: 'nothing' }), { groups: [], singles: [] })
}))

test('JSON with comments, broken JSON and files without sections do not break it', () => inFolder(write => {
  const file = write('x.jsonc', `// see: "x": ${secret('a')}\n{\n  // "old": 1\n  "mcp": { "a": 1, // hi: there\n "b": {"c": "${secret('b')}"} }, /* x */\n  "theme": "dark" // t\n, "z": [1,2],\n}\n`)
  const got = parseSections(gate(file))
  assert.deepEqual([brief(got.groups), got.singles.map(e => e.name)], [[['mcp', 4, 2, false], ['z', 7, 2, false]], ['theme']])
  noSecrets(got, 'ab')
  for (const text of ['', '{}', '[]', '[1, {"a": 2}]', '"x"', '}}}', '{"a"', '{"a": {"b": [', 'null', '{{{:::']) assert.doesNotThrow(() => parseSections(gate(write('y.json', text))), text)
  assert.deepEqual(parseSections(gate(write('z.json', '[1, {"a": 2}]'))), { groups: [], singles: [] })
}))

test('TOML settings: tables count once under their first name, and text that looks like a table does not', () => inFolder(write => {
  const file = write('config.toml', `model = "gpt"\napi_token = "${secret('a')}"\ntui.theme = "x"\n[mcp_servers.local]\ncommand = "run --token ${secret('b')}"\nargs = [\n  "[fake]",\n  "--api-key",\n  "${secret('c')}",\n]\n[mcp_servers.local.env]\nPLAIN = "${secret('d')}"\n`
    + `[mcp_servers.remote]\nurl = "https://u:${secret('e')}@example.com"\nnote = """\n[not.a.table]\nq = 1\n"""\n[projects."/a/b.c"] # one\ntrust = "1"\n[projects.'/d']\n[[rules]]\na = 1\nb = 2\n[[rules]]\na = 1\n[features]\nx = true\ny = false\n`)
  const o = outline(file, gate(file))
  assert.deepEqual(o.items.map(i => [i.text, i.line, i.count]), [['tui', 3, 1], ['mcp_servers', 4, 2], ['projects', 19, 2], ['rules', 22, 2], ['features', 27, 2]])
  assert.deepEqual(o.singles, ['model', 'api_token'])
  noSecrets(o, 'abcde')
  for (const text of ['', '[', '[]', '= 1', '"""', 'a = """\n[b]\n', '[a]\n[a]\n']) assert.doesNotThrow(() => parseSections(gate(write('y.toml', text)), { toml: true }), text)
}))

test('a settings file that was cut off says so in its last section only', () => inFolder(write => {
  const long = gate(write('long.json', JSON.stringify({ a: { x: 1 }, b: Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`k${i}`, i])) })), { maxLines: 100 })
  assert.equal(long.truncated, true)
  assert.deepEqual(brief(parseSections(long).groups), [['a', 2, 1, false], ['b', 5, 95, true]])
  const huge = gate(write('huge.json', `{"a": {"b": 1},\n"token": {"c": "${secret('a')}",\n${'"n": 1,\n'.repeat(60000)}`)) // over the read limit, and never closed
  const got = parseSections(huge)
  assert.deepEqual([huge.truncated, brief(got.groups)[0], got.groups[1].open], [true, ['a', 1, 1, false], true])
  noSecrets(got, 'a')
  const toml = gate(write('long.toml', `[a]\nx = 1\n[b]\n${Array.from({ length: 300 }, (_, i) => `k${i} = 1`).join('\n')}`), { maxLines: 100 })
  assert.deepEqual(brief(parseSections(toml, toml.truncated ? { toml: true } : {}).groups), [['a', 1, 1, false], ['b', 3, 97, true]])
}))

test('a script: the remark it opens with, its functions by name, and its first lines, all redacted', () => inFolder(write => {
  const file = write('run.sh', `#!/bin/sh\n# Tells the app.\n# password: ${secret('a')}\n\nset -e\nexport API_KEY=${secret('b')}\nsay() {\n  curl -H "Authorization: Bearer ${secret('c')}" x\n}\nfunction later {\n  :\n}\nsay --token ${secret('d')}\n`)
  const { about, functions, code } = parseScript(gate(file))
  assert.match(about, /^Tells the app\. password: <REDACTED>$/)
  assert.deepEqual(brief(functions), [['say', 7, 3, false], ['later', 10, 5, false]])
  assert.deepEqual(code.slice(0, 2).map(l => l.line), [5, 6])
  noSecrets([about, functions, code], 'abcd')
  const names = text => parseScript({ lines: text.split('\n') }).functions.map(f => f.name)
  assert.deepEqual(names(`export async function one(a = "${secret('a')}") {}\nconst two = async (x) => {}\nconst no = 3\nclass Three {}\n  function inner() {}`), ['one', 'two', 'Three'])
  assert.deepEqual(names('def four(x):\n  def inner(): pass'), ['four'])
  assert.deepEqual(parseScript({ lines: [] }), { about: '', functions: [], code: [] })
  assert.equal(parseScript({ lines: ['a() {', 'x'], truncated: true }).functions[0].open, true)
}))

test('the script of a hook is looked up in redacted settings, and never guessed', () => inFolder(write => {
  const hook = (...commands) => gate(write('s.json', JSON.stringify({ env: { A: secret('a') }, hooks: { Stop: [{ hooks: commands.map(command => ({ type: 'command', command })) }] } })), { jsonFocusKey: 'hooks' })
  assert.equal(findScript(hook(`API_KEY=${secret('a')} sh ~/hooks/x.sh --token ${secret('b')}`), 'Stop', 'x.sh'), '~/hooks/x.sh')
  assert.equal(findScript(hook('node "$HOME/my hooks/x.sh"'), 'Stop', 'x.sh'), '$HOME/my hooks/x.sh')
  assert.equal(findScript(hook('~/a/x.sh', '~/a/x.sh'), 'Stop', 'x.sh'), '~/a/x.sh')
  for (const [commands, event] of [[['~/a/x.sh', '~/b/x.sh'], 'Stop'], [['x.sh'], 'Stop'], [['~/a/x.sh'], 'SessionStart'], [['~/a/not-x.sh'], 'Stop']]) assert.equal(findScript(hook(...commands), event, 'x.sh'), null, commands.join())
  assert.equal(findScript({ lines: ['not json'] }, 'Stop', 'x.sh'), null)
}))

test('a file of an unknown kind has no outline, and a withheld one gives nothing away', () => inFolder(write => {
  assert.equal(outline('key.enc', { lines: ['x'] }), null)
  const p = gate(write('auth.json', JSON.stringify({ token: secret('a') })))
  assert.equal(p.blocked, true)
  noSecrets(outline('auth.json', p), 'a')
}))
