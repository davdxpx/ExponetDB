/**
 * Terminal-safe text ([`15-cli/README.md` §7](../../../../exponetdb-docs/15-cli/README.md#7-terminal-safety)).
 * Every remote string is untrusted: names, notes, messages, error details,
 * SQL and catalog text may carry escape sequences that move the cursor,
 * set the window title, write to the clipboard (OSC 52) or show a link that
 * points elsewhere (OSC 8), and bidirectional controls that reorder what a
 * person reads. `clean` removes all of them before anything is printed;
 * it changes only what is shown, never stored data.
 */

// ESC-introduced sequences: CSI (ESC [ … final), OSC (ESC ] … BEL or ST),
// DCS/SOS/PM/APC (ESC P|X|^|_ … ST), and two-byte ESC sequences.
const ESCAPES =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matching control sequences is the purpose
  /\u001b\[[0-?]*[ -/]*[@-~]|\u001b[\]PX^_][\s\S]*?(?:\u0007|\u001b\\|$)|\u001b[ -~]?/g
// 8-bit C1 introducers (CSI U+009B, OSC U+009D, DCS U+0090, …) and their payloads.
const C1_SEQUENCES =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matching control sequences is the purpose
  /[\u009b][0-?]*[ -/]*[@-~]|[\u0090\u0098\u009d\u009e\u009f][\s\S]*?(?:\u0007|\u009c|$)/g
// Remaining C0 (except tab and newline), DEL and C1 controls.
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the purpose
const CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g
// Bidirectional embeddings, overrides and isolates, and the marks that steer them.
const BIDI = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g

/** The text with every control and steering sequence removed; newlines and tabs kept. */
export function clean(value: string): string {
  return value
    .replace(ESCAPES, '')
    .replace(C1_SEQUENCES, '')
    .replace(CONTROLS, '')
    .replace(BIDI, '')
}

// Every control, format, blank, private, unassigned and invisible character but the line end, the
// tab and the space.
const HIDDEN =
  /(?![\t\n ])[\p{Zs}\u2800\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u3164\uffa0\ufff0-\ufffb]/u
// The characters the marks below are made of: text that holds them could imitate a mark.
const MARKS = '⟨⟩⏎'
const SHOWN = new RegExp(`[${MARKS}]|${HIDDEN.source}`, 'gu')

/**
 * Text a person reads to judge what it does (stored SQL): nothing is removed, because a removed
 * sequence could take a statement with it. What cannot be seen is shown as `⟨U+XXXX⟩`; a lone
 * carriage return, which ends a line for PostgreSQL, also ends it here. The characters of the marks
 * themselves are shown the same way, so every mark comes from here; `hidden` does not count them.
 */
export function reveal(value: string): {
  readonly lines: readonly string[]
  readonly hidden: number
} {
  let hidden = 0
  const shown = value.replaceAll('\r\n', '\n').replace(SHOWN, (c) => {
    if (!MARKS.includes(c)) hidden++
    const cp = (c.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')
    return `⟨U+${cp}⟩${c === '\r' ? '\n' : ''}`
  })
  return { lines: shown.replace(/\n$/, '').split('\n'), hidden }
}

/** The warning beside text shown with {@link reveal}; none when nothing was hidden. */
export function hiddenWarning(hidden: number): readonly string[] {
  return hidden === 0
    ? []
    : [
        `Careful: ${hidden} invisible character${hidden === 1 ? '' : 's'}, shown as ⟨U+…⟩.`,
        'This text may not be what it seems.',
      ]
}

const RUN = /(?:⟨U\+[0-9A-F]+⟩){4,}/g
const SPACES = /[\t ]{9,}/g

/**
 * {@link reveal} for one table cell or name. A line end after `--` is shown (`⏎`), because it ends
 * the comment: on one line the statement behind it would read as part of the comment. Indentation
 * goes, and a long run of hidden characters or spaces is shortened to its number, so that it cannot
 * fill the cell and push the rest out of it.
 */
export function revealCell(value: string): string {
  const lines = reveal(value).lines
  return lines
    .map((line, i) => {
      const text = i === 0 ? line : line.trimStart()
      return i < lines.length - 1 && line.includes('--') ? `${text} ⏎` : text
    })
    .join(' ')
    .replace(RUN, (run) => {
      const marks = run.match(/⟨[^⟩]+⟩/g) ?? []
      return `${marks.slice(0, 3).join('')}⟨${marks.length - 3} more⟩`
    })
    .replace(SPACES, (run) => ` ⟨${run.length} spaces⟩ `)
}

/** One line: cleaned, with newlines and tabs as spaces. */
export function cleanLine(value: string): string {
  return clean(value).replace(/[\t\n]+/g, ' ')
}

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

/** Whether a code point is shown two columns wide (East Asian wide and fullwidth, emoji). */
function wide(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xa000 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  )
}

/** The display width of one grapheme cluster. */
function graphemeWidth(g: string): number {
  const cp = g.codePointAt(0) ?? 0
  // Combining marks and zero-width characters on their own take no column.
  if (/^[\p{M}\u200b-\u200d]+$/u.test(g)) return 0
  if (g.includes('\ufe0f') || wide(cp)) return 2
  return 1
}

/** The number of terminal columns `value` takes (graphemes, wide characters). */
export function width(value: string): number {
  let n = 0
  for (const { segment } of segmenter.segment(value)) n += graphemeWidth(segment)
  return n
}

/** `value` cut to at most `columns` display columns, with `…` (or `~` in ASCII) when cut. */
export function truncate(value: string, columns: number, ascii = false): string {
  if (width(value) <= columns) return value
  const mark = ascii ? '~' : '…'
  if (columns <= 1) return columns === 1 ? mark : ''
  let out = ''
  let used = 0
  for (const { segment } of segmenter.segment(value)) {
    const w = graphemeWidth(segment)
    if (used + w > columns - 1) break
    out += segment
    used += w
  }
  return out + mark
}

/** `value` padded with spaces to `columns` display columns. */
export function pad(value: string, columns: number): string {
  const w = width(value)
  return w >= columns ? value : value + ' '.repeat(columns - w)
}
