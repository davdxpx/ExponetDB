/**
 * Reads the text of a complete export (`pg_dumpall`) without a database: is
 * it whole, and how many rows of which table does it carry
 * ([control-store-runbook.md §3a](../../../exponetdb-docs/12-operations/control-store-runbook.md#3a-prove-a-dump)).
 *
 * The export is one snapshot of the running store per database, so its own
 * rows are the numbers of the store at the time of the dump. They stay
 * available when the store itself is gone.
 *
 * Only names and numbers leave this function, never a line of the export: it
 * contains role verifiers and wrapped keys.
 */
export type DumpProblem =
  /** The closing line of `pg_dumpall` is missing: the file was cut off or never finished. */
  | 'dump_incomplete'
  /** An export of one database (`pg_dump`): it has no roles. */
  | 'dump_not_complete_cluster'
  /** The export does not contain the Control Store database. */
  | 'dump_without_control_store'

export interface DumpTable {
  /** `schema.table`, quoted as PostgreSQL quotes it. */
  readonly table: string
  readonly rows: number
}

export interface DumpSequence {
  readonly sequence: string
  readonly lastValue: string
  readonly isCalled: boolean
}

export interface DumpReport {
  readonly format: typeof DUMP_REPORT_FORMAT
  readonly database: string
  readonly problems: readonly DumpProblem[]
  readonly bytes: number
  readonly tables: readonly DumpTable[]
  readonly sequences: readonly DumpSequence[]
  /** Tables of other databases in the same export; they are not checked. */
  readonly otherDatabases: readonly { readonly database: string; readonly tables: number }[]
}

export const DUMP_REPORT_FORMAT = 'exponetdb.control-store-dump/v1'

const NEWLINE = 10
/** Only the start of a line is kept; no line that matters here is longer. */
const HEAD_BYTES = 65_536
const IDENTIFIER = `(?:"(?:[^"]|"")+"|[a-z_][a-z0-9_$]*)`
const COPY = new RegExp(
  String.raw`^COPY (${IDENTIFIER}\.${IDENTIFIER}) (?:\(.*\) )?FROM stdin;$`,
  's',
)
const SETVAL = /^SELECT pg_catalog\.setval\('((?:[^']|'')+)', (-?\d+), (true|false)\);$/
const CONNECT_PLAIN = /^\\connect (?:"((?:[^"]|"")+)"|([^\s"-][^\s"]*))$/
const CONNECT_OPTIONS = /^\\connect -reuse-previous=on "dbname='((?:[^'\\]|\\.)+)'"$/
const CLUSTER_COMPLETE = '-- PostgreSQL database cluster dump complete'
const DATABASE_COMPLETE = '-- PostgreSQL database dump complete'

function connectedDatabase(line: string): string | undefined {
  const plain = CONNECT_PLAIN.exec(line)
  if (plain !== null) {
    return plain[1]?.replaceAll('""', '"') ?? plain[2]
  }
  return CONNECT_OPTIONS.exec(line)?.[1]?.replace(/\\(.)/gs, '$1')
}

class DumpReader {
  readonly #tables = new Map<string, Map<string, number>>()
  readonly #sequences = new Map<string, DumpSequence>()
  readonly #control: string
  #database = ''
  #copy: string | undefined
  #rows = 0
  #clusterComplete = false
  #databaseComplete = false

  constructor(control: string) {
    this.#control = control
  }

  /** One line without its newline; `whole` is false when only its start was kept. */
  line(head: Buffer, whole: boolean): void {
    if (this.#copy !== undefined) {
      if (whole && head.length === 2 && head[0] === 0x5c && head[1] === 0x2e) {
        const tables = this.#tables.get(this.#database) ?? new Map<string, number>()
        tables.set(this.#copy, (tables.get(this.#copy) ?? 0) + this.#rows)
        this.#tables.set(this.#database, tables)
        this.#copy = undefined
      } else {
        this.#rows++
      }
      return
    }
    if (head.length === 0) {
      return
    }
    const text = head.toString('utf8')
    if (text === CLUSTER_COMPLETE) {
      this.#clusterComplete = true
      return
    }
    if (text === DATABASE_COMPLETE) {
      this.#databaseComplete = true
    }
    // Comments and `\unrestrict` may follow the closing line; anything else means that it was not
    // the end of the export (two files in one, or text of a function).
    if (!text.startsWith('--') && !text.startsWith('\\unrestrict ')) {
      this.#clusterComplete = false
    }
    if (text.startsWith('COPY ')) {
      const table = whole ? COPY.exec(text)?.[1] : undefined
      if (table !== undefined) {
        this.#copy = table
        this.#rows = 0
      }
    } else if (text.startsWith('\\connect ')) {
      this.#database = connectedDatabase(text) ?? '?'
    } else if (this.#database === this.#control && text.startsWith('SELECT pg_catalog.setval(')) {
      const m = SETVAL.exec(text)
      if (m?.[1] !== undefined && m[2] !== undefined) {
        const sequence = m[1].replaceAll("''", "'")
        this.#sequences.set(sequence, {
          sequence,
          lastValue: m[2],
          isCalled: m[3] === 'true',
        })
      }
    }
  }

  report(bytes: number): DumpReport {
    const problems: DumpProblem[] = []
    const control = this.#tables.get(this.#control)
    if (!this.#clusterComplete || this.#copy !== undefined) {
      problems.push(
        this.#databaseComplete && this.#database === '' && this.#copy === undefined
          ? 'dump_not_complete_cluster'
          : 'dump_incomplete',
      )
    } else if (control === undefined) {
      problems.push('dump_without_control_store')
    }
    return {
      format: DUMP_REPORT_FORMAT,
      database: this.#control,
      problems,
      bytes,
      tables: [...(control ?? [])]
        .map(([table, rows]) => ({ table, rows }))
        .sort((a, b) => (a.table < b.table ? -1 : 1)),
      sequences: [...this.#sequences.values()].sort((a, b) => (a.sequence < b.sequence ? -1 : 1)),
      otherDatabases: [...this.#tables]
        .filter(([database]) => database !== this.#control)
        .map(([database, tables]) => ({ database, tables: tables.size })),
    }
  }
}

/** Reads the (already decompressed) export once, from start to end. */
export async function inspectDump(
  chunks: AsyncIterable<Uint8Array>,
  database: string,
): Promise<DumpReport> {
  const reader = new DumpReader(database)
  let bytes = 0
  let kept: Buffer[] = []
  let keptBytes = 0
  let whole = true
  const keep = (part: Buffer): void => {
    const room = HEAD_BYTES - keptBytes
    if (part.length > room) {
      whole = false
    }
    if (room > 0 && part.length > 0) {
      const piece = part.subarray(0, room)
      kept.push(piece)
      keptBytes += piece.length
    }
  }
  const flush = (): void => {
    const [only] = kept
    reader.line(kept.length === 1 && only !== undefined ? only : Buffer.concat(kept), whole)
    kept = []
    keptBytes = 0
    whole = true
  }
  for await (const raw of chunks) {
    const chunk = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength)
    bytes += chunk.length
    let from = 0
    for (;;) {
      const end = chunk.indexOf(NEWLINE, from)
      if (end === -1) {
        break
      }
      keep(chunk.subarray(from, end))
      flush()
      from = end + 1
    }
    keep(chunk.subarray(from))
  }
  // A last line without its newline is a cut-off line; it never completes an export.
  return reader.report(bytes)
}
