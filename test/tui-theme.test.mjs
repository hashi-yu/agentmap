// What the TUI draws with: 4 themes (bean, retro, pastel, toy), colours, frames, bars, dots, the bean, and opt-in config persistence. Run: npm test
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  THEMES, THEME_IDS, DEFAULT_THEME, isTheme, nextTheme,
  themeConfigPath, readSavedTheme, saveTheme, resolveTheme,
  createTheme, renderMascot, isUtf8, uncolored, BOLD, DIM, PLAIN,
} from '../src/tui-theme.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const COLOR = /\x1b\[(?:[\d;]*;)?(?:3\d|4\d|9\d|10[0-7])(?:;[\d;]*)?m/, BACKGROUND = /\x1b\[(?:[\d;]*;)?(?:4[0-8]|10[0-7])(?:;[\d;]*)?m/
const bare = s => s.replace(/\x1b\[[\d;]*m/g, '')
const AMBIGUOUS = /[─━│╭╮╰╯├┤═║╔╗╚╝╠╣┌┐└┘┄┊●▲△◇○·★☆◆■□▀▄█]/u // U+254C (╌), ▸, ›, ►, ▪, ▫, ✧, ◦ and ASCII are one cell everywhere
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
  .concat(theme.brand, theme.cursor, theme.pair('a', 'b', 4), theme.bar(0.5, 20), theme.bar(0.5, 20, { heavy: true }), ...['on', 'attention', 'leftover', 'linked', 'off', 'secret', 'quiet'].map(theme.dot)).join('')
const MOODS = ['secret', 'attention', 'tidy'], beans = opts => MOODS.flatMap(m => renderMascot(m, opts).rows).join('')

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mamemop-theme-'))
  try { return fn(dir) } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

test('4 theme presets exist, cycle in order, and reject Object.prototype keys', () => {
  assert.deepEqual(THEME_IDS, ['bean', 'retro', 'pastel', 'toy'])
  assert.equal(DEFAULT_THEME, 'bean')
  for (const id of THEME_IDS) assert.equal(isTheme(id), true, id)
  for (const bad of ['toString', 'constructor', 'valueOf', 'hasOwnProperty', '__proto__', '', 'BEAN', 'dark', null, undefined, 42]) {
    assert.equal(isTheme(bad), false, String(bad))
  }
  assert.deepEqual(THEME_IDS.map(nextTheme), ['retro', 'pastel', 'toy', 'bean'])
  assert.equal(nextTheme('toString'), 'retro')
  assert.equal(createTheme({ name: 'constructor' }).name, 'bean')
})

test('the bean palette is the one of the logo, with plain colours where there are only 16', () => {
  const { ink } = createTheme()
  assert.deepEqual(ink, { green: '\x1b[38;5;113m', gold: '\x1b[38;5;215m', wood: '\x1b[38;5;173m', coral: '\x1b[38;5;210m', none: '\x1b[39m' })
  assert.deepEqual(createTheme({ depth: 4 }).ink, { green: '\x1b[32m', gold: '\x1b[33m', wood: '\x1b[33m', coral: '\x1b[31m', none: '\x1b[39m' })
  assert.equal(createTheme().brand, `${BOLD}${ink.green}mame${ink.none}mop${PLAIN}`)
})

test('no background colour anywhere across all 4 themes, and without colour no colour code at all', () => {
  for (const name of THEME_IDS) {
    for (const depth of [4, 8, 24]) {
      const all = everything(createTheme({ name, depth, measure }))
      assert.match(all, COLOR, `${name} depth=${depth}`)
      assert.doesNotMatch(all, BACKGROUND, `${name} depth=${depth}`)
    }
    for (const utf8 of [true, false]) {
      const theme = createTheme({ name, color: false, utf8, measure })
      assert.doesNotMatch(everything(theme), COLOR, `${name} utf8=${utf8}`)
      assert.doesNotMatch(beans({ color: false, ascii: !utf8, theme: name }), /\x1b/, `${name} utf8=${utf8}`)
      assert.ok(Object.values(theme.ink).every(code => code === ''), name)
      assert.equal(theme.border, DIM, name)
    }
  }
  const source = file => fs.readFileSync(`${ROOT}/src/${file}`, 'utf8')
  for (const file of ['tui.mjs', 'tui-copy.mjs', 'tui-preview.mjs']) assert.doesNotMatch(source(file), /48;[25]|x1b\[4[0-8]m/, file)
  assert.equal(source('tui-theme.mjs').split('// ── The bean and its mop ──')[0].match(/48;5|x1b\[4[0-8]m/), null)
})

test('frames keep their corners and walls in place at both widths for all 4 themes', () => {
  const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  for (const name of THEME_IDS) {
    const lines = THEMES[name].lines
    for (const [cols, rows] of SIZES) for (const [told, wide] of [[1, 1], [2, 1], [2, 2]]) {
      const theme = createTheme({ name, measure }), split = cols >= 110 ? 60 : cols
      const boxes = [{ x: 0, y: 2, w: split === cols ? cols : split - 1, h: rows - 4, title: 'Skills', count: '3 of 36', joint: 6 }, ...(split === cols ? [] : [{ x: split, y: 2, w: cols - split, h: rows - 4, title: 'Read' }])]
      const grid = draw([theme.rule(0, 0, cols, told), ...boxes.flatMap(b => theme.frame({ ...b, ambiguous: told }))], cols, rows, wide)
      const where = `${name} ${cols}x${rows}, told ${told}, drawn ${wide}`
      const dash = told === 1 ? lines.solid : lines.safe
      assert.equal(grid[0].join(''), dash.repeat(cols), where)
      for (const { x, y, w, h, title, count } of boxes) {
        const end = x + w - told, bottom = y + h - 1
        assert.equal(grid[y][x] + grid[y][end] + grid[bottom][x] + grid[bottom][end], lines.corners, where)
        for (let r = y + 1; r < bottom; r++) if (r !== 6 || x) assert.equal(grid[r][x] + grid[r][end], lines.wall + lines.wall, `${where}, row ${r}`)
        const top = grid[y].slice(x, x + w).join('')
        const fill = `[${esc(lines.solid + lines.safe)}]`
        assert.match(top, new RegExp(`^${esc(lines.corners[0])}${fill}? ${title} ${fill}+${esc(lines.corners[1])} ?$`), where)
        if (count) assert.match(grid[bottom].slice(x, x + w).join(''), new RegExp(`^${esc(lines.corners[2])}${fill}+ ${count} ${fill}+${esc(lines.corners[3])} ?$`), where)
      }
      const fill = `[${esc(lines.solid + lines.safe)}]`
      assert.match(grid[6].slice(0, boxes[0].w).join(''), new RegExp(`^${esc(lines.joints[0])}${fill}+${esc(lines.joints[1])} ?$`), where)
    }
  }
})

test('outside UTF-8 everything is ASCII across all 4 themes, and frames end on the last cell', () => {
  for (const name of THEME_IDS) {
    const theme = createTheme({ name, utf8: false })
    assert.match(bare(everything(theme)) + beans({ ascii: true, theme: name }), /^[\x20-\x7e]+$/, name)
    assert.equal(theme.cursor, '>', name)
    const grid = draw(theme.frame({ x: 0, y: 0, w: 20, h: 3, title: 'Skills' }), 20, 3, 1).map(r => r.join(''))
    assert.deepEqual(grid, ['+- Skills ---------+', '|                  |', '+------------------+'], name)
  }
  assert.deepEqual([{}, { LANG: 'en_US.UTF-8' }, { LANG: 'C.utf8' }, { LANG: 'C' }, { LANG: 'en_US.UTF-8', LC_ALL: 'POSIX' }].map(isUtf8), [true, true, true, false, false])
})

test('attention is gold, normal borders stay distinct from danger/attention, and titles stand out in all 4 themes', () => {
  for (const name of THEME_IDS) {
    const { frame, ink, border } = createTheme({ name }), of = more => frame({ x: 0, y: 0, w: 30, h: 3, title: 'T', ...more })
    assert.ok(of({}).filter(p => p.t !== ' T ').every(p => p.s === border), name)
    assert.notEqual(border, ink.coral, name)
    assert.notEqual(border, ink.gold, name)
    assert.ok(of({ attention: true }).every(p => p.s.startsWith(ink.gold)), name)
    assert.equal(of({}).find(p => p.t === ' T ').s, ink.green + BOLD, name)
    // In 16-colour mode, normal borders drop to DIM so they never collide with attention gold.
    const t16 = createTheme({ name, depth: 4 })
    assert.equal(t16.border, DIM, name)
  }
})

test('bars fit their room at both widths and never vanish across all 4 themes', () => {
  for (const name of THEME_IDS) {
    const theme = createTheme({ name, measure }), [on, off] = THEMES[name].bar, [aOn, aOff] = THEMES[name].asciiBar
    const step = Math.max(measure(on), measure(off))
    for (const room of [2, 9, 40, 61]) for (const share of [0, 0.001, 0.5, 1]) {
      const bar = theme.bar(share, room), text = bare(bar), full = text.split(on).length - 1
      assert.ok(measure(bar) <= room && full >= 1 && new RegExp(`^${on.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}+${off.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}*$`).test(text), `${name}: ${text}`)
      assert.equal([...text].length, Math.floor(room / step), name)
    }
    if (step === 2) assert.equal(theme.bar(1, 1), '', name)
    for (const opts of [{ color: false }, { utf8: false }]) {
      assert.equal(bare(createTheme({ name, ...opts, measure }).bar(0.5, 6)), aOn.repeat(3) + aOff.repeat(3), name)
    }
    assert.ok(theme.bar(1, 8).startsWith(theme.ink.green) && theme.bar(1, 8, { heavy: true }).startsWith(theme.ink.gold), name)
  }
})

test('only what is confirmed is green, only secrets are coral, and cursors are always 1 cell wide', () => {
  for (const name of THEME_IDS) {
    const theme = createTheme({ name }), { dot, ink, cursor } = theme, dots = THEMES[name].dots
    assert.equal(cellsOf(cursor, 1), 1, name)
    assert.equal(cellsOf(cursor, 2), 1, name)
    assert.equal(dot('on'), `${ink.green}${dots.on[0]}${ink.none}`, name)
    assert.equal(dot('secret'), `${ink.coral}${dots.secret[0]}${ink.none}`, name)
    assert.equal(dot('attention'), `${ink.gold}${dots.attention[0]}${ink.none}`, name)
    assert.equal(dot('leftover'), `${ink.wood}${dots.leftover[0]}${ink.none}`, name)
    for (const state of ['linked', 'off', 'quiet']) assert.doesNotMatch(dot(state), COLOR, `${name}:${state}`)
    const plain = createTheme({ name, utf8: false, color: false })
    assert.deepEqual(['on', 'attention', 'leftover', 'linked', 'off', 'secret', 'quiet'].map(s => bare(plain.dot(s))), ['*', '^', '-', '~', 'o', '!', '.'], name)
  }
})

test('a selected row loses its colours and nothing else', () => {
  const { ink } = createTheme()
  assert.equal(uncolored(`${DIM}${ink.gold}a${ink.none}${PLAIN}\x1b[31mb\x1b[92mc\x1b[7m`), `${DIM}a${PLAIN}bc\x1b[7m`)
})

test('the bean has 3 moods, retro adds a playful prompt, and its words never touch it', () => {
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
  assert.equal(renderMascot('tidy', { theme: 'retro' }).say, '▸ All tidy on this Mac.')
  assert.equal(renderMascot('tidy', { theme: 'retro', ascii: true }).say, '> All tidy on this Mac.')
})

test('config path respects absolute XDG_CONFIG_HOME and falls back to ~/.config otherwise', () => {
  assert.equal(themeConfigPath({ XDG_CONFIG_HOME: '/tmp/xdg' }, '/tmp/home'), '/tmp/xdg/mamemop/theme')
  for (const bad of [undefined, '', 'relative/path', './cfg', '~/cfg']) {
    assert.equal(themeConfigPath({ XDG_CONFIG_HOME: bad }, '/tmp/home'), '/tmp/home/.config/mamemop/theme', String(bad))
  }
})

test('resolveTheme enforces precedence, read-only default, and invalid MAMEMOP_THEME fallback', () => {
  withTempDir(dir => {
    const home = path.join(dir, 'home'), xdg = path.join(dir, 'xdg')
    fs.mkdirSync(home, { recursive: true })
    // Read-only default: calling readSavedTheme and resolveTheme creates zero files or folders.
    assert.equal(readSavedTheme({ env: { HOME: home }, homeDir: home }), null)
    assert.equal(resolveTheme({ env: { HOME: home }, homeDir: home }), 'bean')
    assert.deepEqual(fs.readdirSync(home), [])
    assert.equal(fs.existsSync(xdg), false)

    // Save a valid theme under XDG_CONFIG_HOME and check precedence.
    assert.equal(saveTheme('toy', { env: { HOME: home, XDG_CONFIG_HOME: xdg }, homeDir: home }), true)
    assert.equal(fs.readFileSync(path.join(xdg, 'mamemop', 'theme'), 'utf8'), 'toy\n')
    assert.equal(resolveTheme({ env: { HOME: home, XDG_CONFIG_HOME: xdg }, homeDir: home }), 'toy')
    assert.equal(resolveTheme({ env: { HOME: home, XDG_CONFIG_HOME: xdg, MAMEMOP_THEME: 'pastel' }, homeDir: home }), 'pastel')
    assert.equal(resolveTheme({ cli: 'retro', env: { HOME: home, XDG_CONFIG_HOME: xdg, MAMEMOP_THEME: 'pastel' }, homeDir: home }), 'retro')
    // Invalid MAMEMOP_THEME (including prototype keys) falls back cleanly to bean without crashing.
    for (const bad of ['bogus', 'toString', 'constructor', 'valueOf']) {
      assert.equal(resolveTheme({ env: { HOME: home, XDG_CONFIG_HOME: xdg, MAMEMOP_THEME: bad }, homeDir: home }), 'bean', bad)
    }
    // Empty/whitespace MAMEMOP_THEME is treated as unset so the saved file still applies.
    assert.equal(resolveTheme({ env: { HOME: home, XDG_CONFIG_HOME: xdg, MAMEMOP_THEME: '  ' }, homeDir: home }), 'toy')
  })
})

test('saveTheme and readSavedTheme fail safely on invalid names, corrupt files, symlinks, and read-only dirs', () => {
  withTempDir(dir => {
    const home = path.join(dir, 'home')
    fs.mkdirSync(home, { recursive: true })
    // Reject invalid and Object.prototype names without creating any files.
    for (const bad of ['toString', 'constructor', 'valueOf', '__proto__', 'unknown', '']) {
      assert.equal(saveTheme(bad, { env: { HOME: home }, homeDir: home }), false, bad)
    }
    assert.deepEqual(fs.readdirSync(home), [])

    // Corrupt, invalid, oversized, or prototype-named saved files fall back to null / bean.
    const cfg = themeConfigPath({ HOME: home }, home)
    fs.mkdirSync(path.dirname(cfg), { recursive: true })
    for (const body of ['toString\n', 'constructor', 'not-a-theme', 'x'.repeat(200), '']) {
      fs.writeFileSync(cfg, body)
      assert.equal(readSavedTheme({ env: { HOME: home }, homeDir: home }), null)
      assert.equal(resolveTheme({ env: { HOME: home }, homeDir: home }), 'bean')
    }
    fs.unlinkSync(cfg)

    // Broken symlink at config path: read returns null, save refuses to follow/overwrite and returns false.
    fs.symlinkSync(path.join(dir, 'missing-target'), cfg)
    assert.equal(readSavedTheme({ env: { HOME: home }, homeDir: home }), null)
    assert.equal(saveTheme('retro', { env: { HOME: home }, homeDir: home }), false)
    assert.equal(fs.lstatSync(cfg).isSymbolicLink(), true)
    fs.unlinkSync(cfg)

    // Directory at config path: read returns null, save returns false.
    fs.mkdirSync(cfg)
    assert.equal(readSavedTheme({ env: { HOME: home }, homeDir: home }), null)
    assert.equal(saveTheme('pastel', { env: { HOME: home }, homeDir: home }), false)
    fs.rmdirSync(cfg)

    // Unwritable XDG directory: save silently returns false without crashing.
    if (typeof process.getuid !== 'function' || process.getuid() !== 0) {
      const locked = path.join(dir, 'locked')
      fs.mkdirSync(locked, { mode: 0o555 })
      try {
        assert.equal(saveTheme('retro', { env: { HOME: home, XDG_CONFIG_HOME: locked }, homeDir: home }), false)
        assert.equal(readSavedTheme({ env: { HOME: home, XDG_CONFIG_HOME: locked }, homeDir: home }), null)
      } finally {
        fs.chmodSync(locked, 0o755)
      }
    }
  })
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
