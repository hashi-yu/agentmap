// Render layer: colour, the shared table and the shared dashboard pieces. Knows nothing about what is collected.
let colorOn = false
export const setColor = on => { colorOn = on }
const sgr = code => text => colorOn ? `\x1b[${code}m${text}\x1b[0m` : String(text)
export const dim = sgr(2), bold = sgr(1), red = sgr(31), green = sgr(32), yellow = sgr(33), cyan = sgr(36)

// East Asian wide and fullwidth characters take two terminal columns.
const WIDE = /[\u1100-\u115f\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6\u{1f300}-\u{1faff}\u{20000}-\u{3fffd}]/u
const width = text => [...String(text).replace(/\x1b\[[0-9;]*m/g, '')].reduce((n, ch) => n + (WIDE.test(ch) ? 2 : 1), 0)
export const pad = (text, n, right) => { text = String(text); const gap = ' '.repeat(Math.max(0, n - width(text))); return right ? gap + text : text + gap }
const print = line => console.log(line)

export function human(bytes) {
  for (const unit of ['B', 'KB', 'MB', 'GB']) { if (bytes < 1024) return bytes.toFixed(0) + unit; bytes /= 1024 }
  return bytes.toFixed(1) + 'TB'
}
export const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`
export const num = n => Number(n).toLocaleString('en-US')
export const clip = (text, n) => { const chars = [...String(text)]; return chars.length > n ? chars.slice(0, n - 1).join('') + '…' : String(text) }

// Borderless aligned table. columns: [{ head, get(row) -> text, right? }]
export function table(columns, rows, { indent = '' } = {}) {
  const cells = rows.map(row => columns.map(col => String(col.get(row))))
  const widths = columns.map((col, i) => Math.max(width(col.head), ...cells.map(r => width(r[i]))))
  const line = (values, head) => print((indent + values.map((v, i) => pad(head ? dim(v) : v, widths[i], columns[i].right)).join('  ')).trimEnd())
  line(columns.map(col => col.head), true)
  for (const row of cells) line(row)
}

// Dashboard pieces.
// badge is an already-coloured label (e.g. DRY RUN) shown before the dim note.
export const title = (command, note, badge) => print(bold('agentmap') + (badge ? dim(` · ${command}   `) + badge + dim(note ? ' · ' + note : '') : dim(` · ${command}   ${note}`)))
export const heading = (text, note) => print('\n  ' + bold(text) + (note ? dim('  ' + note) : ''))
export function bar(fraction, cells = 20) {
  const filled = Math.round(Math.min(1, Math.max(0, fraction || 0)) * cells)
  return cyan('█'.repeat(filled)) + dim('░'.repeat(cells - filled))
}
export const stat = (label, value, tail = '') => print(`  ${pad(label, 26)} ${pad(value, 4, true)}${tail ? '  ' + tail : ''}`.trimEnd())
export const grid = (columns, rows) => table(columns, rows, { indent: '  ' })
const MARK = { bad: () => red('✖'), warn: () => yellow('▲'), info: () => dim('·'), ok: () => green('✔') }
export const finding = (level, text, hint) => print(`  ${MARK[level]()} ${text}${hint ? ' ' + dim('→ ' + hint) : ''}`)
export const footer = text => print(dim('\n  ' + text))
export const note = text => print(dim('  ' + text))
export const field = (label, value) => print(`  ${pad(dim(label), 9)} ${value}`)
export const tree = (head, branches, notes = []) => {
  print(head)
  branches.forEach(([key, value], i) => print(`${dim(i === branches.length - 1 ? '└─' : '├─')} ${pad(cyan(key), 7)} ${value}`))
  for (const note of notes) print('   ' + note)
}
