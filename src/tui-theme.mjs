// How the TUI looks: mamemop's colours, and the lines, frames, bars and dots drawn with them. Pure functions, no terminal access.
// Colours are for text only, never for the background, so any terminal theme stays as the user chose it. The one exception is the bean, pixel by pixel.
//
// Terminals disagree about how wide "─", "│" or "●" are: one cell or two. `ambiguous` says which, when the terminal has told.
// Until then (2) every glyph gets two cells of room, and long lines use "╌", which is one cell wide in every terminal.
import * as T from './tui-copy.mjs'

export const REV = '\x1b[7m', BOLD = '\x1b[1m', DIM = '\x1b[2m', PLAIN = '\x1b[22m', RESET = '\x1b[0m'
const UNREV = '\x1b[27m'

// From assets/logo-dark.svg. [256 colours, 16 colours]
export const PALETTE = {
  green: ['38;5;113', '32'], // bean: focus, titles, what is confirmed
  gold: ['38;5;215', '33'], // mop ferrule: worth a look
  wood: ['38;5;173', '33'], // mop handle: group headings
  coral: ['38;5;210', '31'], // bean cheek: plaintext secrets, nothing else
  none: ['39', '39'], // back to the terminal's own text colour
}
const inks = (color, depth) => Object.fromEntries(Object.entries(PALETTE).map(([name, codes]) => [name, color ? `\x1b[${codes[depth >= 8 ? 0 : 1]}m` : '']))

/** The same text without its colours, for the selected row: in reverse video a text colour would fill the background. */
export const uncolored = s => s.replace(/\x1b\[(?:38;5;\d+|3[0-79])m/g, '')

/** Whether these environment variables ask for something other than UTF-8. Nothing set means UTF-8, as on every Mac. */
export function isUtf8(env) {
  const locale = env.LC_ALL || env.LC_CTYPE || env.LANG || ''
  return !locale || /utf-?8/i.test(locale)
}

const LINES = { corners: '╭╮╰╯', joints: '├┤', wall: '│', solid: '─', safe: '╌' }
const ASCII_LINES = { corners: '++++', joints: '++', wall: '|', solid: '-', safe: '-' }
const DOTS = { quiet: ['·', '.', null], leftover: ['△', '-', 'wood'], on: ['●', '*', 'green'], attention: ['▲', '^', 'gold'], linked: ['◇', '~', null], off: ['○', 'o', null], secret: ['!', '!', 'coral'] } // [glyph, ASCII, colour or dim]

/**
 * color: false gives no colour codes at all. depth: bits of colour the terminal has. utf8: false draws with ASCII.
 * measure(text) = the cells a text may take. Pieces are { row, x, t, s }: print t at that exact position, in style s, unchanged.
 */
export function createTheme({ color = true, depth = 8, utf8 = true, measure = s => s.length } = {}) {
  const ink = inks(color, depth), g = utf8 ? LINES : ASCII_LINES
  const cells = ambiguous => utf8 ? ambiguous : 1 // of one corner or wall
  const run = (w, ambiguous) => (ambiguous === 1 ? g.solid : g.safe).repeat(Math.max(0, w))
  const rule = (row, x, w, ambiguous = 2) => ({ row, x, t: run(w, ambiguous), s: DIM })
  // The line goes first. A wide corner then takes the cell after it as well.
  function edge(row, x, w, [left, right], s, ambiguous) {
    const end = x + w - cells(ambiguous)
    return [{ row, x, t: run(end - x, ambiguous), s }, { row, x, t: left, s }, { row, x: end, t: right, s }]
  }
  /** A box around everything from (x, y), w by h cells, its lines included. title and count must fit in w - 8 cells. A line on row `joint` splits it in two. */
  function frame({ x, y, w, h, title = '', count = '', attention = false, joint = null, ambiguous = 2 }) {
    const s = attention ? ink.gold : DIM, bottom = y + h - 1, out = [...edge(y, x, w, g.corners.slice(0, 2), s, ambiguous), ...edge(bottom, x, w, g.corners.slice(2), s, ambiguous)]
    for (let row = y + 1; row < bottom; row++) {
      if (row === joint) out.push(...edge(row, x, w, g.joints, s, ambiguous))
      else for (const at of [x, x + w - cells(ambiguous)]) out.push({ row, x: at, t: g.wall, s })
    }
    if (title) out.push({ row: y, x: x + 2, t: ` ${title} `, s: (attention ? ink.gold : ink.green) + BOLD })
    if (count) out.push({ row: bottom, x: x + w - 5 - measure(count), t: ` ${count} `, s: DIM })
    return out
  }
  return {
    ink, rule, frame,
    brand: `${BOLD}${ink.green}mame${ink.none}mop${PLAIN}`,
    /** The quiet name of a value, padded to col cells, and the value that stands out (a path does not need to). */
    pair: (label, value, col, bold = true) => `${DIM}${label}${' '.repeat(Math.max(0, col - measure(label)))}${PLAIN}${bold ? BOLD + value + PLAIN : value}`,
    /** share (0 to 1) of a line that takes at most `cells_` cells. Never empty, so a small share is still seen. */
    bar(share, cells_, { heavy = false } = {}) {
      const [on, off] = utf8 && color ? ['━', '─'] : ['=', '-'], n = Math.floor(cells_ / measure(on))
      if (n < 1) return ''
      const full = Math.min(n, Math.max(1, Math.round(share * n)))
      return `${heavy ? ink.gold : ink.green}${on.repeat(full)}${ink.none}${DIM}${off.repeat(n - full)}${PLAIN}`
    },
    /** state: on (confirmed), attention, leftover (harmless, can be tidied), linked (not confirmed, so never green), off, secret, or quiet (nothing to say). Leave two cells for it. */
    dot(state) {
      const [glyph, ascii, tone] = DOTS[state], t = utf8 ? glyph : ascii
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
export function renderMascot(mood, { color = true, ascii = false, depth = 8, n = 1, ambiguous = 1 } = {}) {
  const say = T.MASCOT[mood](n)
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
