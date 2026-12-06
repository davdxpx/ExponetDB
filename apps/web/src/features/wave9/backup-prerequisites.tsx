import type { Node } from '@exponetdb/sdk/operations'
import { useQuery } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { describeError, type MessageKey, t } from '../../lib/i18n/i18n.ts'
import { clusterQuery, nodesQuery } from '../infrastructure/keys.ts'
import { knownNodeState, nodePath, serverPath } from '../infrastructure/model.ts'
import { ObjectLink } from '../infrastructure/parts.tsx'
import { repositoriesQuery } from './keys.ts'
import { observedRepositories, runnableRepositories, type Tone } from './model.ts'

/** What the server's `backup.run` plan requires of the serving node (packages/backups RUN_CAPABILITIES). */
export const BACKUP_CAPABILITIES = [
  { name: 'backup.run', major: 1 },
  { name: 'run.status', major: 1 },
  { name: 'backup.list', major: 1 },
] as const

const SERVING: ReadonlySet<string> = new Set(['active', 'degraded'])
/** States of a node that no longer belongs to the server. */
const GONE: ReadonlySet<string> = new Set(['revoked', 'decommissioned'])

type StepState = 'met' | 'missing' | 'unknown'

const STATE_TONE: Readonly<Record<StepState, Tone>> = {
  met: 'good',
  missing: 'bad',
  unknown: 'neutral',
}
/** The word carries the state; the color only helps, and unknown is never green (web-ux §4.5). */
const STATE_CLASS: Readonly<Record<StepState, string>> = {
  met: 'text-success',
  missing: 'text-destructive',
  unknown: 'text-foreground-light',
}
const STATE_KEY: Readonly<Record<StepState, MessageKey>> = {
  met: 'backupPrereq.state.met',
  missing: 'backupPrereq.state.missing',
  unknown: 'backupPrereq.state.unknown',
}

/** The node on a server that serves it best: a serving one first, then any not gone. */
export function nodeOnServer(nodes: readonly Node[], serverId: string): Node | undefined {
  const here = nodes.filter((node) => node.serverId === serverId && !GONE.has(node.state))
  return here.find((node) => SERVING.has(node.state)) ?? here[0]
}

/** The backup capabilities the node does not offer (by name and major version). */
export function missingCapabilities(node: Node): readonly string[] {
  return BACKUP_CAPABILITIES.filter(
    (wanted) =>
      !node.capabilities.some((cap) => cap.name === wanted.name && cap.major === wanted.major),
  ).map((wanted) => `${wanted.name}@${wanted.major}`)
}

/**
 * The prerequisites of backups on a cluster (UXT-2 F3): a node agent serving
 * the cluster's server, its backup capabilities, an adopted repository, and
 * the server's backup execution setting, which the Web App cannot read and
 * says so. Each line comes from a read made now; a failed read is "not known",
 * never "missing". Links go to the steps that exist; what the Web App cannot
 * do yet is said at the end.
 */
export function BackupPrerequisites({ clusterId }: { readonly clusterId: string }): ReactNode {
  const { client } = useApi()
  const cluster = useQuery(clusterQuery(client, clusterId))
  const nodes = useQuery(nodesQuery(client))
  const repositories = useQuery(repositoriesQuery(client, clusterId))

  const serverId = cluster.data?.serverId
  let node: Node | undefined
  let nodeStep: { state: StepState; text: ReactNode } | undefined
  if (cluster.isError) {
    nodeStep = {
      state: 'unknown',
      text: t('backupPrereq.node.unknown', { reason: describeError(cluster.error) }),
    }
  } else if (cluster.data === undefined) {
    nodeStep = undefined
  } else if (serverId === null || serverId === undefined) {
    nodeStep = { state: 'missing', text: t('backupPrereq.node.noServer') }
  } else if (nodes.isError) {
    nodeStep = {
      state: 'unknown',
      text: t('backupPrereq.node.unknown', { reason: describeError(nodes.error) }),
    }
  } else if (nodes.data !== undefined) {
    node = nodeOnServer(nodes.data.items, serverId)
    const serverLink = (
      <ObjectLink href={serverPath(serverId)} text={serverId} label={t('backupPrereq.node.link')} />
    )
    if (node === undefined) {
      nodeStep =
        nodes.data.nextCursor !== null
          ? { state: 'unknown', text: t('backupPrereq.node.truncated') }
          : {
              state: 'missing',
              text: (
                <>
                  {t('backupPrereq.node.missing')} {serverLink}
                </>
              ),
            }
    } else {
      const state = t(`infra.node.state.${knownNodeState(node.state)}`)
      const link = <ObjectLink href={nodePath(node.id)} text={node.id} label={node.id} />
      nodeStep = SERVING.has(node.state)
        ? {
            state: 'met',
            text: (
              <>
                {t('backupPrereq.node.met', { state })} {link}
              </>
            ),
          }
        : {
            state: 'missing',
            text: (
              <>
                {t('backupPrereq.node.notServing', { state })} {link}
              </>
            ),
          }
    }
  }

  const missing = node === undefined ? undefined : missingCapabilities(node)
  const all = BACKUP_CAPABILITIES.map((c) => `${c.name}@${c.major}`).join(', ')
  const capabilityStep: { state: StepState; text: string } =
    missing === undefined
      ? { state: 'unknown', text: t('backupPrereq.capability.waiting') }
      : missing.length === 0
        ? { state: 'met', text: t('backupPrereq.capability.met', { list: all }) }
        : {
            state: 'missing',
            text: t('backupPrereq.capability.missing', { list: missing.join(', ') }),
          }

  const listed = repositories.data?.repositories
  const runnable = listed === undefined ? undefined : runnableRepositories(listed)
  const observed = listed === undefined ? undefined : observedRepositories(listed)
  const readFailed = repositories.isError
    ? {
        state: 'unknown' as const,
        text: t('backupPrereq.repository.unknown', { reason: describeError(repositories.error) }),
      }
    : undefined
  // The same predicate as "Plan a backup run" (REV-WEB1 R2-2): runs need a repository with runs allowed.
  const repositoryStep: { state: StepState; text: string } | undefined =
    readFailed ??
    (runnable === undefined || observed === undefined
      ? undefined
      : runnable.length > 0
        ? {
            state: 'met',
            text: t(
              runnable.length === 1
                ? 'backupPrereq.repository.met'
                : 'backupPrereq.repository.metMany',
              { count: runnable.length },
            ),
          }
        : {
            state: 'missing',
            text:
              observed.length > 0
                ? t('backupPrereq.repository.observedOnly')
                : t('backupPrereq.repository.missing'),
          })
  const restoreStep: { state: StepState; text: string } | undefined =
    readFailed ??
    (observed === undefined
      ? undefined
      : observed.length > 0
        ? {
            state: 'met',
            text: t(
              observed.length === 1 ? 'backupPrereq.restore.met' : 'backupPrereq.restore.metMany',
              { count: observed.length },
            ),
          }
        : { state: 'missing', text: t('backupPrereq.restore.missing') })

  return (
    <div className="flex flex-col gap-3" data-slot="backup-prerequisites">
      <div className="flex flex-col gap-1">
        <h3 className="m-0 text-sm font-medium">{t('backupPrereq.title')}</h3>
        <p className="m-0 text-xs text-foreground-light">{t('backupPrereq.description')}</p>
      </div>
      <ol className="m-0 flex list-none flex-col gap-2 p-0">
        <Step id="node" title={t('backupPrereq.node.title')} step={nodeStep} />
        <Step id="capabilities" title={t('backupPrereq.capability.title')} step={capabilityStep} />
        <Step id="repository" title={t('backupPrereq.repository.title')} step={repositoryStep} />
        <Step id="restore" title={t('backupPrereq.restore.title')} step={restoreStep} />
        <Step
          id="activation"
          title={t('backupPrereq.activation.title')}
          step={{ state: 'unknown', text: t('backupPrereq.activation.unknown') }}
        />
      </ol>
      <div className="flex flex-col gap-1" data-slot="backup-not-yet">
        <h4 className="m-0 text-xs font-medium">{t('backupPrereq.notYet.title')}</h4>
        <ul className="m-0 flex list-disc flex-col gap-0.5 pl-5 text-xs text-foreground-light">
          <li>{t('backupPrereq.notYet.create')}</li>
          <li>{t('backupPrereq.notYet.install')}</li>
        </ul>
      </div>
    </div>
  )
}

function Step(props: {
  readonly id: string
  readonly title: string
  readonly step: { readonly state: StepState; readonly text: ReactNode } | undefined
}): ReactNode {
  const state = props.step?.state
  return (
    <li
      className="flex flex-col gap-0.5"
      data-prerequisite={props.id}
      data-state={state ?? 'reading'}
    >
      <span className="text-sm">
        {state === undefined ? null : (
          <span className={`font-medium ${STATE_CLASS[state]}`} data-tone={STATE_TONE[state]}>
            {t(STATE_KEY[state])}:{' '}
          </span>
        )}
        {props.title}
      </span>
      <span className="text-xs text-foreground-light">
        {props.step === undefined ? t('backupPrereq.reading') : props.step.text}
      </span>
    </li>
  )
}
