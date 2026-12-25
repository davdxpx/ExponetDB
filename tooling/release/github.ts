/**
 * The few GitHub REST calls of the release train and the pull-request checks.
 * Plain `fetch`, no SDK; the token comes from the workflow (the exponet-bot
 * installation token, or `github.token` as the fallback). Every failed call
 * throws with the method, path and status: a failed read is never an empty list.
 */

export class GitHubError extends Error {
  readonly status: number
  readonly method: string
  readonly path: string

  constructor(status: number, method: string, path: string, body: string) {
    super(`GitHub ${method} ${path}: ${status} ${body.slice(0, 300)}`)
    this.status = status
    this.method = method
    this.path = path
  }
}

/** A file of a release. `state` is `uploaded` once complete; an upload that broke off leaves `starter`. */
export interface ReleaseAsset {
  readonly id: number
  readonly name: string
  readonly state: string
  readonly size: number
  /** `sha256:<hex>`, computed by GitHub; absent on assets older than that feature. */
  readonly digest?: string | null
}

export interface Release {
  readonly id: number
  readonly tag_name: string
  readonly name: string | null
  readonly body: string | null
  readonly draft: boolean
  readonly prerelease: boolean
  readonly html_url: string
  readonly assets?: readonly ReleaseAsset[]
}

export interface Label {
  readonly name: string
  readonly color: string
  readonly description: string | null
}

export class GitHub {
  readonly #token: string
  readonly #repo: string
  readonly #api: string
  readonly #uploads: string
  readonly #fetch: typeof fetch

  constructor(options: {
    token: string
    repository: string
    api?: string
    uploads?: string
    fetch?: typeof fetch
  }) {
    this.#token = options.token
    this.#repo = options.repository
    this.#api = options.api ?? 'https://api.github.com'
    this.#uploads = options.uploads ?? 'https://uploads.github.com'
    this.#fetch = options.fetch ?? fetch
  }

  get repository(): string {
    return this.#repo
  }

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const url = path.startsWith('/repos/') || path.startsWith('/') ? `${this.#api}${path}` : path
    const init: RequestInit = {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${this.#token}`,
        'x-github-api-version': '2022-11-28',
        'user-agent': 'exponetdb-release-train',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }
    const res = await this.#fetch(url, init)
    const text = await res.text()
    if (!res.ok) throw new GitHubError(res.status, method, path, text)
    return (text.length === 0 ? undefined : JSON.parse(text)) as T
  }

  r(path: string): string {
    return `/repos/${this.#repo}${path}`
  }

  /** Every page of a list endpoint (`per_page=100&page=N`; never trusts a single page). */
  async all<T>(path: string): Promise<T[]> {
    const out: T[] = []
    for (let page = 1; page <= 50; page++) {
      const sep = path.includes('?') ? '&' : '?'
      const items = await this.request<T[]>('GET', `${path}${sep}per_page=100&page=${page}`)
      out.push(...items)
      if (items.length < 100) return out
    }
    throw new Error(`GitHub GET ${path}: more than 50 pages`)
  }

  listReleases(): Promise<Release[]> {
    return this.all<Release>(this.r('/releases'))
  }

  createRelease(input: {
    tag_name: string
    name: string
    body: string
    draft: boolean
    prerelease: boolean
    target_commitish?: string
    make_latest?: 'true' | 'false'
  }): Promise<Release> {
    return this.request('POST', this.r('/releases'), input)
  }

  updateRelease(
    id: number,
    input: Partial<{
      tag_name: string
      name: string
      body: string
      draft: boolean
      prerelease: boolean
      target_commitish: string
      make_latest: 'true' | 'false'
    }>,
  ): Promise<Release> {
    return this.request('PATCH', this.r(`/releases/${id}`), input)
  }

  /** One release as it is now, or `undefined` when it was deleted meanwhile. */
  async getRelease(id: number): Promise<Release | undefined> {
    try {
      return await this.request<Release>('GET', this.r(`/releases/${id}`))
    } catch (e) {
      if (e instanceof GitHubError && e.status === 404) return undefined
      throw e
    }
  }

  deleteRelease(id: number): Promise<void> {
    return this.request('DELETE', this.r(`/releases/${id}`))
  }

  /** Uploads one file to a release; GitHub refuses a name that exists (422). */
  async uploadAsset(release: number, name: string, content: Uint8Array): Promise<ReleaseAsset> {
    const path = `${this.r(`/releases/${release}/assets`)}?name=${encodeURIComponent(name)}`
    const res = await this.#fetch(`${this.#uploads}${path}`, {
      method: 'POST',
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${this.#token}`,
        'x-github-api-version': '2022-11-28',
        'user-agent': 'exponetdb-release-train',
        'content-type': 'application/octet-stream',
      },
      body: content as Uint8Array<ArrayBuffer>,
    })
    const text = await res.text()
    if (!res.ok) throw new GitHubError(res.status, 'POST', path, text)
    return JSON.parse(text) as ReleaseAsset
  }

  deleteAsset(id: number): Promise<void> {
    return this.request('DELETE', this.r(`/releases/assets/${id}`))
  }

  async labelsOf(issue: number): Promise<string[]> {
    const labels = await this.all<Label>(this.r(`/issues/${issue}/labels`))
    return labels.map((l) => l.name)
  }

  /** Open issues with a label (pull requests excluded). */
  async openIssuesLabeled(label: string): Promise<{ number: number; title: string }[]> {
    const items = await this.all<{ number: number; title: string; pull_request?: unknown }>(
      this.r(`/issues?state=open&labels=${encodeURIComponent(label)}`),
    )
    return items.filter((i) => i.pull_request === undefined)
  }

  async getRef(ref: string): Promise<string | undefined> {
    try {
      const r = await this.request<{ object: { sha: string } }>('GET', this.r(`/git/ref/${ref}`))
      return r.object.sha
    } catch (e) {
      if (e instanceof GitHubError && e.status === 404) return undefined
      throw e
    }
  }

  /** Whether a commit or tag is part of the history of `branch`, as GitHub has it now. */
  async isOnBranch(ref: string, branch: string): Promise<boolean> {
    const r = await this.request<{ status: string }>(
      'GET',
      this.r(`/compare/${encodeURIComponent(branch)}...${encodeURIComponent(ref)}?per_page=1`),
    )
    return r.status === 'behind' || r.status === 'identical'
  }

  /** The commit a tag names now, also through an annotated tag. */
  async commitOfTag(tag: string): Promise<string> {
    const path = `/commits/${encodeURIComponent(`tags/${tag}`)}`
    return (await this.request<{ sha: string }>('GET', this.r(path))).sha
  }

  createRef(ref: string, sha: string): Promise<unknown> {
    return this.request('POST', this.r('/git/refs'), { ref: `refs/${ref}`, sha })
  }

  /** Moves a branch; `force: false` so a moved branch is a 422, never a lost commit. */
  updateRef(ref: string, sha: string): Promise<unknown> {
    return this.request('PATCH', this.r(`/git/refs/${ref}`), { sha, force: false })
  }

  async commitTree(sha: string): Promise<string> {
    const c = await this.request<{ tree: { sha: string } }>('GET', this.r(`/git/commits/${sha}`))
    return c.tree.sha
  }

  async createTree(baseTree: string, files: Record<string, string>): Promise<string> {
    const tree = Object.entries(files).map(([path, content]) => ({
      path,
      mode: '100644',
      type: 'blob',
      content,
    }))
    const r = await this.request<{ sha: string }>('POST', this.r('/git/trees'), {
      base_tree: baseTree,
      tree,
    })
    return r.sha
  }

  /**
   * A commit through the API. Without `author` GitHub authors and signs it as
   * the token's identity (the exponet-bot app), so it shows as verified.
   */
  async createCommit(input: {
    message: string
    tree: string
    parents: string[]
    author?: { name: string; email: string }
  }): Promise<{ sha: string; verified: boolean }> {
    const r = await this.request<{ sha: string; verification?: { verified: boolean } }>(
      'POST',
      this.r('/git/commits'),
      input,
    )
    return { sha: r.sha, verified: r.verification?.verified === true }
  }

  /** The pull requests whose merge produced a commit. */
  pullsOfCommit(sha: string): Promise<
    {
      number: number
      title: string
      labels: Label[]
      merged_at: string | null
      merge_commit_sha: string | null
    }[]
  > {
    return this.request('GET', this.r(`/commits/${sha}/pulls`))
  }

  /** The newest push run of a workflow for one commit, if any. */
  async workflowRun(
    workflowFile: string,
    sha: string,
  ): Promise<{ status: string; conclusion: string | null; html_url: string } | undefined> {
    const r = await this.request<{
      workflow_runs: { status: string; conclusion: string | null; html_url: string }[]
    }>(
      'GET',
      this.r(`/actions/workflows/${workflowFile}/runs?head_sha=${sha}&event=push&per_page=5`),
    )
    return r.workflow_runs[0]
  }

  /** The newest scheduled runs of a workflow on a branch, the newest first, whatever their state. */
  async scheduledRuns(
    workflowFile: string,
    branch: string,
  ): Promise<{ id: number; head_sha: string; html_url: string; conclusion: string | null }[]> {
    const r = await this.request<{
      workflow_runs: {
        id: number
        head_sha: string
        html_url: string
        conclusion: string | null
      }[]
    }>(
      'GET',
      this.r(`/actions/workflows/${workflowFile}/runs?event=schedule&branch=${branch}&per_page=5`),
    )
    return r.workflow_runs
  }

  /** The steps of a run's jobs (its last attempt) with their results. */
  async runSteps(runId: number): Promise<{ name: string; conclusion: string | null }[]> {
    const r = await this.request<{
      jobs: { steps?: { name: string; conclusion: string | null }[] }[]
    }>('GET', this.r(`/actions/runs/${runId}/jobs?per_page=100`))
    return r.jobs.flatMap((j) => j.steps ?? [])
  }
}
