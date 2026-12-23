import {
  Badge,
  Button,
  Input,
  Label,
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@exponetdb/ui'
import {
  type ActionFailure,
  Admonition,
  FailureReport,
  formatCount,
  ObservedTime,
  UntrustedName,
  UntrustedText,
} from '@exponetdb/ui-patterns'
import { useQuery } from '@tanstack/react-query'
import { type FormEvent, type ReactNode, useId, useState } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { withReauth } from '../../lib/api/reauth.ts'
import { type MessageKey, t } from '../../lib/i18n/i18n.ts'
import { toReadable } from '../../lib/query/readable.ts'
import { TERMINAL_STATES } from '../changes/model.ts'
import { LiveReadView, Observation } from '../connections/live-read.tsx'
import { DiagnosticsFrame } from '../connections/page-frame.tsx'
import { usePlanRequest } from '../infrastructure/actions.ts'
import { clusterQuery, nodesQuery, ROLES_INSPECT } from '../infrastructure/keys.ts'
import { servingNode } from '../infrastructure/model.ts'
import { failureOf } from '../plans/failure.ts'
import { nounPhrase } from '../target/phrases.ts'
import { useTargetScope } from '../target/scope.tsx'
import { CopyButton } from '../targets/copy.tsx'
import { Figure, PerformanceLinks, SamplingProblem } from './history-parts.tsx'
import { roleLimitsQuery, STATS_POLL_MS } from './keys.ts'
import {
  changeable,
  firstForm,
  IDLE_CHOICES,
  type IdleChoice,
  idleFixedHere,
  limitSteps,
  plannable,
  type RoleLimit,
  type RoleLimits,
} from './role-limits-model.ts'

const VERDICTS: Readonly<Record<RoleLimit['verdict'], MessageKey>> = {
  set_limit: 'wave9.roles.verdict.set',
  raise_limit: 'wave9.roles.verdict.raise',
  limit_nearly_used: 'wave9.roles.verdict.nearly',
  limit_fits: 'wave9.roles.verdict.fits',
  superuser: 'wave9.roles.verdict.superuser',
  own_role: 'wave9.roles.verdict.own',
  replication: 'wave9.roles.verdict.replication',
  login_blocked: 'wave9.roles.verdict.blocked',
  not_enough_samples: 'wave9.roles.verdict.samples',
  applications_truncated: 'wave9.roles.verdict.truncated',
  used_elsewhere: 'wave9.roles.verdict.elsewhere',
  never_seen: 'wave9.roles.verdict.never',
  close_to_server_limit: 'wave9.roles.verdict.server',
}
const SET_FOR: Readonly<Record<RoleLimit['timeouts'][number]['setFor'], MessageKey>> = {
  role_in_database: 'wave9.roles.setFor.roleInDatabase',
  role: 'wave9.roles.setFor.role',
  database: 'wave9.roles.setFor.database',
  all_roles: 'wave9.roles.setFor.all',
}
const IDLE_WORDS: Readonly<Record<IdleChoice, MessageKey>> = {
  keep: 'wave9.roles.idle.keep',
  '1min': 'wave9.roles.idle.1min',
  '5min': 'wave9.roles.idle.5min',
  '15min': 'wave9.roles.idle.15min',
  '1h': 'wave9.roles.idle.1h',
  reset: 'wave9.roles.idle.reset',
}

const limitText = (limit: number): string =>
  limit === -1 ? t('wave9.roles.noLimit') : formatCount(limit)

/**
 * `/t/<product>/<project>/<environment>/performance/roles`: how many connections each role may
 * open, how many it used, and what follows from it (performance.md §8). A change is a
 * `postgres.roles.apply` plan of the cluster's node; without a node agent the page shows the SQL
 * for the administrator. Nothing here changes a role.
 */
export function RoleLimitsPage(): ReactNode {
  return (
    <DiagnosticsFrame section="performance" description={t('wave9.roles.description')}>
      <RoleLimitsBody />
    </DiagnosticsFrame>
  )
}

function RoleLimitsBody(): ReactNode {
  const { client } = useApi()
  const query = useQuery(roleLimitsQuery(client, useTargetScope().target.path))
  return (
    <section aria-labelledby="role-limits-title" className="flex flex-col gap-4">
      <PerformanceLinks current="roles" />
      <h2 id="role-limits-title" className="m-0 text-base font-medium">
        {t('wave9.roles.title')}
      </h2>
      <LiveReadView
        readable={toReadable(query, { staleAfterMs: 5 * STATS_POLL_MS })}
        what={nounPhrase('wave9.roles.what')}
        onRetry={() => void query.refetch()}
        busy={query.isFetching}
        ready={(value) => <RoleLimitsView limits={value} />}
      />
    </section>
  )
}

function RoleLimitsView({ limits }: { readonly limits: RoleLimits }): ReactNode {
  const [chosen, setChosen] = useState<string | null>(null)
  const role = limits.roles.find((r) => r.name === chosen)
  const proposals = limits.roles.filter(
    (r) => r.connectionLimitProposal !== null || r.idleTransactionProposal !== null,
  ).length
  return (
    <div className="flex flex-col gap-6">
      <Observation source={limits.source} observedAt={limits.observedAt} />
      <SamplingProblem sampling={limits.history.sampling} nothing={false} />
      <dl className="m-0 grid grid-cols-[minmax(0,1fr)] gap-3 sm:grid-cols-3" data-slot="figures">
        <Figure label={t('wave9.roles.figure.now')}>
          {t('wave9.roles.figure.of', {
            count: formatCount(limits.server.connectionsNow),
            limit: formatCount(limits.server.usableConnections),
          })}
        </Figure>
        <Figure label={t('wave9.roles.figure.proposals')}>{formatCount(proposals)}</Figure>
        <Figure label={t('wave9.roles.figure.samples')}>
          {formatCount(limits.history.samples)}
        </Figure>
      </dl>
      <div className="min-w-0 overflow-x-auto">
        <Table>
          <TableCaption className="sr-only">{t('wave9.roles.title')}</TableCaption>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">{t('wave9.roles.column.role')}</TableHead>
              <TableHead scope="col" className="text-right">
                {t('wave9.roles.column.limit')}
              </TableHead>
              <TableHead scope="col" className="text-right">
                {t('wave9.roles.column.now')}
              </TableHead>
              <TableHead scope="col" className="text-right">
                {t('wave9.roles.column.peak')}
              </TableHead>
              <TableHead scope="col">{t('wave9.roles.column.verdict')}</TableHead>
              <TableHead scope="col">
                <span className="sr-only">{t('wave9.roles.column.action')}</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {limits.roles.map((r) => (
              <TableRow key={r.name} data-verdict={r.verdict}>
                <TableCell>
                  <UntrustedName name={r.name} mono />
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {limitText(r.connectionLimit)}
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {formatCount(r.connectionsNow)}
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {r.peak === null ? t('wave9.roles.notSeen') : formatCount(r.peak.connections)}
                </TableCell>
                <TableCell className="min-w-56 text-xs">
                  <Verdict role={r} />
                </TableCell>
                <TableCell>
                  {changeable(r) ? (
                    <Button
                      type="button"
                      size="tiny"
                      variant="outline"
                      aria-pressed={chosen === r.name}
                      aria-label={t('wave9.roles.change.label', { role: r.name })}
                      onClick={() => setChosen(chosen === r.name ? null : r.name)}
                    >
                      {t('wave9.roles.change')}
                    </Button>
                  ) : null}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      {limits.truncated ? (
        <p className="m-0 text-xs text-foreground-light">{t('wave9.roles.truncated')}</p>
      ) : null}
      <p className="m-0 text-xs text-foreground-light">{t('wave9.roles.note')}</p>
      {role === undefined ? null : <RoleDetail key={role.name} role={role} limits={limits} />}
    </div>
  )
}

function Verdict({ role }: { readonly role: RoleLimit }): ReactNode {
  const proposed = role.connectionLimitProposal ?? role.idleTransactionProposal
  return (
    <span className="flex flex-wrap items-center gap-2">
      {proposed === null ? null : <Badge variant="warning">{t('wave9.roles.proposal')}</Badge>}
      <span>
        {t(VERDICTS[role.verdict], { limit: role.connectionLimitProposal?.value ?? '' })}
        {role.idleTransactionProposal === null ? null : ` ${t('wave9.roles.verdict.idle')}`}
      </span>
    </span>
  )
}

/** One role: the evidence, what a limit costs, and the way to change it. */
function RoleDetail({
  role,
  limits,
}: {
  readonly role: RoleLimit
  readonly limits: RoleLimits
}): ReactNode {
  return (
    <section
      aria-label={t('wave9.roles.change.label', { role: role.name })}
      className="flex min-w-0 flex-col gap-4 rounded-md border border-default bg-surface-100 p-4"
    >
      <h3 className="m-0 text-sm font-medium">
        <UntrustedName name={role.name} mono />
      </h3>
      <ul className="m-0 flex list-disc flex-col gap-1 pl-4 text-sm">
        {role.peak === null ? null : (
          <li>
            {t('wave9.roles.evidence.peak', {
              count: formatCount(role.peak.connections),
              samples: formatCount(limits.history.samples),
            })}{' '}
            <ObservedTime observedAt={role.peak.at} withDate />
          </li>
        )}
        {role.idleTransactions === 0 ? null : (
          <li>{t('wave9.roles.evidence.idle', { count: formatCount(role.idleTransactions) })}</li>
        )}
        {role.timeouts.map((limit) => (
          <li key={limit.name}>
            <code>{limit.name}</code>: <UntrustedName name={limit.value} mono />{' '}
            <span className="text-foreground-light">{t(SET_FOR[limit.setFor])}</span>
          </li>
        ))}
        {role.timeouts.length === 0 ? <li>{t('wave9.roles.evidence.noTimeouts')}</li> : null}
      </ul>
      <div className="flex flex-col gap-1 text-xs text-foreground-light">
        <p className="m-0 font-medium">{t('wave9.advice.price')}</p>
        <ul className="m-0 flex list-disc flex-col gap-1 pl-4">
          <li>{t('wave9.roles.price.limit')}</li>
          <li>{t('wave9.roles.price.everywhere')}</li>
          <li>{t('wave9.roles.price.idle')}</li>
        </ul>
      </div>
      {limits.managementMode === 'agent' && plannable(role) ? (
        <LimitPlanForm role={role} clusterId={limits.clusterId} />
      ) : (
        <LimitSql role={role} external={limits.managementMode === 'external'} />
      )}
    </section>
  )
}

function LimitSql({
  role,
  external,
}: {
  readonly role: RoleLimit
  readonly external: boolean
}): ReactNode {
  const changes = [role.connectionLimitProposal, role.idleTransactionProposal].filter(
    (c) => c !== null,
  )
  const sql = changes.map((c) => c.sql).join('\n')
  const back = changes.map((c) => c.rollbackSql).join('\n')
  return (
    <div className="flex min-w-0 flex-col gap-3 text-sm">
      <p className="m-0">{t(external ? 'wave9.roles.sql.external' : 'wave9.roles.sql.name')}</p>
      {changes.length === 0 ? (
        <p className="m-0 text-foreground-light">{t('wave9.roles.sql.none')}</p>
      ) : (
        <>
          <Statement what={t('wave9.roles.sql.change')} text={sql} />
          <Statement what={t('wave9.advice.wayBack')} text={back} />
        </>
      )}
    </div>
  )
}

function Statement({ what, text }: { readonly what: string; readonly text: string }): ReactNode {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <p className="m-0 font-medium">{what}</p>
        <CopyButton what={what} label={t('wave9.roles.sql.copy')} text={text} />
      </div>
      <div className="rounded-md border border-default bg-surface-75 p-3">
        <UntrustedText text={text} mono maxLines={8} maxCodePoints={1100} />
      </div>
    </div>
  )
}

/** Reading the roles takes a few seconds on the host; after this the person is told to look. */
const INSPECT_POLL_MS = 1000
const INSPECT_TRIES = 60

function LimitPlanForm({
  role,
  clusterId,
}: {
  readonly role: RoleLimit
  readonly clusterId: string
}): ReactNode {
  const { client, confirmIdentity } = useApi()
  const request = usePlanRequest()
  const limitId = useId()
  const idleId = useId()
  const cluster = useQuery(clusterQuery(client, clusterId))
  const nodes = useQuery(nodesQuery(client))
  const [form, setForm] = useState(() => firstForm(role))
  // The list is read again while the form is open: what somebody else changed meanwhile is not undone.
  const [first] = useState(role)
  const [alert, setAlert] = useState('')
  const [failure, setFailure] = useState<ActionFailure | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const unread = cluster.error ?? nodes.error
  if (unread !== null) return <FailureReport failure={failureOf(unread)} />
  if (cluster.data === undefined || nodes.data === undefined) {
    return <p className="m-0 text-sm text-foreground-light">{t('wave9.roles.form.loading')}</p>
  }
  const node = servingNode(nodes.data.items, cluster.data.serverId)
  if (node === undefined) {
    return <Admonition type="warning" title={t('wave9.roles.form.noNode')} />
  }

  // A role plan is bound to what the node saw at most ten minutes ago, so the roles are read first.
  const inspected = async (): Promise<boolean> => {
    let operation = await withReauth(client, confirmIdentity, () =>
      client.operation('inspectNode', {
        params: { nodeId: node.id },
        body: { capability: ROLES_INSPECT, clusterId, args: { expectSettings: [] } },
      }),
    )
    for (let i = 0; i < INSPECT_TRIES && !TERMINAL_STATES.has(operation.state); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, INSPECT_POLL_MS))
      operation = await client.operation('getOperation', { params: { operationId: operation.id } })
    }
    return operation.state === 'succeeded'
  }
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (busy) return
    setFailure(undefined)
    const steps = limitSteps(first, form)
    if (steps === 'invalid') return setAlert(t('wave9.roles.form.invalid'))
    if (steps.length === 0) return setAlert(t('wave9.roles.form.unchanged'))
    setAlert('')
    setBusy(true)
    try {
      if (!(await inspected())) return setAlert(t('wave9.roles.form.notRead'))
      await request((c) =>
        c.operation('planNodeOperation', {
          params: { nodeId: node.id },
          body: { clusterId, change: { kind: 'postgres.roles.apply', steps: [...steps] } },
        }),
      )
    } catch (error) {
      setFailure(failureOf(error))
    } finally {
      setBusy(false)
    }
  }
  const fixedHere = idleFixedHere(role)
  return (
    <form className="flex flex-col gap-3" onSubmit={(e) => void submit(e)} noValidate>
      <div className="grid grid-cols-[minmax(0,1fr)] gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1">
          <Label htmlFor={limitId}>{t('wave9.roles.form.limit')}</Label>
          <Input
            id={limitId}
            inputMode="numeric"
            value={form.limit}
            disabled={busy}
            aria-describedby={`${limitId}-hint`}
            onChange={(e) => setForm({ ...form, limit: e.target.value })}
          />
          <p id={`${limitId}-hint`} className="m-0 text-xs text-foreground-light">
            {t('wave9.roles.form.limit.hint')}
          </p>
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor={idleId}>{t('wave9.roles.form.idle')}</Label>
          <select
            id={idleId}
            aria-describedby={fixedHere ? `${idleId}-hint` : undefined}
            className="h-[34px] rounded-md border border-control bg-control px-2 text-sm text-foreground focus-ring"
            value={form.idle}
            disabled={busy || fixedHere}
            onChange={(e) =>
              setForm({
                ...form,
                idle: IDLE_CHOICES.find((c) => c === e.target.value) ?? 'keep',
              })
            }
          >
            {IDLE_CHOICES.map((choice) => (
              <option key={choice} value={choice}>
                {t(IDLE_WORDS[choice])}
              </option>
            ))}
          </select>
          {fixedHere ? (
            <p id={`${idleId}-hint`} className="m-0 text-xs text-foreground-light">
              {t('wave9.roles.form.idle.fixed')}
            </p>
          ) : null}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" variant="primary" size="small" loading={busy}>
          {t('wave9.roles.form.submit')}
        </Button>
        <span className="text-xs text-foreground-light" role="status">
          {busy ? t('wave9.roles.form.busy') : t('wave9.roles.form.note')}
        </span>
      </div>
      <p className="alert m-0 text-sm text-destructive" role="alert">
        {alert}
      </p>
      {failure === undefined ? null : <FailureReport failure={failure} />}
    </form>
  )
}
