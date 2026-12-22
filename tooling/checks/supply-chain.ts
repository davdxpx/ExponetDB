/**
 * What this repository runs that it did not write, and how each piece is fixed to one content
 * (threat-model.md T17, attack-tests.md §6). Every function takes text and answers with the
 * problems it found, one line each; `tooling/test/supply-chain.test.ts` applies them to the
 * tracked files. They read lines, not grammars: they keep the ways this repository uses from
 * slipping, and do not replace the review of a workflow or a script. A tag, a version range or a branch is a name its owner can point elsewhere:
 * only a digest, a commit or an integrity hash is a content.
 */
export interface SourceFile {
  readonly path: string
  readonly text: string
}

const isProgram = (file: SourceFile) => file.path.endsWith('.ts')

interface Line {
  readonly at: string
  readonly text: string
}

/** The lines that are not comments, a command continued with `\` joined into one. */
export function codeLines(file: SourceFile): Line[] {
  // `# syntax=` is no comment: BuildKit fetches the image it names.
  const comment = isProgram(file) ? /^\s*(?:\/\/|\/?\*)/ : /^\s*#(?!\s*syntax=)/
  const out: Line[] = []
  let open: Line | undefined
  for (const [i, raw] of file.text.split('\n').entries()) {
    if (comment.test(raw)) continue
    const continues = raw.endsWith('\\')
    const part = continues ? raw.slice(0, -1) : raw
    const line: Line =
      open === undefined
        ? { at: `${file.path}:${i + 1}`, text: part }
        : { at: open.at, text: `${open.text} ${part.trim()}` }
    if (continues) {
      open = line
    } else {
      out.push(line)
      open = undefined
    }
  }
  if (open !== undefined) out.push(open)
  return out
}

/**
 * Beside the commit `bun run boundaries` asks for: every action says its version, and is the
 * same commit everywhere, so that an update reaches every workflow.
 */
export function actionProblems(files: readonly SourceFile[]): string[] {
  const problems: string[] = []
  const commits = new Map<string, string>()
  for (const file of files) {
    for (const [i, line] of file.text.split('\n').entries()) {
      const used = /\buses['"]?\s*:\s*['"]?([\w./-]+)@([0-9a-f]{40})\b(.*)$/.exec(line)
      if (used === null) continue
      const at = `${file.path}:${i + 1}`
      const [, name = '', commit = '', rest = ''] = used
      if (!/# v\d+\.\d+\.\d+/.test(rest)) problems.push(`${at} ${name} does not say its version`)
      const first = commits.get(name) ?? commit
      commits.set(name, first)
      if (first !== commit) problems.push(`${at} ${name} is pinned to two commits`)
    }
  }
  return problems
}

const DIGEST = /@sha256:[0-9a-f]{64}(?![0-9a-f])/
/** `name:tag` or `name:tag@digest`, where the tag starts like a version (`17.11`, `v1.8`, `pg17`). */
const IMAGE =
  /(?<![\w./@-])((?:[a-z0-9.-]+\/)*[a-z0-9-]+):((?:v|pg)?\d[\w.-]*)(@sha256:[0-9a-f]+)?/g
/** What `bun run smoke:image` and CI build themselves. */
const OWN_IMAGE = /^exponetdb(?::\S+)?$/

/** Every container image is named by digest, and one tag has one digest everywhere. */
export function imageProblems(files: readonly SourceFile[]): string[] {
  const problems: string[] = []
  const digests = new Map<string, string>()
  const code = files.map((file) => ({ file, lines: codeLines(file) }))
  for (const { at, text } of code.flatMap((c) => c.lines)) {
    for (const [, name, tag, digest] of text.matchAll(IMAGE)) {
      if (digest === undefined) continue
      const known = digests.get(`${name}:${tag}`) ?? digest
      digests.set(`${name}:${tag}`, known)
      if (known !== digest) problems.push(`${at} ${name}:${tag} has two digests`)
    }
  }
  const names = new Set([...digests.keys()].map((ref) => ref.slice(0, ref.lastIndexOf(':'))))
  for (const { file, lines } of code) {
    const stages = new Set(['scratch'])
    for (const { at, text } of lines) {
      const loose = new Set<string>()
      for (const [, name = '', tag, digest] of text.matchAll(IMAGE)) {
        // `node:v8` is a module of the runtime, `postgres:5432` a host with its port.
        if (names.has(name) && digest === undefined && !/^(?:v8|\d{4,5})$/.test(tag ?? '')) {
          loose.add(`${name}:${tag}`)
        }
      }
      // In a program the other forms are its own words; only the references above count.
      if (!isProgram(file)) {
        for (const ref of namedImages(text)) {
          if (!DIGEST.test(ref) && !OWN_IMAGE.test(ref) && !stages.has(ref.toLowerCase())) {
            loose.add(ref)
          }
        }
        if (runsUnnamedImage(text)) loose.add('the image of a docker command')
        const stage = /^\s*FROM\s.*\sAS\s+(\S+)/i.exec(text)?.[1]
        if (stage !== undefined) stages.add(stage.toLowerCase())
      }
      for (const ref of loose) problems.push(`${at} ${ref} has no digest`)
    }
  }
  return problems
}

/** The images a Dockerfile, a workflow, a Compose file or a script names in one line. */
function namedImages(text: string): string[] {
  const forms = [
    /^\s*FROM\s+(?:--\S+\s+)*(\S+)/i,
    /^\s*#\s*syntax=(\S+)/,
    /\buses['"]?\s*:\s*['"]?docker:\/\/([^\s'"]+)/,
    /^\s*COPY\s.*--from=(\S+)/i,
    /^\s*RUN\s.*--mount=\S*\bfrom=([^,\s]+)/i,
    // `image: true` and `image:` with a job below it name none.
    /(?:^|[\s{,])['"]?(?:image|container)['"]?\s*:\s*['"]?([a-z0-9][^\s'",}]*)/,
    // A variable of a script: `pg_image="postgres:17"`.
    /(?:^|\s)\w*image=['"]?([a-z0-9][^\s'"]*)/i,
  ]
  return forms.flatMap((form) => {
    const ref = form.exec(text)?.[1]
    // The number is a stage of the same Dockerfile; an expression is judged where it is written.
    return ref === undefined || /^(?:\d+|true|false)$|^\$/.test(ref) ? [] : [ref]
  })
}

function runsUnnamedImage(text: string): boolean {
  return (
    /\b(?:docker|podman)\s(?:-\S+\s(?:[^-\s]\S*\s)?)*(?:container\s|image\s)?(?:run|pull|create)\s/.test(
      text,
    ) &&
    !DIGEST.test(text) &&
    // The start of a command kept in an array gets its image where it is used.
    !/=\((?:docker|podman)\s/.test(text) &&
    !/\$\{?\w*image\w*/i.test(text) &&
    !/\sexponetdb:/.test(text)
  )
}

/** Ways to fetch and run something that neither the lockfile nor an exact version fixes. */
const LOOSE_INSTALLS: readonly (readonly [RegExp, string])[] = [
  [/\bbun['",\s]+(?:add|update|x)\b/, 'bun outside the lockfile'],
  [/\b(?:npx|uvx|pipx)\b/, 'a tool outside the lockfile'],
  [/\b(?:pip3?|uv|cargo|gem)\s(?:.*\s)?install\b/, 'a package outside the lockfile'],
  [/\b(?:pnpm|yarn)\s/, 'another package manager'],
  [/\bgit\s(?:.*\s)?clone\b/, 'a clone at whatever commit is there'],
  [/\bgh\srelease\sdownload\b/, 'a release file'],
  [/\bgo\sget\b/, 'a Go module outside go.mod'],
  [/^\s*ADD\s+(?:--\S+\s+)*https?:/i, 'a download into an image'],
]

/**
 * What workflows, scripts and manifests fetch and run: from the lockfile, or in an exact version.
 * `installed` are the commands of the locked packages. Every curl or wget to another host must be
 * one of `downloads`, a list a person looked at.
 */
export function downloadProblems(
  files: readonly SourceFile[],
  installed: ReadonlySet<string>,
  downloads: readonly string[],
): string[] {
  const problems: string[] = []
  for (const { at, text } of files.flatMap(codeLines)) {
    // The name of a step runs nothing.
    if (/^\s*(?:- )?name:/.test(text)) continue
    if (/\bbun['",\s]+(?:install|i|ci)\b/.test(text) && !/--frozen-lockfile\b/.test(text)) {
      problems.push(`${at} bun install without --frozen-lockfile`)
    }
    for (const [form, what] of LOOSE_INSTALLS) if (form.test(text)) problems.push(`${at} ${what}`)
    if (
      /\bnpm\s(?:.*\s)?(?:install|i|ci|add|exec|update)(?![\w-])/.test(text) &&
      !/\s--offline(?:\s|$)/.test(text)
    ) {
      problems.push(`${at} npm without --offline`)
    }
    for (const [, tool = ''] of text.matchAll(/\bbunx\s(?:--bun\s)?([@\w./-]+)/g)) {
      if (!installed.has(tool)) problems.push(`${at} bunx ${tool} is not in the lockfile`)
    }
    for (const [, tool = ''] of text.matchAll(
      /\bgo\s(?:run|install)\s(?:-\S+\s)*([\w.-]+\.[a-z]+\/\S+)/g,
    )) {
      if (!/@v\d+\.\d+\.\d+(?:-[\w.-]+)?\)?$/.test(tool))
        problems.push(`${at} ${tool} has no exact version`)
    }
    if (fetchesUnlisted(text, downloads)) problems.push(`${at} a download nobody listed`)
  }
  return problems
}

/** Whether a command of the line is a curl or wget to a place that is neither this host nor listed. */
function fetchesUnlisted(text: string, downloads: readonly string[]): boolean {
  // Where a command can start; `apt-get install curl` and `command -v curl` only name it.
  const calls = text.split(
    /(?:^|[|;&(`{]|\bRUN\s|\brun:\s|\b(?:do|then|if|sudo|!)\s)\s*(?=(?:curl|wget)\s)/,
  )
  return calls.some((call) => {
    if (!/^(?:curl|wget)\s/.test(call)) return false
    const urls = call.match(/https?:\/\/[^\s'"]+/g) ?? []
    return (
      urls.length === 0 ||
      urls.some(
        (url) =>
          !/^http:\/\/(?:127\.0\.0\.1|localhost)[:/]/.test(url) &&
          !downloads.some((d) => url.startsWith(d)),
      )
    )
  })
}

/** The same for a program that starts such a tool itself: `spawn('npx', …)`. */
export function spawnProblems(
  files: readonly SourceFile[],
  installed: ReadonlySet<string>,
): string[] {
  return files.flatMap((file) =>
    [
      ...file.text.matchAll(/['"`](npx|uvx|pipx?|pip3)(?:['"`]\s*,|\s+\w)/g),
      ...[...file.text.matchAll(/['"`]bunx['"`]\s*,\s*\[\s*(?:'([^']*)'|(\w+))/g)].filter(
        (m) => !installed.has(m[1] ?? ''),
      ),
    ].map((m) => `${file.path} starts ${m[0].replace(/\s+/g, ' ')}`),
  )
}

/** Reads `bun.lock`: JSON with trailing commas. */
export function parseLock(text: string): Record<string, readonly unknown[]> {
  const lock = JSON.parse(text.replace(/,(\s*[}\]])/g, '$1')) as {
    packages?: Record<string, readonly unknown[]>
  }
  return lock.packages ?? {}
}

/** Every package is of this workspace, or an exact version of the npm registry with its hash. */
export function lockProblems(packages: Record<string, readonly unknown[]>): string[] {
  const problems: string[] = []
  for (const [key, entry] of Object.entries(packages)) {
    const resolved = String(entry[0])
    if (/^@exponetdb\/[\w-]+@workspace:(?:apps|packages)\/[\w-]+$/.test(resolved)) continue
    if (resolved === '@exponetdb/tooling@workspace:tooling') continue
    if (!/^(?:@[\w.-]+\/)?[\w.-]+@\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(resolved)) {
      problems.push(`${key}: ${resolved} is not a version of the registry`)
      continue
    }
    // The second field names another registry or a tarball address.
    if (entry[1] !== '') problems.push(`${key}: comes from ${String(entry[1])}`)
    if (!/^sha512-[A-Za-z0-9+/]{86}==$/.test(String(entry.at(-1)))) {
      problems.push(`${key}: has no sha512 integrity`)
    }
  }
  return problems
}

/** A manifest names exact versions, so that a new lockfile cannot pick another one by itself. */
export function manifestProblems(file: SourceFile): string[] {
  const manifest = JSON.parse(file.text) as Record<string, unknown>
  const fields = [
    'dependencies',
    'devDependencies',
    'optionalDependencies',
    'peerDependencies',
    'overrides',
    'resolutions',
  ]
  const problems = fields.flatMap((field) =>
    Object.entries((manifest[field] ?? {}) as Record<string, string>)
      .filter(
        ([, v]) =>
          !/^(?:workspace:\*|(?:npm:(?:@[\w.-]+\/)?[\w.-]+@)?\d+\.\d+\.\d+(?:-[\w.-]+)?)$/.test(v),
      )
      .map(([name, v]) => `${file.path}: ${field} ${name} ${v} is not an exact version`),
  )
  const manager = manifest['packageManager']
  if (manager !== undefined && !/^bun@\d+\.\d+\.\d+$/.test(String(manager))) {
    problems.push(`${file.path}: packageManager ${String(manager)} is not an exact version of bun`)
  }
  return problems
}
