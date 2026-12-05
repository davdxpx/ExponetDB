import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkGoldenHistory } from '../checks/golden-history.ts'
import { GitHub, GitHubError } from '../release/github.ts'
import { COMMENT_MARKER, evaluate, type PrCommit, type PrFile, renderComment } from './quality.ts'

/**
 * The PR checks of `.github/workflows/pr-quality.yml`: reads the pull request
 * of the event, evaluates it (quality.ts), sets the derived labels, keeps one
 * comment up to date and fails when a check fails.
 *
 * The labels and the comment are best effort: a token without write access
 * (a pull request from a fork) only warns, the verdict is still the exit code.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

interface Event {
  pull_request: {
    number: number
    title: string
    body: string | null
    draft: boolean
    base: { ref: string; sha: string }
    labels: { name: string }[]
  }
}

async function run(env: NodeJS.ProcessEnv): Promise<number> {
  const token = env['GITHUB_TOKEN'] ?? ''
  const repository = env['GITHUB_REPOSITORY'] ?? ''
  const eventPath = env['GITHUB_EVENT_PATH'] ?? ''
  if (token === '' || repository === '' || eventPath === '') {
    throw new Error('needs GITHUB_TOKEN, GITHUB_REPOSITORY and GITHUB_EVENT_PATH')
  }
  const event = JSON.parse(readFileSync(eventPath, 'utf8')) as Event
  const gh = new GitHub({ token, repository })
  const pr = event.pull_request
  // Title, body, draft state and labels as they are now, not as the event saw them.
  const current = await gh.request<Event['pull_request']>('GET', gh.r(`/pulls/${pr.number}`))

  const files = (
    await gh.all<{
      filename: string
      status: string
      additions: number
      deletions: number
      previous_filename?: string
    }>(gh.r(`/pulls/${pr.number}/files`))
  ).map(
    (f): PrFile => ({
      filename: f.filename,
      status: f.status,
      additions: f.additions,
      deletions: f.deletions,
      previousFilename: f.previous_filename,
    }),
  )
  const commits = (
    await gh.all<{
      sha: string
      commit: {
        message: string
        author: { name: string; email: string }
        committer: { name: string }
      }
    }>(gh.r(`/pulls/${pr.number}/commits`))
  ).map(
    (c): PrCommit => ({
      sha: c.sha,
      message: c.commit.message,
      authorName: c.commit.author.name,
      authorEmail: c.commit.author.email,
      committerName: c.commit.committer.name,
    }),
  )
  const history = checkGoldenHistory(ROOT, current.base.sha)
  const result = evaluate({
    title: current.title,
    body: current.body ?? '',
    draft: current.draft,
    baseRef: current.base.ref,
    labels: current.labels.map((l) => l.name),
    files,
    commits,
    frozenProblems: history.ok ? [] : history.problems,
  })

  const comment = renderComment(result, current.draft)
  console.log(comment)
  const summary = env['GITHUB_STEP_SUMMARY']
  if (summary !== undefined && summary !== '') {
    const { appendFileSync } = await import('node:fs')
    appendFileSync(summary, `${comment}\n`)
  }

  try {
    if (result.add.length > 0) {
      await gh.request('POST', gh.r(`/issues/${pr.number}/labels`), { labels: result.add })
    }
    for (const name of result.remove) {
      await gh.request('DELETE', gh.r(`/issues/${pr.number}/labels/${encodeURIComponent(name)}`))
    }
    const comments = await gh.all<{ id: number; body: string }>(
      gh.r(`/issues/${pr.number}/comments`),
    )
    const mine = comments.find((c) => c.body.startsWith(COMMENT_MARKER))
    if (mine === undefined) {
      await gh.request('POST', gh.r(`/issues/${pr.number}/comments`), { body: comment })
    } else if (mine.body !== comment) {
      await gh.request('PATCH', gh.r(`/issues/comments/${mine.id}`), { body: comment })
    }
  } catch (e) {
    if (e instanceof GitHubError && (e.status === 403 || e.status === 404)) {
      console.log(
        `::warning::labels and comment not written (${e.status}); the verdict below still counts`,
      )
    } else {
      throw e
    }
  }

  for (const f of result.findings) {
    console.log(`::${f.level}::[${f.check}] ${f.message.replace(/\n/g, '%0A')}`)
  }
  return result.findings.some((f) => f.level === 'error') ? 1 : 0
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  run(process.env).then(
    (code) => process.exit(code),
    (e: unknown) => {
      console.error(e instanceof Error ? e.message : e)
      process.exit(1)
    },
  )
}
