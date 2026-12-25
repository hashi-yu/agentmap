// The live preview's parser, on made-up files. Run: npm test
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { safeReadPreview, redactInline } from '../src/redact.mjs'
import { isMarkdown, parseMarkdown, rankOf } from '../src/tui-preview.mjs'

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
