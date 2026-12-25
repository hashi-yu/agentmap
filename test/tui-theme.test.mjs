// What the TUI draws with: colours, frames, bars, dots and the bean. Run: npm test
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { THEMES, isTheme, nextTheme, themeFile, readTheme, saveTheme, startTheme, createTheme, renderMascot, isUtf8, uncolored, BOLD, DIM, PLAIN } from '../src/tui-theme.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const COLOR = /\x1b\[(?:[\d;]*;)?(?:3\d|4\d|9\d|10[0-7])(?:;[\d;]*)?m/, BACKGROUND = /\x1b\[(?:[\d;]*;)?(?:4[0-8]|10[0-7])(?:;[\d;]*)?m/
const bare = s => s.replace(/\x1b\[[\d;]*m/g, '')
const AMBIGUOUS = /[─━│┃╭╮╰╯├┤┏┓┗┛┣┫═║╔╗╚╝╠╣●▲△◇○·★☆■□•▼▀▄█]/u // U+254C to U+254F, ► › ▸ ✿ and ASCII are one cell everywhere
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
/** Everything a theme can draw but the bean, as one string. */
const everything = theme => [...theme.frame({ x: 0, y: 0, w: 40, h: 5, title: 'A', count: '1 of 2' }), ...theme.frame({ x: 0, y: 0, w: 40, h: 5, title: 'A', attention: true }), ...theme.frame({ x: 0, y: 0, w: 40, h: 5, joint: 2 }), theme.rule(0, 0, 40)].map(p => p.s + p.t)
  .concat(theme.brand, theme.cursor, theme.say('Hello.'), theme.bar(0.5, 20, { dot: 'linked' }), theme.pair('a', 'b', 4), theme.bar(0.5, 20), theme.bar(0.5, 20, { heavy: true }), ...['on', 'attention', 'leftover', 'linked', 'off', 'secret', 'quiet'].map(theme.dot)).join('')
const MOODS = ['secret', 'attention', 'tidy'], beans = opts => MOODS.flatMap(m => renderMascot(m, opts).rows).join('')

test('the palette is the one of the logo, with plain colours where there are only 16', () => {
  const { ink } = createTheme()
  assert.deepEqual(ink, { green: '\x1b[38;5;113m', gold: '\x1b[38;5;215m', wood: '\x1b[38;5;173m', line: '\x1b[38;5;180m', coral: '\x1b[38;5;210m', none: '\x1b[39m' })
  assert.deepEqual(createTheme({ depth: 4 }).ink, { green: '\x1b[32m', gold: '\x1b[33m', wood: '\x1b[33m', line: '\x1b[39m', coral: '\x1b[31m', none: '\x1b[39m' })
  assert.equal(createTheme().brand, `${BOLD}${ink.green}mame${ink.none}mop${PLAIN}`)
})

test('no background colour anywhere, and without colour no colour code at all', () => {
  for (const name of THEMES) for (const depth of [4, 8, 24]) {
    const all = everything(createTheme({ name, depth, measure }))
    assert.match(all, COLOR)
    assert.doesNotMatch(all, BACKGROUND)
  }
  for (const name of THEMES) for (const utf8 of [true, false]) {
    const theme = createTheme({ name, color: false, utf8, measure })
    assert.doesNotMatch(everything(theme), COLOR)
    assert.doesNotMatch(beans({ color: false, ascii: !utf8 }), /\x1b/)
    assert.ok(Object.values(theme.ink).every(code => code === ''))
  }
  const source = file => fs.readFileSync(`${ROOT}/src/${file}`, 'utf8')
  for (const file of ['tui.mjs', 'tui-copy.mjs', 'tui-preview.mjs']) assert.doesNotMatch(source(file), /48;[25]|x1b\[4[0-8]m/, file)
  assert.equal(source('tui-theme.mjs').split('// ── The bean and its mop ──')[0].match(/48;5|x1b\[4[0-8]m/), null)
})

// What each theme draws: corners, joints, wall, rule on one cell, rule while the width is unknown or two.
const FRAMES = { bean: ['╭╮╰╯', '├┤', '│', '─', '╌'], retro: ['╔╗╚╝', '╠╣', '║', '═', '='], pastel: ['╭╮╰╯', '├┤', '╎', '╌', '╌'], toy: ['┏┓┗┛', '┣┫', '┃', '━', '╍'] }

test('frames keep their corners and walls in place in every theme, one or two cells wide', () => {
  assert.deepEqual(Object.keys(FRAMES), THEMES)
  for (const [name, [corners, joints, wall, solid, safe]] of Object.entries(FRAMES)) for (const [cols, rows] of SIZES) for (const [told, wide] of [[1, 1], [2, 1], [2, 2]]) {
    const theme = createTheme({ name, measure }), split = cols >= 110 ? 60 : cols
    const boxes = [{ x: 0, y: 2, w: split === cols ? cols : split - 1, h: rows - 4, title: 'Skills', count: '3 of 36', joint: 6 }, ...(split === cols ? [] : [{ x: split, y: 2, w: cols - split, h: rows - 4, title: 'Read' }])]
    const grid = draw([theme.rule(0, 0, cols, told), ...boxes.flatMap(b => theme.frame({ ...b, ambiguous: told }))], cols, rows, wide)
    const line = `[${solid}${safe}]`, where = `${name}, ${cols}x${rows}, told ${told}, drawn ${wide}`
    assert.equal(grid[0].join(''), (told === 1 ? solid : safe).repeat(cols), where)
    for (const { x, y, w, h, title, count } of boxes) {
      const end = x + w - told, bottom = y + h - 1
      assert.equal(grid[y][x] + grid[y][end] + grid[bottom][x] + grid[bottom][end], corners, where)
      for (let r = y + 1; r < bottom; r++) if (r !== 6 || x) assert.equal(grid[r][x] + grid[r][end], wall + wall, `${where}, row ${r}`)
      const top = grid[y].slice(x, x + w).join('')
      assert.match(top, new RegExp(`^${corners[0]}${line}? ${title} ${line}+${corners[1]} ?$`), where) // the line has no hole
      if (count) assert.match(grid[bottom].slice(x, x + w).join(''), new RegExp(`^${corners[2]}${line}+ ${count} ${line}+${corners[3]} ?$`), where)
    }
    assert.match(grid[6].slice(0, boxes[0].w).join(''), new RegExp(`^${joints[0]}${line}+${joints[1]} ?$`), where)
  }
})

test('outside UTF-8 everything is ASCII, and frames end on the last cell', () => {
  for (const name of THEMES) assert.match(bare(everything(createTheme({ name, utf8: false }))) + beans({ ascii: true }), /^[\x20-\x7e]+$/, name)
  const theme = createTheme({ utf8: false })
  const grid = draw(theme.frame({ x: 0, y: 0, w: 20, h: 3, title: 'Skills' }), 20, 3, 1).map(r => r.join(''))
  assert.deepEqual(grid, ['+- Skills ---------+', '|                  |', '+------------------+'])
  assert.deepEqual([{}, { LANG: 'en_US.UTF-8' }, { LANG: 'C.utf8' }, { LANG: 'C' }, { LANG: 'en_US.UTF-8', LC_ALL: 'POSIX' }].map(isUtf8), [true, true, true, false, false])
})

test('attention is gold, everything else quiet, and titles stand out', () => {
  const { frame, ink } = createTheme(), of = more => frame({ x: 0, y: 0, w: 30, h: 3, title: 'T', ...more })
  assert.ok(of({}).filter(p => p.t !== ' T ').every(p => p.s === DIM + ink.line))
  assert.ok(of({ attention: true }).every(p => p.s.startsWith(ink.gold)))
  assert.equal(of({}).find(p => p.t === ' T ').s, ink.green + BOLD)
})

test('bars fit their room at both widths, and never vanish', () => {
  for (const [name, [on, off]] of Object.entries({ bean: '●○', retro: '★☆', pastel: '•·', toy: '■□' })) for (const room of [2, 9, 40, 61]) for (const share of [0, 0.001, 0.5, 1]) {
    const bar = createTheme({ name, measure }).bar(share, room), text = bare(bar), full = text.split(on).length - 1
    assert.ok(measure(bar) <= room && full >= 1 && new RegExp(`^${on}+${off}*$`).test(text), `${name}: ${text}`)
    assert.equal(text.length, Math.floor(room / 2)) // all bars of a page are equally long
  }
  const theme = createTheme({ measure })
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

test('in every theme the marks differ, green is only for what is confirmed and coral only for secrets', () => {
  const STATES = ['on', 'attention', 'leftover', 'linked', 'off', 'secret', 'quiet']
  for (const name of THEMES) for (const depth of [4, 8]) {
    const theme = createTheme({ name, depth, measure }), { ink } = theme, has = code => STATES.filter(s => theme.dot(s).includes(code))
    assert.deepEqual([has(ink.green), has(ink.coral)], [['on'], ['secret']], name)
    assert.equal(ink.coral, depth === 8 ? '\x1b[38;5;210m' : '\x1b[31m', name) // danger looks the same everywhere
    assert.equal(Object.values(ink).filter(code => code === ink.coral).length, 1, name)
    for (const state of ['linked', 'off', 'quiet']) assert.doesNotMatch(theme.dot(state), COLOR, name)
    assert.equal(new Set(STATES.map(s => bare(theme.dot(s)))).size, STATES.length, name) // told apart without colour too
    assert.ok(!theme.bar(0.5, 20, { dot: 'linked' }).includes(ink.green) && theme.bar(0.5, 20, { dot: 'on' }).startsWith(ink.green), name)
    assert.ok(STATES.every(s => measure(theme.dot(s)) <= 2) && measure(theme.cursor) === 1, name)
    assert.equal(uncolored(everything(theme)).match(COLOR), null, name) // nothing is left to fill the selected row
  }
  const looks = THEMES.map(name => createTheme({ name, measure }))
  for (const of of [t => t.cursor + t.dot('on'), t => t.bar(0.5, 20), t => JSON.stringify(t.frame({ x: 0, y: 0, w: 20, h: 3 })), t => JSON.stringify(t.ink)]) assert.equal(new Set(looks.map(of)).size, 4)
})

test('only the 4 names are themes, and t goes round them', () => {
  assert.deepEqual(THEMES, ['bean', 'retro', 'pastel', 'toy'])
  for (const name of [...Object.getOwnPropertyNames(Object.prototype), '', 'Bean', 'bean ', null, undefined, true, ['bean'], {}]) {
    assert.equal(isTheme(name), false, String(name))
    assert.equal(createTheme({ name }).cursor, '>')
  }
  assert.deepEqual(THEMES.map(nextTheme), ['retro', 'pastel', 'toy', 'bean'])
})

function sandbox(use) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mamemop-theme-'))
  try { use(dir, path.join(dir, 'config/mamemop/theme')) } finally { fs.chmodSync(dir, 0o755); fs.rmSync(dir, { recursive: true, force: true }) }
}
const tree = dir => fs.readdirSync(dir, { recursive: true }).sort()

test('the theme file is under XDG_CONFIG_HOME only when that is absolute', () => {
  assert.equal(themeFile({ XDG_CONFIG_HOME: '/x/y' }), '/x/y/mamemop/theme')
  for (const env of [{}, { XDG_CONFIG_HOME: '' }, { XDG_CONFIG_HOME: 'x/y' }, { XDG_CONFIG_HOME: '~/.config' }]) assert.equal(themeFile(env), path.join(os.homedir(), '.config/mamemop/theme'))
})

test('--theme wins over MAMEMOP_THEME, that over the saved theme, that over bean, and nothing is written', () => sandbox((dir, file) => {
  const XDG_CONFIG_HOME = path.join(dir, 'config')
  assert.equal(startTheme(undefined, { XDG_CONFIG_HOME }), 'bean')
  assert.equal(startTheme('toy', { XDG_CONFIG_HOME, MAMEMOP_THEME: 'pastel' }), 'toy')
  assert.deepEqual(tree(dir), [])
  assert.equal(saveTheme('retro', file), true)
  const all = tree(dir), { mtimeMs } = fs.statSync(file)
  assert.equal(startTheme(undefined, { XDG_CONFIG_HOME }), 'retro')
  assert.equal(startTheme(undefined, { XDG_CONFIG_HOME, MAMEMOP_THEME: '' }), 'retro')
  assert.equal(startTheme(undefined, { XDG_CONFIG_HOME, MAMEMOP_THEME: 'pastel' }), 'pastel')
  for (const MAMEMOP_THEME of ['nope', 'constructor', 'toString']) assert.equal(startTheme(undefined, { XDG_CONFIG_HOME, MAMEMOP_THEME }), 'bean')
  assert.deepEqual([tree(dir), fs.statSync(file).mtimeMs, fs.readFileSync(file, 'utf8')], [all, mtimeMs, 'retro\n'])
}))

test('saving keeps one name and nothing else, and what cannot be read is no theme', () => sandbox((dir, file) => {
  assert.equal(readTheme(file), null)
  for (const name of ['pastel', 'toy']) { assert.equal(saveTheme(name, file), true); assert.equal(fs.readFileSync(file, 'utf8'), name + '\n'); assert.equal(readTheme(file), name) }
  assert.deepEqual(tree(dir), ['config', 'config/mamemop', 'config/mamemop/theme'])
  for (const name of ['nope', 'toString', '', undefined]) assert.equal(saveTheme(name, file), false)
  assert.equal(readTheme(file), 'toy')
  for (const bad of ['', 'nope', 'constructor\n', 'bean\nretro\n', Buffer.from([0xff, 0, 0xfe]), 'x'.repeat(1e5)]) { fs.writeFileSync(file, bad); assert.equal(readTheme(file), null) }
  assert.ok(saveTheme('bean', file) && fs.readFileSync(file, 'utf8') === 'bean\n') // and the next t repairs it
}))

test('where nothing can be saved, saving fails without a word and touches nothing else', () => sandbox((dir, file) => {
  const folder = path.dirname(file), other = path.join(dir, 'other')
  fs.mkdirSync(folder, { recursive: true }); fs.writeFileSync(other, 'mine\n')
  const refused = () => { assert.equal(saveTheme('toy', file), false); assert.equal(fs.readFileSync(other, 'utf8'), 'mine\n') }
  fs.symlinkSync(other, file); refused(); assert.equal(readTheme(file), null); fs.unlinkSync(file) // a link to some other file
  fs.symlinkSync(path.join(dir, 'gone'), file); refused(); assert.equal(readTheme(file), null); assert.ok(!fs.existsSync(path.join(dir, 'gone'))); fs.unlinkSync(file)
  fs.mkdirSync(file); refused(); assert.equal(readTheme(file), null); fs.rmdirSync(file)
  assert.equal(spawnSync('/usr/bin/mkfifo', [file]).status, 0); refused(); assert.equal(readTheme(file), null); fs.unlinkSync(file) // and does not wait for the pipe
  fs.writeFileSync(file, 'retro\n', { mode: 0o000 }); refused(); assert.equal(readTheme(file), null); fs.unlinkSync(file)
  fs.chmodSync(folder, 0o555); refused(); fs.chmodSync(folder, 0o755)
  assert.equal(saveTheme('toy', path.join(other, 'mamemop/theme')), false) // a file where a folder should be
  fs.symlinkSync(path.join(dir, 'gone'), path.join(dir, 'broken')); assert.equal(saveTheme('toy', path.join(dir, 'broken/mamemop/theme')), false)
}))

test('a selected row loses its colours and nothing else', () => {
  const { ink } = createTheme()
  assert.equal(uncolored(`${DIM}${ink.gold}a${ink.none}${PLAIN}\x1b[31mb\x1b[7m`), `${DIM}a${PLAIN}b\x1b[7m`)
})

test('the bean has 3 moods, and its words never touch it', () => {
  const says = { secret: 'Found a key sitting out in the open.', attention: '1 little spot worth a quick sweep.', tidy: 'All tidy on this Mac.' }, seen = new Set()
  for (const [mood, say] of Object.entries(says)) for (const [opts, height, widths] of [[{ ambiguous: 1 }, 8, [1]], [{ ambiguous: 2 }, 8, [1, 2]], [{ color: false }, 3, [1, 2]], [{ ascii: true }, 3, [1, 2]]]) {
    const bean = renderMascot(mood, opts)
    assert.equal(bean.say, say)
    assert.equal(bean.rows.length, height)
    seen.add(bean.rows.join('\n'))
    if (height === 3) assert.match(bean.rows.join(''), /^[\x20-\x7e]+$/)
    if (opts.ambiguous === 2) assert.match(bean.rows.map(bare).join(''), /^ +$/) // blanks are one cell in every terminal
    for (const wide of widths) for (const [cols, rows] of SIZES) {
      const grid = draw(bean.rows.flatMap((t, row) => [{ row, x: 2, t }, { row, x: 3 + bean.width, t: say }]), cols, rows, wide)
      bean.rows.forEach((_, r) => { assert.equal(grid[r].slice(3 + bean.width).join('').trim(), say); assert.equal(grid[r][2 + bean.width], ' ') })
    }
  }
  assert.equal(seen.size, 9)
  assert.equal(renderMascot('secret', { n: 2 }).say, 'Found 2 keys sitting out in the open.')
  assert.equal(renderMascot('attention', { n: 6 }).say, '6 little spots worth a quick sweep.')
})

/** The pixels a terminal would show for rows of half blocks: colour numbers, or null where its own background is. */
function pixels(rows) {
  return rows.flatMap(row => {
    let ink = null, fill = null
    const up = [], down = []
    for (const [, code, ch] of row.matchAll(/\x1b\[([\d;]*)m|([\s\S])/g)) {
      if (code != null) for (const [c, n] of code.matchAll(/[34]8;5;(\d+)|39|49/g)) { if (c[0] === '3') ink = n ? +n : null; else fill = n ? +n : null }
      else { up.push({ '▀': ink, '█': ink }[ch] ?? fill); down.push({ '▄': ink, '█': ink }[ch] ?? fill) }
    }
    assert.deepEqual([ink, fill], [null, null], 'a row ends in the colours of the terminal')
    return [up, down]
  })
}

test('the bean is the one of the logo, pixel by pixel, and see-through around it', () => {
  const svg = fs.readFileSync(`${ROOT}/assets/logo-dark.svg`, 'utf8'), body = pixels(renderMascot('attention').rows)
  assert.deepEqual([body.length, ...new Set(body.map(r => r.length))], [16, 18])
  for (const hex of ['#8bd450', '#d4ffb8', '#14301a', '#ff9aa2', '#c98b4b', '#ffb454', '#ffffff', '#aebccd']) assert.ok(svg.includes(hex), hex)
  assert.deepEqual(new Set(body.flat()), new Set([null, 113, 193, 22, 217, 173, 215, 255, 251])) // the same 8 colours, and nothing behind them
  assert.deepEqual(body[8].map(c => c ?? 0), [...Array(5).fill(113), 22, 22, ...Array(7).fill(113), 0, 0, 0, 0]) // the arm that holds the mop
  const face = mood => { const p = pixels(renderMascot(mood).rows); return p.flatMap((r, y) => r.flatMap((c, x) => c === 22 ? [[x, y]] : [])) }
  assert.deepEqual(face('secret'), [[3, 6], [7, 6], [3, 7], [7, 7], [5, 8]])
  assert.deepEqual(face('attention'), [[4, 6], [7, 6], [5, 8], [6, 8]])
  assert.deepEqual(face('tidy'), [[3, 6], [4, 6], [6, 6], [7, 6], [5, 8]])
  assert.deepEqual(MOODS.map(m => pixels(renderMascot(m).rows).flat().filter(c => c === 87).length), [2, 0, 0]) // only a worried bean sweats
  assert.deepEqual([[1, 2], [0, 3], [2, 3], [1, 4]].map(([x, y]) => pixels(renderMascot('tidy').rows)[y][x]), [193, 193, 193, 193])
  assert.doesNotMatch(beans({ depth: 4 }), /[34]8;5/)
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
