import type { Cluster } from '@exponetdb/sdk/operations'
import { Checkbox, Label } from '@exponetdb/ui'
import { useQuery } from '@tanstack/react-query'
import { type ReactNode, useId, useState } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { type MessageKey, t } from '../../lib/i18n/i18n.ts'
import { useMe } from '../../lib/session/guard.tsx'
import { holdsAt } from '../../lib/session/holds-at.ts'
import { useGuardedPlan } from '../targets/plan-request.ts'
import { FormDialog } from '../wave9/form-dialog.tsx'
import { ActionButton, SelectField } from '../wave9/parts.tsx'
import { nodesQuery } from './keys.ts'
import { nodeIsTerminal } from './model.ts'

/**
 * The cluster's administration plans that had only an API (registry.md §4.5,
 * OD-54, OD-68): "Declare memory limit" (`planClusterMemoryLimit`) and, for
 * an external cluster, "Adopt with the node agent"
 * (`planClusterAgentAdoption`, one way, never undone). Both need production
 * authority whatever the cluster's tier (`registry.manage:prod`, the server
 * decides) and create a plan whose review page a person applies.
 */
export function ClusterAdministration({ cluster }: { readonly cluster: Cluster }): ReactNode {
  if (cluster.state === 'retired') {
    return <p className="m-0 text-sm text-foreground-light">{t('clusterAdmin.retired')}</p>
  }
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-2" data-slot="memory-limit">
        <h3 className="m-0 text-sm font-medium">{t('clusterAdmin.memory.title')}</h3>
        <p className="m-0 text-xs text-foreground-light">{t('clusterAdmin.memory.description')}</p>
        <DeclareMemoryLimit cluster={cluster} />
      </div>
      {cluster.managementMode === 'external' ? (
        <div className="flex flex-col gap-2" data-slot="agent-adoption">
          <h3 className="m-0 text-sm font-medium">{t('clusterAdmin.adopt.title')}</h3>
          <p className="m-0 text-xs text-foreground-light">{t('clusterAdmin.adopt.description')}</p>
          <AdoptByAgent cluster={cluster} />
        </div>
      ) : null}
    </div>
  )
}

/** Production authority over the registry whatever the cluster's tier: only a global binding covers it. */
function useManageReason(): string | undefined {
  const me = useMe()
  return holdsAt(me, 'registry.manage', {})
    ? undefined
    : t('clusterAdmin.notPermitted', { permission: 'registry.manage' })
}

const MEMORY_LIMITS = ['cgroup', 'overcommit', 'none'] as const
type MemoryLimit = (typeof MEMORY_LIMITS)[number]
const MEMORY_KEYS: Readonly<Record<MemoryLimit, MessageKey>> = {
  cgroup: 'clusterAdmin.memory.cgroup',
  overcommit: 'clusterAdmin.memory.overcommit',
  none: 'clusterAdmin.memory.none',
}
const MEMORY_HINT_KEYS: Readonly<Record<MemoryLimit, MessageKey>> = {
  cgroup: 'clusterAdmin.memory.cgroup.hint',
  overcommit: 'clusterAdmin.memory.overcommit.hint',
  none: 'clusterAdmin.memory.none.hint',
}

function DeclareMemoryLimit({ cluster }: { readonly cluster: Cluster }): ReactNode {
  const { client } = useApi()
  const createPlan = useGuardedPlan()
  const notPermitted = useManageReason()
  const [open, setOpen] = useState(false)
  // Nothing is preselected (REV-WEB1 P2-4): the person states what is true on the host. The
  // value declared today is named when the cluster read carries it (an older server does not).
  const [limit, setLimit] = useState<MemoryLimit | ''>('')
  const declared = cluster.memoryLimit
  const today =
    declared === undefined
      ? t('clusterAdmin.memory.current')
      : declared === null
        ? t('clusterAdmin.memory.never')
        : t('clusterAdmin.memory.declared', { value: t(MEMORY_KEYS[declared]) })
  return (
    <>
      <ActionButton
        label={t('clusterAdmin.memory.declare')}
        disabledReason={notPermitted}
        onClick={() => {
          setLimit('')
          setOpen(true)
        }}
        data-action="memory-limit"
      />
      <FormDialog
        open={open}
        onOpenChange={setOpen}
        title={t('clusterAdmin.memory.dialog')}
        description={t('clusterAdmin.memory.body')}
        submitLabel={t('clusterAdmin.plan')}
        problem={limit === '' ? t('clusterAdmin.memory.choose') : undefined}
        onSubmit={() =>
          limit === ''
            ? Promise.resolve()
            : createPlan(() =>
                client.operation('planClusterMemoryLimit', {
                  params: { clusterId: cluster.id },
                  body: { memoryLimit: limit },
                }),
              )
        }
      >
        <SelectField<MemoryLimit | ''>
          label={t('clusterAdmin.memory.field')}
          value={limit}
          options={[
            { value: '', label: t('clusterAdmin.memory.unchosen') },
            ...MEMORY_LIMITS.map((value) => ({ value, label: t(MEMORY_KEYS[value]) })),
          ]}
          onChange={setLimit}
        />
        <p className="m-0 text-xs text-foreground-light" data-declared={declared ?? 'none'}>
          {today}
        </p>
        {limit === '' ? null : (
          <p className="m-0 text-xs text-foreground-light" data-hint={limit}>
            {t(MEMORY_HINT_KEYS[limit])}
          </p>
        )}
      </FormDialog>
    </>
  )
}

/** Let the planner find the node: the empty choice of the node field. */
const ANY_NODE = 'any'

function AdoptByAgent({ cluster }: { readonly cluster: Cluster }): ReactNode {
  const { client } = useApi()
  const createPlan = useGuardedPlan()
  const notPermitted = useManageReason()
  const checkId = useId()
  const nodes = useQuery({ ...nodesQuery(client), enabled: notPermitted === undefined })
  const candidates = (nodes.data?.items ?? []).filter(
    (node) =>
      !nodeIsTerminal(node.state) &&
      (cluster.serverId === null || node.serverId === cluster.serverId),
  )
  const [open, setOpen] = useState(false)
  const [node, setNode] = useState<string>(ANY_NODE)
  const [oneWay, setOneWay] = useState(false)
  return (
    <>
      <ActionButton
        label={t('clusterAdmin.adopt')}
        disabledReason={notPermitted}
        onClick={() => {
          setNode(ANY_NODE)
          setOneWay(false)
          setOpen(true)
        }}
        data-action="agent-adoption"
      />
      <FormDialog
        open={open}
        onOpenChange={setOpen}
        title={t('clusterAdmin.adopt.dialog')}
        description={t('clusterAdmin.adopt.body')}
        submitLabel={t('clusterAdmin.plan')}
        problem={oneWay ? undefined : t('clusterAdmin.adopt.acknowledge.missing')}
        onSubmit={() =>
          createPlan(() =>
            client.operation('planClusterAgentAdoption', {
              params: { clusterId: cluster.id },
              body: { acknowledgeOneWay: true, ...(node === ANY_NODE ? {} : { nodeId: node }) },
            }),
          )
        }
      >
        <SelectField
          label={t('clusterAdmin.adopt.node')}
          value={node}
          options={[
            { value: ANY_NODE, label: t('clusterAdmin.adopt.node.any') },
            ...candidates.map((candidate) => ({ value: candidate.id, label: candidate.id })),
          ]}
          onChange={setNode}
        />
        <p className="m-0 text-xs text-foreground-light">
          {nodes.isError ? t('clusterAdmin.adopt.node.unread') : t('clusterAdmin.adopt.node.hint')}
        </p>
        <div className="flex items-start gap-2">
          <Checkbox
            id={checkId}
            checked={oneWay}
            onCheckedChange={(value) => setOneWay(value === true)}
          />
          <Label htmlFor={checkId} className="text-sm font-normal leading-snug">
            {t('clusterAdmin.adopt.acknowledge')}
          </Label>
        </div>
      </FormDialog>
    </>
  )
}
