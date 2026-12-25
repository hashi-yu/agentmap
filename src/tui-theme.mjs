// How the TUI looks: 4 foreground-only themes (bean, retro, pastel, toy), lines, frames, bars, dots, the bean, and opt-in config helpers.
// Colours are for text only, never for the background, so any terminal theme stays as the user chose it. The one exception is the bean, pixel by pixel.
//
// Terminals disagree about how wide "─", "│" or "●" are: one cell or two. `ambiguous` says which, when the terminal has told.
// Until then (2) every glyph gets two cells of room, and long lines use "╌", which is one cell wide in every terminal.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as T from './tui-copy.mjs'

export const REV = '\x1b[7m', BOLD = '\x1b[1m', DIM = '\x1b[2m', PLAIN = '\x1b[22m', RESET = '\x1b[0m'

export const DEFAULT_THEME = 'bean'
export const THEME_IDS = Object.freeze(['bean', 'retro', 'pastel', 'toy'])

const ASCII_LINES = { corners: '++++', joints: '++', wall: '|', solid: '-', safe: '-' }

// Each theme keeps semantic colour discipline: green = confirmed/on only, coral = plaintext secrets only.
// All corners/joints/walls/solid lines are East Asian Ambiguous (A); safe dashes and cursors are Neutral (N, 1 cell everywhere).
export const THEMES = Object.freeze({
  bean: Object.freeze({
    id: 'bean',
    label: 'Warm Bean Note',
    palette: Object.freeze({
      green: ['38;5;113', '32'], // bean: focus, titles, what is confirmed
      gold: ['38;5;215', '33'], // mop ferrule: worth a look
      wood: ['38;5;173', '33'], // mop handle: group headings
      coral: ['38;5;210', '31'], // bean cheek: plaintext secrets, nothing else
      none: ['39', '39'], // back to the terminal's own text colour
    }),
    border: '38;5;180', // warm wheat frame
    lines: Object.freeze({ corners: '╭╮╰╯', joints: '├┤', wall: '│', solid: '─', safe: '╌' }),
    cursor: '>',
    bar: Object.freeze(['━', '─']),
    asciiBar: Object.freeze(['=', '-']),
    dots: Object.freeze({
      quiet: ['·', '.', null],
      leftover: ['△', '-', 'wood'],
      on: ['●', '*', 'green'],
      attention: ['▲', '^', 'gold'],
      linked: ['◇', '~', null],
      off: ['○', 'o', null],
      secret: ['!', '!', 'coral'],
    }),
    mascotPrompt: '',
  }),
  retro: Object.freeze({
    id: 'retro',
    label: 'Retro Handheld Guide',
    palette: Object.freeze({
      green: ['38;5;114', '32'], // handheld bean green
      gold: ['38;5;220', '33'], // warm guide gold
      wood: ['38;5;179', '33'], // manual ochre
      coral: ['38;5;203', '31'], // plaintext secrets only
      none: ['39', '39'],
    }),
    border: '38;5;143', // handheld bezel olive
    lines: Object.freeze({ corners: '╔╗╚╝', joints: '╠╣', wall: '║', solid: '═', safe: '╌' }),
    cursor: '▸',
    bar: Object.freeze(['★', '☆']),
    asciiBar: Object.freeze(['*', '.']),
    dots: Object.freeze({
      quiet: ['·', '.', null],
      leftover: ['☆', '-', 'wood'],
      on: ['★', '*', 'green'],
      attention: ['▲', '^', 'gold'],
      linked: ['◇', '~', null],
      off: ['○', 'o', null],
      secret: ['!', '!', 'coral'],
    }),
    mascotPrompt: '▸ ',
  }),
  pastel: Object.freeze({
    id: 'pastel',
    label: 'Pastel Stationery',
    palette: Object.freeze({
      green: ['38;5;115', '32'], // soft mint
      gold: ['38;5;222', '33'], // soft lemon
      wood: ['38;5;183', '35'], // soft lavender
      coral: ['38;5;210', '31'], // plaintext secrets only
      none: ['39', '39'],
    }),
    border: '38;5;216', // soft peach stationery
    lines: Object.freeze({ corners: '╭╮╰╯', joints: '├┤', wall: '┊', solid: '┄', safe: '╌' }),
    cursor: '›',
    bar: Object.freeze(['●', '○']),
    asciiBar: Object.freeze(['o', '.']),
    dots: Object.freeze({
      quiet: ['·', '.', null],
      leftover: ['✧', '-', 'wood'],
      on: ['●', '*', 'green'],
      attention: ['◆', '^', 'gold'],
      linked: ['◇', '~', null],
      off: ['◦', 'o', null],
      secret: ['!', '!', 'coral'],
    }),
    mascotPrompt: '',
  }),
  toy: Object.freeze({
    id: 'toy',
    label: 'Playdate / PICO-8 Toy',
    palette: Object.freeze({
      green: ['38;5;77', '32'], // crisp bean green
      gold: ['38;5;220', '33'], // bright toy yellow
      wood: ['38;5;74', '36'], // crisp sky accent
      coral: ['38;5;204', '31'], // plaintext secrets only
      none: ['39', '39'],
    }),
    border: '38;5;245', // crisp graphite frame
    lines: Object.freeze({ corners: '┌┐└┘', joints: '├┤', wall: '│', solid: '─', safe: '╌' }),
    cursor: '►',
    bar: Object.freeze(['▪', '▫']),
    asciiBar: Object.freeze(['#', '.']),
    dots: Object.freeze({
      quiet: ['·', '.', null],
      leftover: ['□', '-', 'wood'],
      on: ['■', '*', 'green'],
      attention: ['▲', '^', 'gold'],
      linked: ['◇', '~', null],
      off: ['▫', 'o', null],
      secret: ['!', '!', 'coral'],
    }),
    mascotPrompt: '',
  }),
})

// From assets/logo-dark.svg. [256 colours, 16 colours]
export const PALETTE = THEMES.bean.palette

export const isTheme = name => typeof name === 'string' && Object.hasOwn(THEMES, name)
export const nextTheme = name => THEME_IDS[(isTheme(name) ? THEME_IDS.indexOf(name) + 1 : 1) % THEME_IDS.length]

/** Config file for opt-in TUI theme persistence. Uses $XDG_CONFIG_HOME when set to an absolute path, otherwise ~/.config. */
export function themeConfigPath(env = process.env, homeDir = env?.HOME || os.homedir()) {
  const xdg = typeof env?.XDG_CONFIG_HOME === 'string' ? env.XDG_CONFIG_HOME : ''
  const base = xdg && path.isAbsolute(xdg) ? xdg : path.join(homeDir, '.config')
  return path.join(base, 'mamemop', 'theme')
}

/** Read the saved theme id, or null if absent, unreadable, or invalid. Strictly read-only; never throws. */
export function readSavedTheme({ env = process.env, homeDir } = {}) {
  try {
    const file = themeConfigPath(env, homeDir)
    const st = fs.statSync(file)
    if (!st.isFile() || st.size > 64) return null
    const val = fs.readFileSync(file, 'utf8').trim()
    return isTheme(val) ? val : null
  } catch {
    return null
  }
}

/** Persist a single allowlisted theme id atomically. Only called on explicit user action; silently returns false on error. */
export function saveTheme(name, { env = process.env, homeDir } = {}) {
  if (!isTheme(name)) return false
  let tmp = null
  try {
    const file = themeConfigPath(env, homeDir), dir = path.dirname(file)
    let existing = null
    try { existing = fs.lstatSync(file) } catch {}
    if (existing && !existing.isFile()) return false
    fs.mkdirSync(dir, { recursive: true })
    tmp = path.join(dir, `.theme.${process.pid}.${Date.now()}.tmp`)
    fs.writeFileSync(tmp, `${name}\n`, { encoding: 'utf8', mode: 0o600 })
    fs.renameSync(tmp, file)
    return true
  } catch {
    if (tmp) try { fs.unlinkSync(tmp) } catch {}
    return false
  }
}

/** Precedence: --theme > MAMEMOP_THEME > saved theme file > bean. Invalid MAMEMOP_THEME falls back cleanly to bean. */
export function resolveTheme({ cli, env = process.env, homeDir } = {}) {
  if (isTheme(cli)) return cli
  const envVal = typeof env?.MAMEMOP_THEME === 'string' ? env.MAMEMOP_THEME.trim() : ''
  if (envVal) return isTheme(envVal) ? envVal : DEFAULT_THEME
  return readSavedTheme({ env, homeDir }) || DEFAULT_THEME
}

const inks = (palette, color, depth) => Object.fromEntries(Object.entries(palette).map(([name, codes]) => [name, color ? `\x1b[${codes[depth >= 8 ? 0 : 1]}m` : '']))

/** The same text without its colours, for the selected row: in reverse video a text colour would fill the background. */
export const uncolored = s => s.replace(/\x1b\[(?:38;5;\d+|3[0-79]|9[0-7])m/g, '')

/** Whether these environment variables ask for something other than UTF-8. Nothing set means UTF-8, as on every Mac. */
export function isUtf8(env) {
  const locale = env.LC_ALL || env.LC_CTYPE || env.LANG || ''
  return !locale || /utf-?8/i.test(locale)
}

/**
 * name: theme preset id (defaults to bean). color: false gives no colour codes at all.
 * depth: bits of colour the terminal has. utf8: false draws with ASCII.
 * measure(text) = the cells a text may take. Pieces are { row, x, t, s }: print t at that exact position, in style s, unchanged.
 */
export function createTheme({ name = DEFAULT_THEME, color = true, depth = 8, utf8 = true, measure = s => s.length } = {}) {
  const id = isTheme(name) ? name : DEFAULT_THEME, preset = THEMES[id]
  const ink = inks(preset.palette, color, depth), g = utf8 ? preset.lines : ASCII_LINES
  const border = color && depth >= 8 && preset.border ? `\x1b[${preset.border}m` : DIM
  const cells = ambiguous => utf8 ? ambiguous : 1 // of one corner or wall
  const run = (w, ambiguous) => (ambiguous === 1 ? g.solid : g.safe).repeat(Math.max(0, w))
  const rule = (row, x, w, ambiguous = 2) => ({ row, x, t: run(w, ambiguous), s: border })
  // The line goes first. A wide corner then takes the cell after it as well.
  function edge(row, x, w, [left, right], s, ambiguous) {
    const end = x + w - cells(ambiguous)
    return [{ row, x, t: run(end - x, ambiguous), s }, { row, x, t: left, s }, { row, x: end, t: right, s }]
  }
  /** A box around everything from (x, y), w by h cells, its lines included. title and count must fit in w - 8 cells. A line on row `joint` splits it in two. */
  function frame({ x, y, w, h, title = '', count = '', attention = false, joint = null, ambiguous = 2 }) {
    const s = attention ? ink.gold : border, bottom = y + h - 1, out = [...edge(y, x, w, g.corners.slice(0, 2), s, ambiguous), ...edge(bottom, x, w, g.corners.slice(2), s, ambiguous)]
    for (let row = y + 1; row < bottom; row++) {
      if (row === joint) out.push(...edge(row, x, w, g.joints, s, ambiguous))
      else for (const at of [x, x + w - cells(ambiguous)]) out.push({ row, x: at, t: g.wall, s })
    }
    if (title) out.push({ row: y, x: x + 2, t: ` ${title} `, s: (attention ? ink.gold : ink.green) + BOLD })
    if (count) out.push({ row: bottom, x: x + w - 5 - measure(count), t: ` ${count} `, s: DIM })
    return out
  }
  return {
    name: id,
    label: preset.label,
    ink,
    border,
    cursor: utf8 ? preset.cursor : '>',
    mascotSay: text => preset.mascotPrompt ? `${utf8 ? preset.mascotPrompt : '> '}${text}` : text,
    rule,
    frame,
    brand: `${BOLD}${ink.green}mame${ink.none}mop${PLAIN}`,
    /** The quiet name of a value, padded to col cells, and the value that stands out (a path does not need to). */
    pair: (label, value, col, bold = true) => `${DIM}${label}${' '.repeat(Math.max(0, col - measure(label)))}${PLAIN}${bold ? BOLD + value + PLAIN : value}`,
    /** share (0 to 1) of a line that takes at most `cells_` cells. Never empty, so a small share is still seen. */
    bar(share, cells_, { heavy = false } = {}) {
      const [on, off] = utf8 && color ? preset.bar : preset.asciiBar, step = Math.max(1, measure(on), measure(off)), n = Math.floor(cells_ / step)
      if (n < 1) return ''
      const full = Math.min(n, Math.max(1, Math.round(share * n)))
      return `${heavy ? ink.gold : ink.green}${on.repeat(full)}${ink.none}${DIM}${off.repeat(n - full)}${PLAIN}`
    },
    /** state: on (confirmed), attention, leftover (harmless, can be tidied), linked (not confirmed, so never green), off, secret, or quiet (nothing to say). Leave two cells for it. */
    dot(state) {
      const [glyph, ascii, tone] = preset.dots[state], t = utf8 ? glyph : ascii
      return tone ? `${ink[tone]}${t}${ink.none}` : `${DIM}${t}${PLAIN}`
    },
  }
}

// ── The bean and its mop ──
// 18 by 16 pixels, as in assets/logo-dark.svg. '.' is see-through: there the terminal's own background shows.
const SPRITE = `
...........W......
...........W......
...........W......
............W.....
...GGGGG....W.....
..GhGGGGG...W.....
.GhGGGGGGG...W....
.GPGGGGGPG...W....
GGGGGGGGGGGGGG....
GGGGGGGGGG..FFF...
GGGGGGGGGG.FFFFF..
GGGGGGGGGG.MAMAM..
GGGGGGGGGG.MAMAM..
.GGGGGGGG.MMMMMMM.
..GG..GG..MAMMMAM.
..................`.trim().split('\n')
const FACES = { // painted over it: [colour, x, y]
  secret: [['E', 3, 6], ['E', 3, 7], ['E', 7, 6], ['E', 7, 7], ['E', 5, 8], ['C', 1, 4], ['C', 1, 5]],
  attention: [['E', 4, 6], ['E', 7, 6], ['E', 5, 8], ['E', 6, 8]],
  tidy: [['E', 3, 6], ['E', 4, 6], ['E', 6, 6], ['E', 7, 6], ['E', 5, 8], ['h', 1, 2], ['h', 0, 3], ['h', 2, 3], ['h', 1, 4]],
}
const PIXELS = { G: [113, 32], h: [193, 92], E: [22, 30], P: [217, 95], W: [173, 33], F: [215, 93], M: [255, 97], A: [251, 37], C: [87, 96] } // [256 colours, 16 colours]
const ASCII_FACES = { secret: ['O  O', ' oo '], attention: [' o o', '  ~ '], tidy: ['^  ^', ' \\/ '] } // [eyes, mouth]

/**
 * The bean and its mop, for the first screen: { rows, width, say }. rows are ready to print, and `say` belongs beside them, from cell `width` on.
 * Only here is the background ever coloured, one pixel at a time: a half block shows two pixels, the upper one as text and the lower one behind it.
 * Where half blocks take two cells (ambiguous: 2, also when that is not known yet), a cell is a blank in one colour instead, as wide as that is in every terminal.
 */
export function renderMascot(mood, { color = true, ascii = false, depth = 8, n = 1, ambiguous = 1, theme = DEFAULT_THEME } = {}) {
  const preset = THEMES[isTheme(theme) ? theme : DEFAULT_THEME]
  const rawSay = T.MASCOT[mood](n)
  const say = preset.mascotPrompt ? `${ascii ? '> ' : preset.mascotPrompt}${rawSay}` : rawSay
  if (ascii || !color) { const [eyes, mouth] = ASCII_FACES[mood]; return { width: 15, say, rows: [' .------.  \\', `(  ${eyes}  )  \\`, ` '-${mouth}-'  /|\\`] } }
  const grid = SPRITE.map(r => [...r]), of = depth >= 8 ? 0 : 1
  for (const [c, x, y] of FACES[mood]) grid[y][x] = c
  const ink = c => c === '.' ? '39' : of ? `${PIXELS[c][1]}` : `38;5;${PIXELS[c][0]}`, fill = c => c === '.' ? '49' : of ? `${PIXELS[c][1] + 10}` : `48;5;${PIXELS[c][0]}`
  const strongest = (a, b) => [...'EPCh'].find(c => a === c || b === c) ?? (b === '.' ? a : b) // a face must not vanish when 2 pixels share a colour
  const cell = (a, b) => {
    if (ambiguous !== 1) return [`\x1b[${fill(strongest(a, b))}m`, ' ']
    if (a === '.' && b !== '.') return [`\x1b[${ink(b)};49m`, '▄']
    return [`\x1b[${ink(a)};${fill(a === b ? '.' : b)}m`, a === '.' ? ' ' : a === b ? '█' : '▀']
  }
  const rows = []
  for (let y = 0; y < grid.length; y += 2) {
    let out = '', last = ''
    for (let x = 0; x < grid[y].length; x++) { const [style, t] = cell(grid[y][x], grid[y + 1][x]); out += (style === last ? '' : style) + t; last = style }
    rows.push(`${out}\x1b[39;49m`)
  }
  return { width: SPRITE[0].length, say, rows }
}
