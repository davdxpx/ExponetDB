import {
  Input,
  Label,
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Textarea,
} from '@exponetdb/ui'
import {
  NotPermittedState,
  ObservedTime,
  PageContainer,
  PageHeader,
  PageHeaderAside,
  PageHeaderDescription,
  PageHeaderMeta,
  PageHeaderSummary,
  PageHeaderTitle,
  ReadableView,
  TierChip,
  UntrustedName,
  UntrustedText,
  useLinkComponent,
} from '@exponetdb/ui-patterns'
import { queryOptions, useQuery } from '@tanstack/react-query'
import { createContext, type ReactNode, useContext, useId, useState } from 'react'
import type { ApiClient } from '../../lib/api/client.ts'
import { useApi } from '../../lib/api/context.tsx'
import { type MessageKey, t } from '../../lib/i18n/i18n.ts'
import { classifyFailure } from '../../lib/query/errors.ts'
import { toReadable } from '../../lib/query/readable.ts'
import { useMe } from '../../lib/session/guard.tsx'
import { holdsAt } from '../../lib/session/holds-at.ts'
import { projectHref } from '../../shell/navigation.ts'
import { NotFoundPage } from '../../shell/not-found.tsx'
import { isSlug } from '../target/params.ts'
import { nounPhrase } from '../target/phrases.ts'
import { useGuardedPlan } from '../targets/plan-request.ts'
import { FormDialog } from '../wave9/form-dialog.tsx'
import { ActionButton, SelectField } from '../wave9/parts.tsx'
import {
  aliasRows,
  bindingsToSend,
  type ExceptionFilter,
  type ExceptionStanding,
  type ExecutionRoleEnvironment,
  type ExecutionRoleException,
  type ProjectExecutionRoles,
  type ReasonProblem,
  type RoleProblem,
  reasonProblem,
  reviewDateProblem,
  roleProblem,
  shownExceptions,
  standingOf,
} from './execution-roles-model.ts'
import { useProjectRow } from './project-page.tsx'

export const executionRolesKeys = {
  project: (projectId: string) => ['projects', projectId, 'execution-roles'] as const,
}

export function executionRolesQuery(client: ApiClient, projectId: string) {
  return queryOptions({
    queryKey: executionRolesKeys.project(projectId),
    queryFn: ({ signal }) =>
      client.operation('getProjectExecutionRoles', { params: { projectId }, signal }),
  })
}

const ROLE_PROBLEM_KEYS: Readonly<Record<RoleProblem, MessageKey>> = {
  empty: 'executionRoles.role.empty',
  tooLong: 'executionRoles.role.tooLong',
  control: 'executionRoles.role.control',
  reserved: 'executionRoles.role.reserved',
}

const REASON_PROBLEM_KEYS: Readonly<Record<ReasonProblem, MessageKey>> = {
  short: 'executionRoles.reason.short',
  long: 'executionRoles.reason.long',
  control: 'executionRoles.reason.control',
}

const STANDING_KEYS: Readonly<Record<ExceptionStanding, MessageKey>> = {
  active: 'executionRoles.exception.state.active',
  expired: 'executionRoles.exception.state.expired',
  revoked: 'executionRoles.exception.state.revoked',
}

/**
 * `/p/<product>/<project>/execution-roles` (ADR-0034): the roles a project's
 * migrations run as. The project map names each alias's PostgreSQL role; an
 * environment may bind an alias to another role; a declared exception lets a
 * role with BYPASSRLS serve in one environment (nothing else is excusable).
 * Every change is a plan whose review page a person applies; nothing here
 * changes a database. Reading needs `migrations.read`, planning
 * `registry.manage` at the environment's tier (the server decides).
 */
export function ExecutionRolesPage({
  product,
  project,
  show,
}: {
  readonly product: string
  readonly project: string
  readonly show: ExceptionFilter
}): ReactNode {
  if (!isSlug(product) || !isSlug(project)) return <NotFoundPage />
  return <ExecutionRolesOfProject product={product} project={project} show={show} />
}

function ExecutionRolesOfProject({
  product,
  project,
  show,
}: {
  readonly product: string
  readonly project: string
  readonly show: ExceptionFilter
}): ReactNode {
  const { projects, row, missing } = useProjectRow(product, project)
  if (missing && !projects.isFetching && projects.data?.more === false) return <NotFoundPage />
  return (
    <>
      <PageHeader size="large">
        <PageHeaderMeta>
          <PageHeaderSummary>
            <PageHeaderTitle>{t('executionRoles.title')}</PageHeaderTitle>
            <PageHeaderDescription>{t('executionRoles.description')}</PageHeaderDescription>
          </PageHeaderSummary>
          <PageHeaderAside>
            <ProjectLink product={product} project={project} />
          </PageHeaderAside>
        </PageHeaderMeta>
      </PageHeader>
      <PageContainer size="large" className="flex flex-col gap-10 py-6">
        <ReadableView
          readable={missing && projects.isFetching ? { state: 'loading' } : toReadable(projects)}
          what={t('project.what')}
          onRetry={() => void projects.refetch()}
          onRefresh={() => void projects.refetch()}
          busy={projects.isFetching}
          headingLevel={2}
          ready={() =>
            row === undefined ? (
              <p className="m-0 text-sm text-foreground-light" role="status">
                {t('executionRoles.notListed')}
              </p>
            ) : (
              <ExecutionRoles
                productId={row.project.productId}
                projectId={row.project.id}
                product={product}
                project={project}
                show={show}
              />
            )
          }
        />
      </PageContainer>
    </>
  )
}

function ProjectLink({
  product,
  project,
}: {
  readonly product: string
  readonly project: string
}): ReactNode {
  const Link = useLinkComponent()
  return (
    <Link
      href={projectHref(product, project)}
      className="font-mono text-sm text-foreground-light underline focus-ring"
    >
      {product}/{project}
    </Link>
  )
}

/** The product and project the page is about: what a scoped permission check needs. */
const ScopeContext = createContext<{ readonly productId: string; readonly projectId: string }>({
  productId: '',
  projectId: '',
})

function ExecutionRoles({
  productId,
  projectId,
  product,
  project,
  show,
}: {
  readonly productId: string
  readonly projectId: string
  readonly product: string
  readonly project: string
  readonly show: ExceptionFilter
}): ReactNode {
  const { client } = useApi()
  const me = useMe()
  // A project read needs migrations.read on the installation, the product or the project; an
  // environment binding does not cover it and the server answers NOT_FOUND (REV-WEB1 P1-2).
  const permitted = holdsAt(me, 'migrations.read', { productId, projectId })
  const query = useQuery({ ...executionRolesQuery(client, projectId), enabled: permitted })
  const refused =
    query.isError && ['not_permitted', 'not_found'].includes(classifyFailure(query.error).kind)
  if (!permitted || refused) {
    return (
      <NotPermittedState
        what={nounPhrase('executionRoles.what')}
        permission="migrations.read"
        headingLevel={2}
      />
    )
  }
  return (
    <ScopeContext.Provider value={{ productId, projectId }}>
      <ReadableView
        readable={toReadable(query)}
        what={nounPhrase('executionRoles.what')}
        onRetry={() => void query.refetch()}
        onRefresh={() => void query.refetch()}
        busy={query.isFetching}
        headingLevel={2}
        ready={(roles) => (
          <div className="flex flex-col gap-10">
            <ProjectMap roles={roles} />
            <Environments roles={roles} projectId={projectId} />
            <Exceptions
              roles={roles}
              projectId={projectId}
              product={product}
              project={project}
              show={show}
            />
          </div>
        )}
      />
    </ScopeContext.Provider>
  )
}

function SectionHeading({
  id,
  title,
  description,
  action,
}: {
  readonly id: string
  readonly title: string
  readonly description: string
  readonly action?: ReactNode
}): ReactNode {
  return (
    <div className="flex flex-wrap items-end justify-between gap-3">
      <div className="flex min-w-0 flex-col gap-1">
        <h2 id={id} className="m-0 text-base font-medium">
          {title}
        </h2>
        <p className="m-0 text-xs text-foreground-light">{description}</p>
      </div>
      {action}
    </div>
  )
}

function RoleName({ role }: { readonly role: string | undefined }): ReactNode {
  return role === undefined ? (
    <span className="text-foreground-light">{t('executionRoles.role.none')}</span>
  ) : (
    <UntrustedName name={role} mono label={t('executionRoles.column.role')} />
  )
}

// ----- the project map -----

function ProjectMap({ roles }: { readonly roles: ProjectExecutionRoles }): ReactNode {
  const aliases = Object.keys(roles.defaults).sort()
  return (
    <section aria-labelledby="execution-roles-map" className="flex flex-col gap-3">
      <SectionHeading
        id="execution-roles-map"
        title={t('executionRoles.map.title')}
        description={t('executionRoles.map.description')}
      />
      {aliases.length === 0 ? (
        <p className="m-0 text-sm text-foreground-light" data-empty="map">
          {t('executionRoles.map.empty')}
        </p>
      ) : (
        <div className="min-w-0 overflow-x-auto">
          <Table>
            <TableCaption className="sr-only">{t('executionRoles.map.title')}</TableCaption>
            <TableHeader>
              <TableRow>
                <TableHead scope="col">{t('executionRoles.column.alias')}</TableHead>
                <TableHead scope="col">{t('executionRoles.column.role')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {aliases.map((alias) => (
                <TableRow key={alias}>
                  <TableCell className="text-sm">
                    <UntrustedName name={alias} mono label={t('executionRoles.column.alias')} />
                  </TableCell>
                  <TableCell className="text-sm">
                    <RoleName role={roles.defaults[alias]} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </section>
  )
}

// ----- environments -----

function Environments({
  roles,
  projectId,
}: {
  readonly roles: ProjectExecutionRoles
  readonly projectId: string
}): ReactNode {
  return (
    <section aria-labelledby="execution-roles-environments" className="flex flex-col gap-6">
      <SectionHeading
        id="execution-roles-environments"
        title={t('executionRoles.environments.title')}
        description={t('executionRoles.environments.description')}
      />
      {roles.environments.length === 0 ? (
        <p className="m-0 text-sm text-foreground-light" data-empty="environments">
          {t('executionRoles.environments.empty')}
        </p>
      ) : (
        roles.environments.map((environment) => (
          <EnvironmentRoles
            key={environment.environmentId}
            environment={environment}
            defaults={roles.defaults}
            projectId={projectId}
          />
        ))
      )}
    </section>
  )
}

function EnvironmentRoles({
  environment,
  defaults,
  projectId,
}: {
  readonly environment: ExecutionRoleEnvironment
  readonly defaults: Readonly<Record<string, string>>
  readonly projectId: string
}): ReactNode {
  const rows = aliasRows(defaults, environment)
  const headingId = `execution-roles-env-${environment.environmentId}`
  return (
    <section
      className="flex flex-col gap-2"
      aria-labelledby={headingId}
      data-environment={environment.slug}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 id={headingId} className="m-0 flex items-center gap-2 text-sm font-medium">
          <span className="font-mono">{environment.slug}</span>
          <TierChip tier={environment.tier} />
        </h3>
        <ChangeBindings environment={environment} defaults={defaults} projectId={projectId} />
      </div>
      {rows.length === 0 ? (
        <p className="m-0 text-sm text-foreground-light">{t('executionRoles.map.empty')}</p>
      ) : (
        <div className="min-w-0 overflow-x-auto">
          <Table>
            <TableCaption className="sr-only">
              {t('executionRoles.environment.caption', { environment: environment.slug })}
            </TableCaption>
            <TableHeader>
              <TableRow>
                <TableHead scope="col">{t('executionRoles.column.alias')}</TableHead>
                <TableHead scope="col">{t('executionRoles.column.effective')}</TableHead>
                <TableHead scope="col">{t('executionRoles.column.source')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row) => (
                <TableRow key={row.alias} data-alias={row.alias}>
                  <TableCell className="text-sm">
                    <UntrustedName name={row.alias} mono label={t('executionRoles.column.alias')} />
                  </TableCell>
                  <TableCell className="text-sm">
                    <RoleName role={row.effective} />
                  </TableCell>
                  <TableCell className="text-xs text-foreground-light">
                    {row.bound === undefined ? (
                      t('executionRoles.source.project')
                    ) : (
                      <span data-bound="" className="flex flex-col">
                        <span>{t('executionRoles.source.environment')}</span>
                        {row.projectRole === undefined ? null : (
                          <span>
                            {t('executionRoles.source.instead')}{' '}
                            <UntrustedName name={row.projectRole} mono />
                          </span>
                        )}
                      </span>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </section>
  )
}

/**
 * Why the person may not plan a change in an environment: `registry.manage` must cover the
 * environment (an installation, product, project or that environment's binding). Without an
 * environment, any environment of the project counts.
 */
function useManageReason(environmentIds?: readonly string[]): string | undefined {
  const me = useMe()
  const { productId, projectId } = useContext(ScopeContext)
  const covered =
    environmentIds === undefined
      ? holdsAt(me, 'registry.manage', { productId, projectId })
      : environmentIds.some((environmentId) =>
          holdsAt(me, 'registry.manage', { productId, projectId, environmentId }),
        )
  return covered ? undefined : t('executionRoles.notPermitted', { permission: 'registry.manage' })
}

/**
 * "Change roles" (`planExecutionRoleBindings`): one field per alias of the
 * project map, prefilled with the role bound here; an empty field (or the
 * project's role) takes the project's role. Opens the plan's review page.
 */
function ChangeBindings({
  environment,
  defaults,
  projectId,
}: {
  readonly environment: ExecutionRoleEnvironment
  readonly defaults: Readonly<Record<string, string>>
  readonly projectId: string
}): ReactNode {
  const { client } = useApi()
  const createPlan = useGuardedPlan()
  const id = useId()
  const notPermitted = useManageReason([environment.environmentId])
  const aliases = Object.keys(defaults).sort()
  const [open, setOpen] = useState(false)
  const [fields, setFields] = useState<Readonly<Record<string, string>>>({})
  const start = () => {
    setFields(
      Object.fromEntries(aliases.map((alias) => [alias, environment.bindings[alias] ?? ''])),
    )
    setOpen(true)
  }
  const roles = bindingsToSend(defaults, fields)
  const firstProblem = Object.entries(roles)
    .map(([alias, role]) => {
      const problem = roleProblem(role)
      return problem === undefined
        ? undefined
        : t('executionRoles.bindings.problem', { alias, problem: t(ROLE_PROBLEM_KEYS[problem]) })
    })
    .find((problem) => problem !== undefined)
  return (
    <>
      <ActionButton
        label={t('executionRoles.bindings.change')}
        disabledReason={
          notPermitted ??
          (aliases.length === 0 ? t('executionRoles.bindings.noAliases') : undefined)
        }
        onClick={start}
        data-action="change-bindings"
      />
      <FormDialog
        open={open}
        onOpenChange={setOpen}
        title={t('executionRoles.bindings.title', { environment: environment.slug })}
        description={t('executionRoles.bindings.body')}
        submitLabel={t('executionRoles.plan')}
        problem={firstProblem}
        onSubmit={() =>
          createPlan(() =>
            client.operation('planExecutionRoleBindings', {
              params: { projectId, environmentId: environment.environmentId },
              body: { roles },
            }),
          )
        }
      >
        {aliases.map((alias) => (
          <div key={alias} className="flex flex-col gap-1">
            <Label htmlFor={`${id}-${alias}`}>
              <UntrustedName name={alias} mono expandable={false} />
            </Label>
            <Input
              id={`${id}-${alias}`}
              size="small"
              className="font-mono"
              autoComplete="off"
              spellCheck={false}
              placeholder={defaults[alias]}
              value={fields[alias] ?? ''}
              onChange={(event) => setFields({ ...fields, [alias]: event.target.value })}
            />
          </div>
        ))}
        <p className="m-0 text-xs text-foreground-light">
          {Object.keys(roles).length === 0
            ? t('executionRoles.bindings.none')
            : Object.keys(roles).length === 1
              ? t('executionRoles.bindings.countOne')
              : t('executionRoles.bindings.count', { count: Object.keys(roles).length })}
        </p>
      </FormDialog>
    </>
  )
}

// ----- exceptions -----

function Exceptions({
  roles,
  projectId,
  product,
  project,
  show,
}: {
  readonly roles: ProjectExecutionRoles
  readonly projectId: string
  readonly product: string
  readonly project: string
  readonly show: ExceptionFilter
}): ReactNode {
  const Link = useLinkComponent()
  const shown = shownExceptions(roles.exceptions, show)
  const revoked = roles.exceptions.length - shownExceptions(roles.exceptions, 'active').length
  const slugOf = (environmentId: string) =>
    roles.environments.find((e) => e.environmentId === environmentId)?.slug
  const base = `${projectHref(product, project)}/execution-roles`
  return (
    <section aria-labelledby="execution-roles-exceptions" className="flex flex-col gap-3">
      <SectionHeading
        id="execution-roles-exceptions"
        title={t('executionRoles.exceptions.title')}
        description={t('executionRoles.exceptions.description')}
        action={<DeclareException roles={roles} projectId={projectId} />}
      />
      {revoked === 0 && show === 'active' ? null : (
        <nav aria-label={t('executionRoles.exceptions.filter')} className="flex gap-3 text-sm">
          <Link
            href={base}
            aria-current={show === 'active' ? 'page' : undefined}
            className={
              show === 'active' ? 'font-medium' : 'text-foreground-light underline focus-ring'
            }
          >
            {t('executionRoles.exceptions.show.active')}
          </Link>
          <Link
            href={`${base}?show=all`}
            aria-current={show === 'all' ? 'page' : undefined}
            className={
              show === 'all' ? 'font-medium' : 'text-foreground-light underline focus-ring'
            }
          >
            {t('executionRoles.exceptions.show.all', { count: revoked })}
          </Link>
        </nav>
      )}
      {shown.length === 0 ? (
        <p className="m-0 text-sm text-foreground-light" data-empty="exceptions">
          {show === 'all'
            ? t('executionRoles.exceptions.empty.all')
            : t('executionRoles.exceptions.empty.active')}
        </p>
      ) : (
        <div className="min-w-0 overflow-x-auto">
          <Table>
            <TableCaption className="sr-only">{t('executionRoles.exceptions.title')}</TableCaption>
            <TableHeader>
              <TableRow>
                <TableHead scope="col">{t('executionRoles.column.role')}</TableHead>
                <TableHead scope="col">{t('executionRoles.column.environment')}</TableHead>
                <TableHead scope="col">{t('executionRoles.column.state')}</TableHead>
                <TableHead scope="col">{t('executionRoles.column.reason')}</TableHead>
                <TableHead scope="col">
                  <span className="sr-only">{t('executionRoles.column.actions')}</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {shown.map((exception) => (
                <ExceptionRow
                  key={exception.id}
                  exception={exception}
                  environment={slugOf(exception.environmentId)}
                  projectId={projectId}
                />
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </section>
  )
}

function ExceptionRow({
  exception,
  environment,
  projectId,
}: {
  readonly exception: ExecutionRoleException
  readonly environment: string | undefined
  readonly projectId: string
}): ReactNode {
  const standing = standingOf(exception)
  return (
    <TableRow data-exception={exception.id} data-standing={standing}>
      <TableCell className="align-top text-sm">
        <UntrustedName name={exception.role} mono label={t('executionRoles.column.role')} />
        <div className="text-xs text-foreground-light">
          {t('executionRoles.exception.bypassrls')}
        </div>
      </TableCell>
      <TableCell className="align-top font-mono text-sm">
        {environment ?? exception.environmentId}
      </TableCell>
      <TableCell className="align-top text-xs">
        <div className="text-sm">{t(STANDING_KEYS[standing])}</div>
        <div className="text-foreground-light">
          {t('executionRoles.exception.declared')}{' '}
          <ObservedTime observedAt={exception.declaredAt} withDate />
        </div>
        {exception.reviewBy === null ? null : (
          <div className="text-foreground-light">
            {t('executionRoles.exception.reviewBy', { date: exception.reviewBy })}
          </div>
        )}
        {exception.revokedAt === null ? null : (
          <div className="text-foreground-light">
            {t('executionRoles.exception.revoked')}{' '}
            <ObservedTime observedAt={exception.revokedAt} withDate />
          </div>
        )}
      </TableCell>
      <TableCell className="max-w-md align-top text-xs">
        <UntrustedText
          text={exception.reason}
          maxLines={3}
          label={t('executionRoles.column.reason')}
        />
        {exception.revokeReason === null ? null : (
          <div className="mt-2 text-foreground-light">
            {t('executionRoles.exception.revokeReason')}{' '}
            <UntrustedText text={exception.revokeReason} maxLines={2} />
          </div>
        )}
      </TableCell>
      <TableCell className="align-top">
        {exception.state === 'active' ? (
          <RevokeException exception={exception} projectId={projectId} />
        ) : null}
      </TableCell>
    </TableRow>
  )
}

function todayIso(): string {
  return new Date().toISOString().slice(0, 10)
}

/**
 * "Declare an exception" (`planExecutionRoleException`, human only; production
 * needs an approval): one role may serve although it has BYPASSRLS, in one
 * environment, with a reason and an optional review date after which it
 * excuses nothing.
 */
function DeclareException({
  roles,
  projectId,
}: {
  readonly roles: ProjectExecutionRoles
  readonly projectId: string
}): ReactNode {
  const { client } = useApi()
  const createPlan = useGuardedPlan()
  const id = useId()
  const notPermitted = useManageReason(roles.environments.map((e) => e.environmentId))
  const first = roles.environments[0]?.environmentId ?? ''
  const [open, setOpen] = useState(false)
  const [environmentId, setEnvironmentId] = useState(first)
  const [role, setRole] = useState('')
  const [reason, setReason] = useState('')
  const [reviewBy, setReviewBy] = useState('')
  const chosen = roles.environments.find((e) => e.environmentId === environmentId)
  const roleIssue = roleProblem(role.trim())
  const reasonIssue = reasonProblem(reason, 20)
  const dateIssue = reviewDateProblem(reviewBy, todayIso())
  const problem =
    roleIssue !== undefined
      ? t(ROLE_PROBLEM_KEYS[roleIssue])
      : reasonIssue !== undefined
        ? t(REASON_PROBLEM_KEYS[reasonIssue])
        : dateIssue === 'invalid'
          ? t('executionRoles.reviewBy.invalid')
          : dateIssue === 'past'
            ? t('executionRoles.reviewBy.past')
            : undefined
  const start = () => {
    setEnvironmentId(first)
    setRole('')
    setReason('')
    setReviewBy('')
    setOpen(true)
  }
  return (
    <>
      <ActionButton
        label={t('executionRoles.declare')}
        disabledReason={
          notPermitted ??
          (roles.environments.length === 0 ? t('executionRoles.environments.empty') : undefined)
        }
        onClick={start}
        data-action="declare-exception"
      />
      <FormDialog
        open={open}
        onOpenChange={setOpen}
        title={t('executionRoles.declare.title')}
        description={t('executionRoles.declare.body')}
        submitLabel={t('executionRoles.plan')}
        problem={problem}
        onSubmit={() =>
          createPlan(() =>
            client.operation('planExecutionRoleException', {
              params: { projectId, environmentId },
              body: {
                role: role.trim(),
                reason,
                ...(reviewBy === '' ? {} : { reviewBy }),
              },
            }),
          )
        }
      >
        <SelectField
          label={t('executionRoles.column.environment')}
          value={environmentId}
          options={roles.environments.map((e) => ({ value: e.environmentId, label: e.slug }))}
          onChange={setEnvironmentId}
        />
        {chosen !== undefined && chosen.tier !== 'nonprod' ? (
          <p className="m-0 text-xs text-foreground-light" data-production="">
            {t('executionRoles.declare.production')}
          </p>
        ) : null}
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${id}-role`}>{t('executionRoles.column.role')}</Label>
          <Input
            id={`${id}-role`}
            size="small"
            className="font-mono"
            autoComplete="off"
            spellCheck={false}
            value={role}
            onChange={(event) => setRole(event.target.value)}
          />
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${id}-reason`}>{t('executionRoles.column.reason')}</Label>
          <Textarea
            id={`${id}-reason`}
            rows={3}
            maxLength={1000}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
          />
          <p className="m-0 text-xs text-foreground-lighter">{t('executionRoles.reason.hint')}</p>
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${id}-review`}>{t('executionRoles.reviewBy')}</Label>
          <Input
            id={`${id}-review`}
            type="date"
            size="small"
            value={reviewBy}
            onChange={(event) => setReviewBy(event.target.value)}
          />
          <p className="m-0 text-xs text-foreground-lighter">{t('executionRoles.reviewBy.hint')}</p>
        </div>
      </FormDialog>
    </>
  )
}

/** "Revoke" (`planExecutionRoleExceptionRevocation`): plans that bound the exception become stale. */
function RevokeException({
  exception,
  projectId,
}: {
  readonly exception: ExecutionRoleException
  readonly projectId: string
}): ReactNode {
  const { client } = useApi()
  const createPlan = useGuardedPlan()
  const id = useId()
  const notPermitted = useManageReason([exception.environmentId])
  const [open, setOpen] = useState(false)
  const [reason, setReason] = useState('')
  const issue = reasonProblem(reason, 1)
  return (
    <>
      <ActionButton
        label={t('executionRoles.revoke')}
        disabledReason={notPermitted}
        onClick={() => {
          setReason('')
          setOpen(true)
        }}
        data-action="revoke-exception"
      />
      <FormDialog
        open={open}
        onOpenChange={setOpen}
        title={t('executionRoles.revoke.title')}
        description={t('executionRoles.revoke.body')}
        submitLabel={t('executionRoles.plan')}
        destructive
        problem={issue === undefined ? undefined : t(REASON_PROBLEM_KEYS[issue])}
        onSubmit={() =>
          createPlan(() =>
            client.operation('planExecutionRoleExceptionRevocation', {
              params: { projectId, exceptionId: exception.id },
              body: { reason },
            }),
          )
        }
      >
        <p className="m-0 text-sm">
          <UntrustedName name={exception.role} mono label={t('executionRoles.column.role')} />
        </p>
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${id}-reason`}>{t('executionRoles.column.reason')}</Label>
          <Textarea
            id={`${id}-reason`}
            rows={3}
            maxLength={1000}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
          />
        </div>
      </FormDialog>
    </>
  )
}
