// What the TUI draws with: colours, frames, bars, dots and the bean. Run: npm test
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createTheme, renderMascot, isUtf8, uncolored, BOLD, DIM, PLAIN } from '../src/tui-theme.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const COLOR = /\x1b\[(?:[\d;]*;)?(?:3\d|4\d|9\d|10[0-7])(?:;[\d;]*)?m/, BACKGROUND = /\x1b\[(?:[\d;]*;)?(?:4[0-8]|10[0-7])(?:;[\d;]*)?m/
const bare = s => s.replace(/\x1b\[[\d;]*m/g, '')
const AMBIGUOUS = /[─━│╭╮╰╯├┤●▲△◇○·▀▄█]/u // U+254C, quarter blocks and ASCII are one cell everywhere
const cellsOf = (ch, wide) => AMBIGUOUS.test(ch) ? wide : 1
const measure = s => [...bare(s)].reduce((n, ch) => n + cellsOf(ch, 2), 0)
const SIZES = [[80, 24], [110, 30], [160, 45]]

/** Draws pieces the way a terminal does: a wide character that loses one half is gone. Fails when anything leaves the screen. */
function draw(pieces, cols, rows, wide) {
  const grid = Array.from({ length: rows }, () => Array(cols).fill(' '))
  for (const { row, x, t } of pieces) {
    let c = x
    for (const ch of bare(t)) {
      const w = cellsOf(ch, wide)
      assert.ok(row >= 0 && row < rows && c >= 0 && c + w <= cols, `"${ch}" at row ${row}, cell ${c} of ${cols}`)
      if (grid[row][c] === '' && c) grid[row][c - 1] = ' '
      if (grid[row][c + w] === '') grid[row][c + w] = ' '
      grid[row][c] = ch
      if (w === 2) grid[row][c + 1] = ''
      c += w
    }
  }
  return grid
}
/** Everything a theme can draw, as one string. */
const everything = (theme, opts) => [...theme.frame({ x: 0, y: 0, w: 40, h: 5, title: 'A', count: '1 of 2' }), ...theme.frame({ x: 0, y: 0, w: 40, h: 5, title: 'A', attention: true }), ...theme.frame({ x: 0, y: 0, w: 40, h: 5, joint: 2 }), theme.rule(0, 0, 40)].map(p => p.s + p.t)
  .concat(theme.brand, theme.pair('a', 'b', 4), theme.bar(0.5, 20), theme.bar(0.5, 20, { heavy: true }), ...['on', 'attention', 'leftover', 'linked', 'off', 'secret', 'quiet'].map(theme.dot), ...['secret', 'attention', 'tidy'].flatMap(m => renderMascot(m, opts).rows)).join('')

test('the palette is the one of the logo, with plain colours where there are only 16', () => {
  const { ink } = createTheme()
  assert.deepEqual(ink, { green: '\x1b[38;5;113m', gold: '\x1b[38;5;215m', wood: '\x1b[38;5;173m', coral: '\x1b[38;5;210m', none: '\x1b[39m' })
  assert.deepEqual(createTheme({ depth: 4 }).ink, { green: '\x1b[32m', gold: '\x1b[33m', wood: '\x1b[33m', coral: '\x1b[31m', none: '\x1b[39m' })
  assert.equal(createTheme().brand, `${BOLD}${ink.green}mame${ink.none}mop${PLAIN}`)
})

test('no background colour anywhere, and without colour no colour code at all', () => {
  for (const depth of [4, 8, 24]) {
    const all = everything(createTheme({ depth, measure }), { depth })
    assert.match(all, COLOR)
    assert.doesNotMatch(all, BACKGROUND)
  }
  for (const utf8 of [true, false]) {
    const theme = createTheme({ color: false, utf8, measure })
    assert.doesNotMatch(everything(theme, { color: false, ascii: !utf8 }), COLOR)
    assert.ok(Object.values(theme.ink).every(code => code === ''))
  }
  for (const file of ['tui.mjs', 'tui-theme.mjs', 'tui-copy.mjs']) assert.doesNotMatch(fs.readFileSync(`${ROOT}/src/${file}`, 'utf8'), /48;[25]|x1b\[4[0-8]m/, file)
})

test('frames keep their corners and walls in place, one or two cells wide', () => {
  for (const [cols, rows] of SIZES) for (const [told, wide] of [[1, 1], [2, 1], [2, 2]]) {
    const theme = createTheme({ measure }), split = cols >= 110 ? 60 : cols
    const boxes = [{ x: 0, y: 2, w: split === cols ? cols : split - 1, h: rows - 4, title: 'Skills', count: '3 of 36', joint: 6 }, ...(split === cols ? [] : [{ x: split, y: 2, w: cols - split, h: rows - 4, title: 'Read' }])]
    const grid = draw([theme.rule(0, 0, cols, told), ...boxes.flatMap(b => theme.frame({ ...b, ambiguous: told }))], cols, rows, wide)
    const where = `${cols}x${rows}, told ${told}, drawn ${wide}`
    assert.equal(grid[0].join(''), (told === 1 ? '─' : '╌').repeat(cols), where)
    for (const { x, y, w, h, title, count } of boxes) {
      const end = x + w - told, bottom = y + h - 1
      assert.equal(grid[y][x] + grid[y][end] + grid[bottom][x] + grid[bottom][end], '╭╮╰╯', where)
      for (let r = y + 1; r < bottom; r++) if (r !== 6 || x) assert.equal(grid[r][x] + grid[r][end], '││', `${where}, row ${r}`)
      const top = grid[y].slice(x, x + w).join('')
      assert.match(top, new RegExp(`^╭[─╌]? ${title} [─╌]+╮ ?$`), where) // the line has no hole
      if (count) assert.match(grid[bottom].slice(x, x + w).join(''), new RegExp(`^╰[─╌]+ ${count} [─╌]+╯ ?$`), where)
    }
    assert.match(grid[6].slice(0, boxes[0].w).join(''), /^├[─╌]+┤ ?$/, where)
  }
})

test('outside UTF-8 everything is ASCII, and frames end on the last cell', () => {
  const theme = createTheme({ utf8: false })
  assert.match(bare(everything(theme, { ascii: true })), /^[\x20-\x7e]+$/)
  const grid = draw(theme.frame({ x: 0, y: 0, w: 20, h: 3, title: 'Skills' }), 20, 3, 1).map(r => r.join(''))
  assert.deepEqual(grid, ['+- Skills ---------+', '|                  |', '+------------------+'])
  assert.deepEqual([{}, { LANG: 'en_US.UTF-8' }, { LANG: 'C.utf8' }, { LANG: 'C' }, { LANG: 'en_US.UTF-8', LC_ALL: 'POSIX' }].map(isUtf8), [true, true, true, false, false])
})

test('attention is gold, everything else quiet, and titles stand out', () => {
  const { frame, ink } = createTheme(), of = more => frame({ x: 0, y: 0, w: 30, h: 3, title: 'T', ...more })
  assert.ok(of({}).filter(p => p.t !== ' T ').every(p => p.s === DIM))
  assert.ok(of({ attention: true }).every(p => p.s.startsWith(ink.gold)))
  assert.equal(of({}).find(p => p.t === ' T ').s, ink.green + BOLD)
})

test('bars fit their room at both widths, and never vanish', () => {
  const theme = createTheme({ measure })
  for (const room of [2, 9, 40, 61]) for (const share of [0, 0.001, 0.5, 1]) {
    const bar = theme.bar(share, room), text = bare(bar), full = text.split('━').length - 1
    assert.ok(measure(bar) <= room && full >= 1 && /^━+─*$/.test(text), text)
    assert.equal(text.length, Math.floor(room / 2)) // all bars of a page are equally long
  }
  assert.equal(theme.bar(1, 1), '')
  for (const opts of [{ color: false }, { utf8: false }]) assert.equal(bare(createTheme({ ...opts, measure }).bar(0.5, 6)), '===---')
  assert.ok(theme.bar(1, 8).startsWith(theme.ink.green) && theme.bar(1, 8, { heavy: true }).startsWith(theme.ink.gold))
})

test('only what is confirmed is green, and only secrets are coral', () => {
  const { dot, ink } = createTheme()
  assert.equal(dot('on'), `${ink.green}●${ink.none}`)
  assert.equal(dot('secret'), `${ink.coral}!${ink.none}`)
  assert.equal(dot('leftover'), `${ink.wood}△${ink.none}`)
  for (const state of ['linked', 'off', 'quiet']) assert.doesNotMatch(dot(state), COLOR)
  const plain = createTheme({ utf8: false, color: false })
  assert.deepEqual(['on', 'attention', 'leftover', 'linked', 'off', 'secret', 'quiet'].map(s => bare(plain.dot(s))), ['*', '^', '-', '~', 'o', '!', '.'])
})

test('a selected row loses its colours and nothing else', () => {
  const { ink } = createTheme()
  assert.equal(uncolored(`${DIM}${ink.gold}a${ink.none}${PLAIN}\x1b[31mb\x1b[7m`), `${DIM}a${PLAIN}b\x1b[7m`)
})

test('the bean has 3 moods, and its words never touch it', () => {
  const says = { secret: 'Found a key sitting out in the open.', attention: '1 little spot worth a quick sweep.', tidy: 'All tidy on this Mac.' }, seen = new Set()
  for (const [mood, say] of Object.entries(says)) for (const [opts, height] of [[{}, 4], [{ color: false }, 3], [{ ascii: true }, 3]]) {
    const bean = renderMascot(mood, opts)
    assert.equal(bean.say, say)
    assert.equal(bean.rows.length, height)
    seen.add(bean.rows.join('\n'))
    if (height === 3) assert.match(bean.rows.join(''), /^[\x20-\x7e]+$/)
    assert.doesNotMatch(bean.rows.map(bare).join(''), AMBIGUOUS)
    for (const wide of [1, 2]) for (const [cols, rows] of SIZES) {
      const grid = draw(bean.rows.flatMap((t, row) => [{ row, x: 2, t }, { row, x: 2 + bean.width, t: say }]), cols, rows, wide)
      bean.rows.forEach((_, r) => { assert.equal(grid[r].slice(2 + bean.width).join('').trim(), say); assert.equal(grid[r][1 + bean.width], ' ') })
    }
  }
  assert.equal(seen.size, 6)
  assert.equal(renderMascot('secret', { n: 2 }).say, 'Found 2 keys sitting out in the open.')
  assert.equal(renderMascot('attention', { n: 6 }).say, '6 little spots worth a quick sweep.')
})

test('the package holds the theme, and no tests', () => {
  const r = spawnSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: ROOT, encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  const files = JSON.parse(r.stdout)[0].files.map(f => f.path)
  assert.ok(files.includes('src/tui-theme.mjs'), files.join())
  assert.deepEqual(files.filter(f => !/^(?:src\/[\w-]+\.mjs|mamemop\.mjs|package\.json|README\.md|LICENSE)$/.test(f)), [])
  const { bin, files: listed, dependencies } = JSON.parse(fs.readFileSync(`${ROOT}/package.json`, 'utf8'))
  assert.deepEqual([bin, listed, dependencies], [{ mamemop: 'mamemop.mjs' }, ['mamemop.mjs', 'src/', 'README.md', 'LICENSE'], undefined])
})
