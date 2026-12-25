import { Circle, CircleCheck } from '@exponetdb/icons'
import { Button, cn } from '@exponetdb/ui'
import { EmptyState, useLinkComponent } from '@exponetdb/ui-patterns'
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { type ReactNode, useState } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { t } from '../../lib/i18n/i18n.ts'
import { useMe } from '../../lib/session/guard.tsx'
import { holdsAt } from '../../lib/session/holds-at.ts'
import { clusterPath } from '../infrastructure/model.ts'
import { clustersQuery, environmentsQuery, projectsQuery } from '../targets/keys.ts'
import { CLUSTERS_PATH, PROJECT_SETTINGS_PATH, REGISTER_TARGET_PATH } from './links.ts'

/**
 * `loading`: the read has not answered; `failed`: it failed and the step says so. Neither claims
 * that something is missing (C-28).
 */
export type StepState = 'done' | 'open' | 'loading' | 'failed'

/** A list as it was read: its items, or why there are none to speak of. */
export type Listed<T> = readonly T[] | 'loading' | 'failed'

export interface FirstSteps {
  readonly project: StepState
  readonly server: StepState
  readonly confirmed: StepState
  /** The cluster to continue with, when exactly one is still waiting to be confirmed. */
  readonly pendingClusterId: string | undefined
}

function stateOf<T>(list: Listed<T>, done: (items: readonly T[]) => boolean): StepState {
  if (list === 'loading' || list === 'failed') return list
  return done(list) ? 'done' : 'open'
}

/**
 * What is already there on the way to a first database. `environments` holds one list per product
 * that has a project: a project without an environment cannot take a database yet.
 */
export function firstSteps(
  projects: Listed<unknown>,
  environments: readonly Listed<unknown>[],
  clusters: Listed<{ readonly id: string; readonly state: string }>,
): FirstSteps {
  const known = Array.isArray(clusters)
    ? clusters.filter((c) => c.state === 'pending' || c.state === 'active')
    : (clusters as 'loading' | 'failed')
  const pending = Array.isArray(known) ? known.filter((c) => c.state === 'pending') : []
  const project = stateOf(projects, (items) => items.length > 0)
  const inProducts = environments.map((list) => stateOf(list, (items) => items.length > 0))
  const environment =
    (['done', 'failed', 'loading'] as const).find((s) => inProducts.includes(s)) ?? 'open'
  return {
    project: project === 'done' ? environment : project,
    server: stateOf(known, (items) => items.length > 0),
    confirmed: stateOf(known, (items) => items.some((c) => c.state === 'active')),
    pendingClusterId: pending.length === 1 ? pending[0]?.id : undefined,
  }
}

function listed<T>(query: {
  readonly data: { readonly items: readonly T[] } | undefined
  readonly isError: boolean
}): Listed<T> {
  return query.data?.items ?? (query.isError ? 'failed' : 'loading')
}

/**
 * On the overview and the databases list while no database is connected: the four steps to the first one, each
 * with its page and whether it is done (getting-started.md is the same way on the command line).
 * The steps need `registry.manage` for the whole installation; anyone else sees only the databases
 * of their own roles, so the page says that none is visible to them and whom to ask.
 */
export function FirstDatabase(): ReactNode {
  return holdsAt(useMe(), 'registry.manage', {}) ? (
    <Steps />
  ) : (
    <EmptyState
      title={t('fleet.first.none.title')}
      description={t('fleet.first.none.body')}
      headingLevel={2}
    />
  )
}

function Steps(): ReactNode {
  const { client } = useApi()
  const projects = listed(useQuery(projectsQuery(client)))
  const products = Array.isArray(projects) ? [...new Set(projects.map((p) => p.productId))] : []
  const environments = useQueries({
    queries: products.map((productId) => environmentsQuery(client, productId)),
  })
  const state = firstSteps(
    projects,
    environments.map((query) => listed(query)),
    listed(useQuery(clustersQuery(client))),
  )
  const queryClient = useQueryClient()
  const [asked, setAsked] = useState(false)
  const states = [state.project, state.server, state.confirmed]
  // Stays in place, busy, while the reads it asked for are under way.
  const reading = asked && states.includes('loading')
  const pendingPath =
    state.pendingClusterId === undefined ? undefined : clusterPath(state.pendingClusterId)
  const steps = [
    ['project', state.project, PROJECT_SETTINGS_PATH],
    ['server', state.server, CLUSTERS_PATH],
    ['confirm', state.confirmed, pendingPath ?? CLUSTERS_PATH],
    ['database', 'open', REGISTER_TARGET_PATH],
  ] as const
  // Only the button of the next step stands out; a step that could not be read is never called next.
  const first = steps.find(([, step]) => step !== 'done')
  const next = first?.[1] === 'open' ? first[0] : undefined
  return (
    <section
      aria-labelledby="first-database"
      className="flex flex-col gap-4 rounded-lg border bg-surface-100 p-5"
      data-first-database
    >
      <div className="flex flex-col gap-1">
        <h2 id="first-database" className="m-0 text-base font-medium">
          {t('fleet.first.title')}
        </h2>
        <p className="m-0 max-w-prose text-sm text-foreground-light">{t('fleet.first.body')}</p>
        {states.includes('failed') || reading ? (
          <Button
            type="button"
            size="tiny"
            variant="default"
            className="mt-2 self-start"
            loading={reading}
            onClick={() => {
              setAsked(true)
              void queryClient.invalidateQueries({ queryKey: ['registry'] })
            }}
          >
            {t('state.retry')}
          </Button>
        ) : null}
      </div>
      <ol className="m-0 flex list-none flex-col p-0">
        {steps.map(([id, step, href]) => (
          <Step key={id} id={id} state={step} href={href} next={id === next} />
        ))}
      </ol>
    </section>
  )
}

function Step(props: {
  readonly id: 'project' | 'server' | 'confirm' | 'database'
  readonly state: StepState
  readonly href: string
  readonly next: boolean
}): ReactNode {
  const { id, state, href, next } = props
  const Link = useLinkComponent()
  const Icon = state === 'done' ? CircleCheck : Circle
  return (
    <li
      className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t py-3 first:border-t-0 last:pb-0"
      data-step={id}
      data-state={state}
      aria-current={next ? 'step' : undefined}
    >
      <Icon
        aria-hidden="true"
        strokeWidth={1.5}
        className={cn('size-5 shrink-0', state === 'done' ? 'text-brand' : 'text-foreground-muted')}
      />
      <div className="flex min-w-0 flex-1 basis-64 flex-col gap-0.5">
        <span className="text-sm font-medium">
          {t(`fleet.first.${id}.title`)}
          {state === 'done' ? (
            <span className="font-normal text-foreground-lighter"> · {t('fleet.first.done')}</span>
          ) : null}
          {state === 'failed' ? (
            <span className="font-normal text-warning"> · {t('fleet.first.failed')}</span>
          ) : null}
        </span>
        <span className="text-sm text-foreground-light">{t(`fleet.first.${id}.body`)}</span>
      </div>
      <Button asChild size="small" variant={next ? 'primary' : 'default'}>
        <Link href={href}>{t(`fleet.first.${id}.action`)}</Link>
      </Button>
    </li>
  )
}
