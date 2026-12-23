import type { NodeStatus, Server } from '@exponetdb/sdk/operations'
import { cn, Progress } from '@exponetdb/ui'
import {
  ObservedTime,
  readableValue,
  useLinkComponent,
  useResolvedNow,
} from '@exponetdb/ui-patterns'
import { useQuery } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { t } from '../../lib/i18n/i18n.ts'
import { toReadable } from '../../lib/query/readable.ts'
import { useSettled } from '../fleet/settled.ts'
import type { Level } from '../fleet/verdict.ts'
import { INK, LEVEL_ICON, SEAL } from '../fleet/verdict-card.tsx'
import { clustersQuery, nodeQuery, nodesQuery } from './keys.ts'
import { nodePath } from './model.ts'
import {
  diskLevel,
  hostValues,
  nodeOfServer,
  type ServerAnswer,
  serverAnswer,
} from './server-answer-model.ts'

/**
 * The top of a server's page: how the server is doing, in one sentence with its causes, and under
 * it the load, the memory and the fullest disk its agent reported last, with the time of that
 * report. Values of an agent that went silent stay, as what they are: the last ones.
 */
export function ServerAnswerSection({ server }: { readonly server: Server }): ReactNode {
  const { client } = useApi()
  const nodes = toReadable(useSettled(useQuery(nodesQuery(client))), {
    missing: (v) => (v.nextCursor === null ? undefined : [t('infra.nodes.what')]),
  })
  const own = nodeOfServer(readableValue(nodes)?.items ?? [], server.id)
  return (
    <section
      aria-labelledby="server-answer-title"
      className="flex flex-col gap-5 rounded-lg border border-default bg-surface-100 p-4 sm:p-5"
    >
      <h2 id="server-answer-title" className="sr-only">
        {t('infra.server.answer.title')}
      </h2>
      {/* A failed read stays failed until it answers, for one node: another node starts anew. */}
      <NodeAnswer key={own?.id ?? 'none'} server={server} nodes={nodes} nodeId={own?.id} />
    </section>
  )
}

function NodeAnswer(props: {
  readonly server: Server
  readonly nodes: Parameters<typeof serverAnswer>[0]
  readonly nodeId: string | undefined
}): ReactNode {
  const { client } = useApi()
  const now = useResolvedNow()
  const { server, nodeId } = props
  // Disabled by the query itself while no node is known: an empty id is outside its grammar.
  const node = toReadable(useSettled(useQuery(nodeQuery(client, nodeId ?? ''))))
  const clusters = toReadable(useSettled(useQuery(clustersQuery(client))), {
    missing: (v) => (v.nextCursor === null ? undefined : [t('infra.clusters.what')]),
  })
  const answer = serverAnswer(props.nodes, node, clusters, server.id, now)
  const status = nodeId === undefined ? undefined : readableValue(node)
  const current =
    node.state === 'ready' && (status?.state === 'active' || status?.state === 'degraded')
  return (
    <>
      <Sentence answer={answer} nodeId={nodeId} />
      {status === undefined || status.host === null ? null : (
        <HostTiles node={status} server={server} current={current} />
      )}
    </>
  )
}

function Sentence(props: {
  readonly answer: ServerAnswer
  readonly nodeId: string | undefined
}): ReactNode {
  const Link = useLinkComponent()
  const { answer } = props
  const Icon = LEVEL_ICON[answer.level]
  const agent = props.nodeId === undefined ? undefined : nodePath(props.nodeId)
  return (
    <div className="flex items-start gap-3" data-slot="server-answer" data-level={answer.level}>
      <span
        aria-hidden="true"
        className={cn(
          'flex size-9 shrink-0 items-center justify-center rounded-full',
          SEAL[answer.level],
        )}
      >
        <Icon
          className={cn(
            'size-5',
            answer.level === 'loading' && 'animate-spin motion-reduce:animate-none',
          )}
          strokeWidth={1.75}
        />
      </span>
      <div className="flex min-w-0 flex-col gap-1">
        <p aria-live="polite" className="m-0 text-base font-medium">
          {t(answer.text)}
        </p>
        {answer.level === 'ok' ? (
          <p className="m-0 text-sm text-foreground-light">{t('infra.server.answer.okLimits')}</p>
        ) : null}
        {answer.causes.length === 0 ? null : (
          <ul
            aria-label={t('infra.server.answer.causes')}
            className="m-0 flex list-none flex-col gap-0.5 p-0 text-sm"
          >
            {answer.causes.map((cause) => (
              <li key={cause.text}>{t(cause.text)}</li>
            ))}
          </ul>
        )}
        {answer.text === 'infra.server.answer.noAgent' ? (
          <a href="#server-enroll" className="self-start rounded-sm text-sm underline focus-ring">
            {t('infra.enroll.title')}
          </a>
        ) : agent === undefined ? null : (
          <Link href={agent} className="self-start rounded-sm text-sm underline focus-ring">
            {t('infra.server.answer.openAgent')}
          </Link>
        )}
      </div>
    </div>
  )
}

const gib = (bytes: number): string => (bytes / 1024 ** 3).toFixed(1)

function HostTiles(props: {
  readonly node: NodeStatus
  readonly server: Server
  /** The report is recent: only then does a full disk carry its color. */
  readonly current: boolean
}): ReactNode {
  const { load, memoryBytes, diskPercent } = hostValues(props.node.host)
  const facts = props.server.observedFacts
  const total = facts === null || facts.memoryBytes <= 0 ? undefined : facts.memoryBytes
  const disk = diskPercent === undefined || !props.current ? 'ok' : diskLevel(diskPercent)
  return (
    <div className="flex flex-col gap-3">
      <dl className="m-0 grid grid-cols-1 gap-4 sm:grid-cols-3" data-slot="server-host">
        <Tile
          id="load"
          label={t('infra.server.host.load')}
          value={load?.toFixed(2)}
          note={facts === null ? undefined : t('infra.server.host.cpus', { count: facts.cpus })}
        />
        <Tile
          id="memory"
          label={t('infra.server.host.memory')}
          value={
            memoryBytes === undefined
              ? undefined
              : t('infra.server.host.gib', { gib: gib(memoryBytes) })
          }
          note={
            total === undefined ? undefined : t('infra.server.host.ofTotal', { total: gib(total) })
          }
          percent={
            memoryBytes === undefined || total === undefined
              ? undefined
              : (100 * memoryBytes) / total
          }
        />
        <Tile
          id="disk"
          label={t('infra.server.host.disk')}
          value={
            diskPercent === undefined
              ? undefined
              : t('infra.server.host.percent', {
                  // Rounded down: a disk is never shown at a limit it has not reached.
                  percent: Math.floor(diskPercent),
                })
          }
          percent={diskPercent}
          level={disk}
        />
      </dl>
      <p className="m-0 text-xs text-foreground-light">
        {props.current ? t('infra.server.host.reported') : t('infra.server.host.lastReported')}{' '}
        <ObservedTime observedAt={props.node.observedAt} withDate={!props.current} />
      </p>
    </div>
  )
}

const BAR: Readonly<Partial<Record<Level, string>>> = {
  attention: '[&>*]:bg-warning',
  problem: '[&>*]:bg-destructive',
}

function Tile(props: {
  readonly id: string
  readonly label: string
  /** Absent: the agent did not report it, which is said and never drawn as zero. */
  readonly value: string | undefined
  readonly note?: string | undefined
  readonly percent?: number | undefined
  readonly level?: Level
}): ReactNode {
  const level = props.level ?? 'ok'
  return (
    <div className="flex min-w-0 flex-col gap-1.5" data-host-value={props.id} data-level={level}>
      <dt className="text-sm text-foreground-light">{props.label}</dt>
      <dd className="m-0 flex flex-col gap-2">
        {props.value === undefined ? (
          <span className="text-sm">{t('infra.node.host.none')}</span>
        ) : (
          <span className="flex flex-wrap items-baseline gap-x-1.5">
            <span
              className={cn(
                'text-xl font-medium tabular-nums',
                level === 'ok' ? undefined : INK[level],
              )}
            >
              {props.value}
            </span>
            {props.note === undefined ? null : (
              <span className="text-sm text-foreground-light">{props.note}</span>
            )}
          </span>
        )}
        {props.percent === undefined ? null : (
          <Progress aria-label={props.label} value={props.percent} className={BAR[level]} />
        )}
      </dd>
    </div>
  )
}
