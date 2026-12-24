import type { Cluster } from '@exponetdb/sdk/operations'
import {
  Button,
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@exponetdb/ui'
import {
  Admonition,
  NotPermittedState,
  ObservedTime,
  ReadableView,
  UntrustedName,
  useLinkComponent,
} from '@exponetdb/ui-patterns'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import type { ResponseOf } from '../../lib/api/client.ts'
import { useApi } from '../../lib/api/context.tsx'
import { withReauth } from '../../lib/api/reauth.ts'
import { describeError, t } from '../../lib/i18n/i18n.ts'
import { classifyFailure } from '../../lib/query/errors.ts'
import { toReadable } from '../../lib/query/readable.ts'
import { useMe } from '../../lib/session/guard.tsx'
import { holdsForAll } from '../../lib/session/holds-at.ts'
import { operationPath, TERMINAL_STATES } from '../changes/model.ts'
import { formatBytes } from '../wave9/model.ts'
import { clusterReplicationQuery, infraKeys } from './keys.ts'
import { lagText, serverPath } from './model.ts'

type ClusterServer = ResponseOf<'getClusterReplication'>['servers'][number]

/**
 * The servers of a cluster side by side (ADR-0043 §8): what the registry says each one is, and
 * what its own node last said, with the time of that answer. Nothing here reads a server by
 * itself; "Check now" asks every node that is there. A lag nobody knows is never shown as 0.
 */
export function ClusterServers({ cluster }: { readonly cluster: Cluster }): ReactNode {
  const { client } = useApi()
  const replication = useQuery(clusterReplicationQuery(client, cluster.id))
  if (replication.isError && classifyFailure(replication.error).kind === 'not_permitted') {
    return (
      <NotPermittedState
        what={t('infra.replication.title')}
        permission="nodes.read"
        headingLevel={3}
      />
    )
  }
  return (
    <ReadableView
      readable={toReadable(replication, {
        missing: (v) => (v.truncated ? [t('infra.replication.more')] : undefined),
      })}
      what={t('infra.replication.title')}
      onRetry={() => void replication.refetch()}
      onRefresh={() => void replication.refetch()}
      busy={replication.isFetching}
      headingLevel={3}
      ready={(v) => {
        const lower = [...new Set(v.servers.flatMap((s) => s.comparison?.lowerSettings ?? []))]
        return (
          <div className="flex flex-col gap-3">
            {v.servers.some((server) => server.state === 'unexpected_role') ? (
              <Admonition
                type="warning"
                title={t('infra.replication.unexpected.title')}
                description={t('infra.replication.unexpected.body')}
              />
            ) : null}
            {v.servers.some((server) => server.state === 'other_timeline') ? (
              <Admonition
                type="warning"
                title={t('infra.replication.timelines.title')}
                description={t('infra.replication.timelines.body')}
              />
            ) : null}
            {v.servers.some((s) => s.state === 'streaming' && s.comparison?.follows === 'no') ? (
              <Admonition
                type="warning"
                title={t('infra.replication.foreign.title')}
                description={t('infra.replication.foreign.body')}
              />
            ) : null}
            {lower.length > 0 ? (
              <Admonition
                type="warning"
                title={t('infra.replication.settings.title')}
                description={t('infra.replication.settings.body', { settings: lower.join(', ') })}
              />
            ) : null}
            <ServerTable servers={v.servers} />
            {v.servers.some((server) => server.heldAs === 'member') ? null : (
              <p className="text-sm text-foreground-light">{t('infra.replication.alone')}</p>
            )}
            <CheckNow clusterId={cluster.id} servers={v.servers} />
          </div>
        )
      }}
    />
  )
}

/** Streaming, and from whom: only what the primary's own answer proves (ADR-0043 §7). */
function streamingKey(c: ClusterServer['comparison']) {
  if (c?.follows === 'yes') return 'infra.replication.follows.yes'
  if (c?.follows === 'no') return 'infra.replication.follows.no'
  return c === null ? 'infra.replication.state.streaming' : 'infra.replication.follows.unknown'
}

/** What the server said, in words; what it said against the registry comes first. */
function answerOf({ readable, nodeId, state, observation, comparison }: ClusterServer): string {
  if (readable && nodeId === null) return t('infra.replication.noNode')
  if (observation === null) return t('infra.replication.state.not_checked')
  if (state === 'unexpected_role') return t(`infra.replication.says.${observation.role}`)
  const said = t(
    state === 'streaming' ? streamingKey(comparison) : `infra.replication.state.${state}`,
  )
  return observation.replayPaused ? t('infra.replication.paused', { state: said }) : said
}

/** The name is text from the registry; a server the reader may not see shows its id instead. */
function ServerName({ server }: { readonly server: ClusterServer }): ReactNode {
  return server.serverName === null ? (
    <>
      <code className="font-mono text-xs">{server.serverId}</code> {t('infra.replication.hidden')}
    </>
  ) : (
    <UntrustedName name={server.serverName} label={t('infra.replication.column.server')} />
  )
}

function Fact({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <>
      <dt className="text-foreground-light">{label}</dt>
      <dd className="m-0 min-w-0 whitespace-normal">{children}</dd>
    </>
  )
}

function ServerTable({ servers }: { readonly servers: readonly ClusterServer[] }): ReactNode {
  const Link = useLinkComponent()
  return (
    <Table>
      <TableCaption className="sr-only">{t('infra.replication.title')}</TableCaption>
      <TableHeader>
        <TableRow>
          <TableHead scope="col">{t('infra.replication.column.server')}</TableHead>
          <TableHead scope="col" className="hidden lg:table-cell">
            {t('infra.replication.column.role')}
          </TableHead>
          <TableHead scope="col" className="hidden lg:table-cell">
            {t('infra.replication.column.state')}
          </TableHead>
          <TableHead scope="col" className="hidden lg:table-cell">
            {t('infra.replication.column.behind')}
          </TableHead>
          <TableHead scope="col" className="hidden lg:table-cell">
            {t('infra.replication.column.position')}
          </TableHead>
          <TableHead scope="col" className="hidden lg:table-cell">
            {t('infra.replication.column.checked')}
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {servers.map((server) => {
          const href = server.readable ? serverPath(server.serverId) : undefined
          const name = <ServerName server={server} />
          const seen = server.observation
          const role = t(`infra.replication.role.${server.heldAs}`)
          const behind =
            seen === null || seen.role === 'primary'
              ? '–'
              : (lagText(seen, formatBytes) ?? t('infra.value.notKnown'))
          const position =
            seen === null ? (
              '–'
            ) : (
              <span className="text-xs">
                <code className="font-mono">{seen.positionLsn ?? t('infra.value.notKnown')}</code>{' '}
                <span className="block whitespace-nowrap">
                  {t('infra.replication.timeline', { timeline: seen.timeline })}
                </span>
              </span>
            )
          const checked =
            seen === null ? '–' : <ObservedTime observedAt={seen.observedAt} withDate />
          return (
            <TableRow key={server.serverId} data-server={server.serverId} data-state={server.state}>
              <TableCell>
                {href === undefined ? (
                  name
                ) : (
                  <Link href={href} className="rounded-sm text-primary underline focus-ring">
                    {name}
                  </Link>
                )}
                {/* On a phone or a tablet the row is one block: nothing that decides is a swipe away. */}
                <dl className="m-0 mt-2 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm lg:hidden">
                  <Fact label={t('infra.replication.column.role')}>{role}</Fact>
                  <Fact label={t('infra.replication.column.state')}>{answerOf(server)}</Fact>
                  <Fact label={t('infra.replication.column.behind')}>{behind}</Fact>
                  <Fact label={t('infra.replication.column.position')}>{position}</Fact>
                  <Fact label={t('infra.replication.column.checked')}>{checked}</Fact>
                </dl>
              </TableCell>
              <TableCell className="hidden lg:table-cell">{role}</TableCell>
              <TableCell className="hidden lg:table-cell">{answerOf(server)}</TableCell>
              <TableCell className="hidden lg:table-cell">{behind}</TableCell>
              <TableCell className="hidden lg:table-cell">{position}</TableCell>
              <TableCell className="hidden lg:table-cell">{checked}</TableCell>
            </TableRow>
          )
        })}
      </TableBody>
    </Table>
  )
}

/** A server that gave no new answer: its row still shows the one before. */
interface Problem {
  readonly server: ClusterServer
  readonly reason: string
  /** The page of the operation that asked, which says why; absent when none was accepted. */
  readonly href?: string | undefined
}

const REPLICATION_INSPECT = 'replication.inspect@1'
const ANSWER_POLL_MS = 1000
const ANSWER_TRIES = 60
const PRIMARY_FIRST_MS = 15_000

function CheckNow({
  clusterId,
  servers,
}: {
  readonly clusterId: string
  readonly servers: readonly ClusterServer[]
}): ReactNode {
  const { client, confirmIdentity } = useApi()
  const queryClient = useQueryClient()
  const me = useMe()
  const Link = useLinkComponent()
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('')
  const [problems, setProblems] = useState<readonly Problem[]>([])
  const left = useRef(false)
  useEffect(() => {
    left.current = false
    return () => {
      left.current = true
    }
  }, [])
  if (!holdsForAll(me, 'nodes.plan')) return null
  const reachable = servers.filter((server) => server.nodeId !== null)
  if (reachable.length === 0) return null

  const ask = (server: ClusterServer) =>
    withReauth(client, confirmIdentity, () =>
      client.operation('inspectNode', {
        params: { nodeId: server.nodeId ?? '' },
        body: { capability: REPLICATION_INSPECT, clusterId, args: {} },
      }),
    )
  // Accepted is not answered: a server whose PostgreSQL is down, for one, fails here, not in `ask`.
  const answer = async (operation: Awaited<ReturnType<typeof ask>>): Promise<string | null> => {
    let { state } = operation
    for (let i = 0; i < ANSWER_TRIES && !TERMINAL_STATES.has(state); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, ANSWER_POLL_MS))
      state = (await client.operation('getOperation', { params: { operationId: operation.id } }))
        .state
    }
    if (state === 'succeeded') return null
    return t(
      TERMINAL_STATES.has(state)
        ? 'infra.replication.check.unread'
        : 'infra.replication.check.late',
    )
  }
  const check = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setProblems([])
    setStatus(t('infra.replication.check.asking'))
    const failed: Problem[] = []
    const waiting: Promise<void>[] = []
    let answered = 0
    // Asked one after the other, so a proof given once holds for the rest; awaited together.
    for (const server of reachable) {
      if (left.current) return
      try {
        const operation = await ask(server)
        const href = operationPath(operation.id)
        const settled = answer(operation).then(
          (reason) => {
            if (reason === null) answered += 1
            else failed.push({ server, reason, href })
          },
          (error: unknown) => void failed.push({ server, reason: describeError(error), href }),
        )
        // A standby is compared with what the primary had written before; one that hangs is not
        // waited for much longer than an answer takes.
        if (server.heldAs === 'primary') {
          await Promise.race([settled, new Promise((r) => setTimeout(r, PRIMARY_FIRST_MS))])
        }
        waiting.push(settled)
      } catch (error) {
        failed.push({ server, reason: describeError(error) })
      }
    }
    await Promise.all(waiting)
    await queryClient.invalidateQueries({ queryKey: infraKeys.replication(clusterId) })
    setStatus(t('infra.replication.check.answered', { n: answered, of: reachable.length }))
    setProblems(failed)
    setBusy(false)
  }
  return (
    <div className="flex flex-col items-start gap-1">
      <Button type="button" variant="default" size="small" loading={busy} onClick={check}>
        {t('infra.replication.check')}
      </Button>
      <p className="status text-sm" role="status">
        {status}
      </p>
      <div className="alert text-sm text-destructive" role="alert">
        {problems.map(({ server, reason, href }) => (
          <p key={server.serverId}>
            <ServerName server={server} />: {t('infra.replication.check.failed', { reason })}
            {href === undefined ? null : (
              <>
                {' '}
                <Link href={href} className="rounded-sm underline focus-ring">
                  {t('infra.enroll.tokens.openOperation')}
                </Link>
              </>
            )}
          </p>
        ))}
      </div>
    </div>
  )
}
