// What the live preview shows of a file. Pure functions over the answer of safeReadPreview(): nothing here opens a file,
// so nothing here can see a value that the redaction gate has hidden.

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/
const HEADING = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/

export const isMarkdown = file => /\.(?:md|markdown)$/i.test(file)

// Index of the first line after the block of settings at the top, or 0 when there is none (or it never ends).
function bodyStart(lines) {
  if (lines[0]?.trimEnd() !== '---') return 0
  const end = lines.findIndex((l, i) => i > 0 && l.trimEnd() === '---')
  return end + 1
}

// The description in that block. It can be on one line, quoted, or on the indented lines below its name.
function readDescription(lines) {
  const at = lines.findIndex(l => /^description:/.test(l))
  if (at < 0) return ''
  const first = lines[at].slice('description:'.length).trim(), parts = /^[|>][+-]?\d*$/.test(first) ? [] : [first]
  for (const l of lines.slice(at + 1)) {
    if (l.trim() && !/^\s/.test(l)) break
    parts.push(l.trim())
  }
  return parts.filter(Boolean).join(' ').replace(/^(["'])([\s\S]*)\1$/, '$2')
}

/**
 * The parts of a Markdown file: { description, headings, body }.
 * headings: [{ level, text, line, count, open }]. line starts at 1. count = its lines up to the next heading.
 * open: the file was cut off inside this one, so it is at least that long.
 * body: [{ text, heading, code }], one entry per line after the settings, with the marks of headings and code taken off.
 */
export function parseMarkdown({ lines, truncated = false }) {
  const start = bodyStart(lines), headings = [], body = []
  let fence = null
  for (let i = start; i < lines.length; i++) {
    const mark = FENCE.exec(lines[i])
    if (fence) {
      if (mark && mark[1][0] === fence[0] && mark[1].length >= fence.length && !mark[2].trim()) fence = null
      else body.push({ text: lines[i], heading: false, code: true })
      continue
    }
    if (mark && !(mark[1][0] === '`' && mark[2].includes('`'))) { fence = mark[1]; continue }
    const h = HEADING.exec(lines[i])
    if (h?.[2]) headings.push({ level: h[1].length, text: h[2], line: i + 1 })
    body.push({ text: h?.[2] || lines[i], heading: !!h?.[2], code: false })
  }
  headings.forEach((h, i) => {
    const next = headings[i + 1]
    h.count = (next ? next.line : lines.length + 1) - h.line
    h.open = !next && truncated
  })
  return { description: readDescription(lines.slice(1, Math.max(1, start - 1))), headings, body }
}

/** Where one size stands among others: { rank, of, share }. Equal sizes share a rank. share is 0 to 1. */
export function rankOf(bytes, all) {
  const total = all.reduce((sum, b) => sum + b, 0)
  return { rank: 1 + all.filter(b => b > bytes).length, of: all.length, share: total ? bytes / total : 0 }
}
