import type { CredentialView, PgRole, PgSetting } from '@exponetdb/sdk/operations'
import {
  Checkbox,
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
  DeadlineTime,
  KeyValueList,
  ObservedTime,
  type ReadSource,
  SourceLabel,
  TierChip,
  UntrustedName,
  useLinkComponent,
} from '@exponetdb/ui-patterns'
import { useQuery } from '@tanstack/react-query'
import { type ReactNode, useId, useState } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { type MessageKey, t } from '../../lib/i18n/i18n.ts'
import { nounPhrase } from '../target/phrases.ts'
import type { Target } from '../target/queries.ts'
import { clusterPath } from '../target-ops/ids.ts'
import {
  clusterCredentialsQuery,
  policySettingsQuery,
  targetRolesQuery,
  targetSettingsQuery,
} from '../target-ops/keys.ts'
import { ReadSection } from '../target-ops/read-section.tsx'
import { Section } from '../target-ops/section.tsx'
import { TargetPage } from '../target-ops/target-page.tsx'
import { CopyButton } from '../targets/copy.tsx'
import { ConnectSection } from './connect-section.tsx'
import { type DataReadModel, dataReadOf } from './data-read.ts'
import { LifecycleSection } from './lifecycle-section.tsx'
import { readableSetting } from './setting-units.ts'

const MODE_LABELS: Readonly<Record<DataReadModel['mode'], MessageKey>> = {
  by_tier: 'configuration.dataRead.mode.by_tier',
  enabled: 'configuration.dataRead.mode.enabled',
  agents_restricted: 'configuration.dataRead.mode.agents_restricted',
  humans_only: 'configuration.dataRead.mode.humans_only',
  disabled: 'configuration.dataRead.mode.disabled',
  unreadable: 'configuration.dataRead.mode.unreadable',
}

const FROM_LABELS: Readonly<Record<DataReadModel['from'], MessageKey>> = {
  target: 'configuration.dataRead.from.target',
  environment: 'configuration.dataRead.from.environment',
  project: 'configuration.dataRead.from.project',
  product: 'configuration.dataRead.from.product',
  installation: 'configuration.dataRead.from.installation',
  default: 'configuration.dataRead.from.default',
}

/**
 * `/t/<product>/<project>/<environment>/configuration`: how the target is
 * set up. What the Control Store registry says about it, where applications
 * connect (for people who may see endpoint addresses), the data-read policy
 * that applies to it, the PostgreSQL settings (a named state: the Control
 * Plane has no read of them), the roles of its cluster and the target's
 * lifecycle. Nothing changes here directly: the lifecycle actions and the
 * settings on their own pages are plans that open for review.
 */
export function ConfigurationPage(): ReactNode {
  return (
    <TargetPage section="configuration" description={t('configuration.description')}>
      {(target) => (
        <>
          <TargetFacts target={target} />
          <ConnectSection target={target} />
          <DataReadPolicy target={target} />
          <PostgresSettings target={target} />
          <DatabaseRoles target={target} />
          <ClusterRoles target={target} />
          <LifecycleSection target={target} />
        </>
      )}
    </TargetPage>
  )
}

function TargetFacts({ target }: { readonly target: Target }): ReactNode {
  const Link = useLinkComponent()
  const cluster = target.placement === null ? undefined : clusterPath(target.placement.clusterId)
  return (
    <Section
      id="target"
      title={t('configuration.target.title')}
      description={t('configuration.target.description')}
    >
      <KeyValueList
        items={[
          {
            id: 'path',
            label: t('configuration.target.path'),
            value: (
              <span className="inline-flex flex-wrap items-baseline gap-x-2">
                <UntrustedName name={target.path} mono label={t('configuration.target.path')} />
                <CopyButton
                  what={t('configuration.copy.path')}
                  label={t('configuration.copy.path.label')}
                  text={target.path}
                />
              </span>
            ),
          },
          {
            id: 'id',
            label: t('configuration.target.id'),
            value: (
              <span className="inline-flex flex-wrap items-baseline gap-x-2">
                <UntrustedName name={target.id} mono label={t('configuration.target.id')} />
                <CopyButton
                  what={t('configuration.copy.id')}
                  label={t('configuration.copy.id.label')}
                  text={target.id}
                />
              </span>
            ),
          },
          {
            // The environment is a name, the tier a class: one row each, so "staging" is never
            // read as the tier (UXT-2 F11).
            id: 'environment',
            label: t('configuration.target.environment'),
            value: (
              <UntrustedName
                name={target.environment.slug}
                mono
                label={t('configuration.target.environment')}
              />
            ),
          },
          {
            id: 'tier',
            label: t('configuration.target.tier'),
            value: <TierChip tier={target.tier} />,
          },
          { id: 'state', label: t('configuration.target.state'), value: target.state },
          {
            id: 'generation',
            label: t('configuration.target.generation'),
            value: String(target.generation),
          },
          {
            id: 'placement',
            label: t('configuration.target.placement'),
            value:
              target.placement === null ? (
                t('configuration.target.noPlacement')
              ) : (
                <>
                  <UntrustedName
                    name={target.placement.clusterName}
                    label={t('configuration.target.placement')}
                  />{' '}
                  <span className="text-foreground-light">
                    {t('configuration.target.mode', { mode: target.placement.managementMode })}
                  </span>{' '}
                  {target.placement.postgresVersion === null ? null : (
                    <UntrustedName
                      name={`PostgreSQL ${target.placement.postgresVersion}`}
                      label={t('configuration.target.version')}
                    />
                  )}{' '}
                  {cluster === undefined ? null : (
                    <Link href={cluster} className="text-primary underline focus-ring">
                      {t('configuration.target.openCluster')}
                    </Link>
                  )}
                </>
              ),
          },
        ]}
      />
    </Section>
  )
}

function DataReadPolicy({ target }: { readonly target: Target }): ReactNode {
  const { client } = useApi()
  const Link = useLinkComponent()
  const query = useQuery(policySettingsQuery(client))
  return (
    <Section
      id="data-read"
      title={t('configuration.dataRead.title')}
      description={t('configuration.dataRead.description')}
    >
      <ReadSection
        query={query}
        what={nounPhrase('configuration.dataRead.what')}
        permission="access.read"
        ready={(settings) => {
          const model = dataReadOf(settings, {
            target: target.id,
            environment: target.environmentId,
            project: target.projectId,
            product: target.productId,
          })
          if (model === undefined) {
            return <p className="m-0 text-sm">{t('configuration.dataRead.notListed')}</p>
          }
          return (
            <div className="flex flex-col gap-2" data-data-read={model.mode}>
              <KeyValueList
                items={[
                  {
                    id: 'mode',
                    label: t('configuration.dataRead.mode'),
                    value: t(MODE_LABELS[model.mode]),
                  },
                  {
                    id: 'from',
                    label: t('configuration.dataRead.from'),
                    value:
                      model.revision === null
                        ? t(FROM_LABELS[model.from])
                        : t('configuration.dataRead.fromRevision', {
                            from: t(FROM_LABELS[model.from]),
                            revision: model.revision,
                          }),
                  },
                  {
                    id: 'columns',
                    label: t('configuration.dataRead.columns'),
                    value:
                      model.sensitiveColumns.length === 0 ? (
                        t('configuration.dataRead.noColumns')
                      ) : (
                        <span className="flex flex-wrap gap-x-2">
                          {model.sensitiveColumns.map((pattern) => (
                            <UntrustedName
                              key={pattern}
                              name={pattern}
                              mono
                              label={t('configuration.dataRead.columns')}
                            />
                          ))}
                        </span>
                      ),
                  },
                ]}
              />
              <p className="m-0 text-xs text-foreground-light">
                {t('configuration.dataRead.note')}{' '}
                <Link href="/settings/policies" className="text-primary underline focus-ring">
                  {t('configuration.dataRead.change')}
                </Link>
              </p>
            </div>
          )
        }}
      />
    </Section>
  )
}

/**
 * The cluster's PostgreSQL settings as the target's database sees them (maturation DBX, UXT-2 F9),
 * read live by the observer; values that can carry a secret are withheld by the server and shown
 * as such. Filter by name or category, or show only the settings that differ from the default.
 */
function PostgresSettings({ target }: { readonly target: Target }): ReactNode {
  const { client } = useApi()
  const query = useQuery(targetSettingsQuery(client, target.path))
  const [filter, setFilter] = useState('')
  const [changedOnly, setChangedOnly] = useState(true)
  const filterId = useId()
  const changedId = useId()
  return (
    <Section
      id="postgres"
      title={t('configuration.postgres.title')}
      description={t('configuration.postgres.live')}
    >
      <div className="flex flex-wrap items-end gap-4">
        <div className="flex flex-col gap-1">
          <Label htmlFor={filterId}>{t('configuration.postgres.filter')}</Label>
          <Input
            id={filterId}
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="work_mem"
            className="w-64 max-w-full"
          />
        </div>
        <div className="flex items-center gap-2">
          <Checkbox
            id={changedId}
            checked={changedOnly}
            onCheckedChange={(v) => setChangedOnly(v === true)}
          />
          <Label htmlFor={changedId}>{t('configuration.postgres.changedOnly')}</Label>
        </div>
      </div>
      <ReadSection
        query={query}
        what={nounPhrase('configuration.postgres.what')}
        permission="diagnostics.read"
        missing={(value) => (value.truncated ? [t('configuration.postgres.more')] : undefined)}
        empty={{ isEmpty: (value) => value.settings.length === 0 }}
        ready={(value) => (
          <SettingsTable
            observed={<ReadFacts source={value.source} observedAt={value.observedAt} />}
            settings={readSessionLast(value.settings).filter(
              (s) =>
                (!changedOnly ||
                  // A setting the read's session sets itself may still differ on the cluster:
                  // it stays in the changed view with its "not visible" note (REV-DBX P3-3).
                  (s.source !== 'default' && s.source !== 'override')) &&
                (filter === '' ||
                  s.name.toLowerCase().includes(filter.toLowerCase()) ||
                  s.category.toLowerCase().includes(filter.toLowerCase())),
            )}
            total={value.settings.length}
          />
        )}
      />
    </Section>
  )
}

/**
 * The settings with the ones ExponetDB's read session sets itself after the others (UXT-2 round 2
 * F-N9): they stay in the changed view with their note, but never push real changes down.
 */
function readSessionLast(settings: readonly PgSetting[]): PgSetting[] {
  return [
    ...settings.filter((s) => s.source !== 'read_session'),
    ...settings.filter((s) => s.source === 'read_session'),
  ]
}

/** Where a live read comes from and when it was made (C-28), above its table. */
const READ_SOURCES: readonly ReadSource[] = [
  'live',
  'sampled',
  'cached',
  'agent_reported',
  'inferred',
]

function ReadFacts({
  source,
  observedAt,
}: {
  readonly source: string
  readonly observedAt: string
}): ReactNode {
  const known = READ_SOURCES.find((s) => s === source)
  return (
    <span className="inline-flex flex-wrap items-center gap-2 text-xs" data-read-facts="">
      {known === undefined ? <span>{source}</span> : <SourceLabel source={known} />}{' '}
      <ObservedTime observedAt={observedAt} />
    </span>
  )
}

function SettingsTable({
  settings,
  total,
  observed,
}: {
  readonly settings: readonly PgSetting[]
  readonly total: number
  readonly observed: ReactNode
}): ReactNode {
  return (
    <div className="flex flex-col gap-2">
      <p
        className="m-0 flex flex-wrap items-center gap-2 text-xs text-foreground-light"
        data-settings-count=""
      >
        {observed}
        <span>{t('configuration.postgres.count', { shown: settings.length, total })}</span>
      </p>
      {/* Wide values scroll inside the table, never the page (UXT-2 F13). */}
      <div className="max-w-full overflow-x-auto" data-table-scroll="">
        <Table>
          <TableCaption className="sr-only">{t('configuration.postgres.caption')}</TableCaption>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">{t('configuration.postgres.column.name')}</TableHead>
              <TableHead scope="col">{t('configuration.postgres.column.value')}</TableHead>
              <TableHead scope="col">{t('configuration.postgres.column.source')}</TableHead>
              <TableHead scope="col">{t('configuration.postgres.column.applies')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {settings.map((s) => (
              <TableRow key={s.name} data-setting={s.name}>
                <TableCell>
                  <UntrustedName
                    name={s.name}
                    mono
                    label={t('configuration.postgres.column.name')}
                  />
                  <div className="text-xs text-foreground-light">
                    <UntrustedName name={s.category} label={t('configuration.postgres.category')} />
                  </div>
                </TableCell>
                <TableCell className="max-w-[24rem] break-all">
                  {s.source === 'read_session' ? (
                    <span className="text-foreground-light" data-read-session="">
                      {t('configuration.postgres.readSession')}
                    </span>
                  ) : s.withheld ? (
                    <span className="text-foreground-light" data-withheld="">
                      {t('configuration.postgres.withheld')}
                    </span>
                  ) : s.value === null ? (
                    <span className="text-foreground-light">
                      {t('configuration.postgres.noValue')}
                    </span>
                  ) : (
                    <UntrustedName
                      name={readableSetting(s.value, s.unit)}
                      mono
                      label={t('configuration.postgres.column.value')}
                    />
                  )}
                  {s.pendingRestart ? (
                    <div className="text-xs text-warning" data-pending-restart="">
                      {t('configuration.postgres.pendingRestart')}
                    </div>
                  ) : null}
                </TableCell>
                <TableCell className="text-xs">
                  {s.source === 'read_session'
                    ? t('configuration.postgres.sourceSession')
                    : s.source}
                </TableCell>
                <TableCell className="text-xs">
                  {t(CONTEXT_TEXT[s.context] ?? 'configuration.postgres.context.other', {
                    context: s.context,
                  })}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </div>
  )
}

const CONTEXT_TEXT: Readonly<Record<string, MessageKey>> = {
  internal: 'configuration.postgres.context.internal',
  postmaster: 'configuration.postgres.context.postmaster',
  sighup: 'configuration.postgres.context.sighup',
  'superuser-backend': 'configuration.postgres.context.backend',
  backend: 'configuration.postgres.context.backend',
  superuser: 'configuration.postgres.context.session',
  user: 'configuration.postgres.context.session',
}

/**
 * The roles of the target's cluster (maturation DBX, UXT-2 F9): attributes and memberships from
 * `pg_roles`, read live by the observer; never a password. PostgreSQL's own `pg_` roles are hidden
 * unless asked for.
 */
function DatabaseRoles({ target }: { readonly target: Target }): ReactNode {
  const { client } = useApi()
  const query = useQuery(targetRolesQuery(client, target.path))
  const [predefined, setPredefined] = useState(false)
  const predefinedId = useId()
  return (
    <Section
      id="database-roles"
      title={t('configuration.pgRoles.title')}
      description={t('configuration.pgRoles.description')}
    >
      <div className="flex items-center gap-2">
        <Checkbox
          id={predefinedId}
          checked={predefined}
          onCheckedChange={(v) => setPredefined(v === true)}
        />
        <Label htmlFor={predefinedId}>{t('configuration.pgRoles.predefined')}</Label>
      </div>
      <ReadSection
        query={query}
        what={nounPhrase('configuration.pgRoles.what')}
        permission="diagnostics.read"
        missing={(value) => (value.truncated ? [t('configuration.pgRoles.more')] : undefined)}
        empty={{ isEmpty: (value) => value.roles.length === 0 }}
        ready={(value) => (
          <div className="flex flex-col gap-2">
            <ReadFacts source={value.source} observedAt={value.observedAt} />
            <PgRoleTable roles={value.roles.filter((r) => predefined || !r.predefined)} />
          </div>
        )}
      />
    </Section>
  )
}

function attributesOf(role: PgRole): string[] {
  const out: string[] = []
  if (role.superuser) out.push('SUPERUSER')
  out.push(role.login ? 'LOGIN' : 'NOLOGIN')
  if (role.createRole) out.push('CREATEROLE')
  if (role.createDb) out.push('CREATEDB')
  if (role.replication) out.push('REPLICATION')
  if (role.bypassRls) out.push('BYPASSRLS')
  if (!role.inherit) out.push('NOINHERIT')
  return out
}

function PgRoleTable({ roles }: { readonly roles: readonly PgRole[] }): ReactNode {
  return (
    <div className="max-w-full overflow-x-auto" data-table-scroll="">
      <Table>
        <TableCaption className="sr-only">{t('configuration.pgRoles.caption')}</TableCaption>
        <TableHeader>
          <TableRow>
            <TableHead scope="col">{t('configuration.pgRoles.column.name')}</TableHead>
            <TableHead scope="col">{t('configuration.pgRoles.column.attributes')}</TableHead>
            <TableHead scope="col">{t('configuration.pgRoles.column.memberOf')}</TableHead>
            <TableHead scope="col">{t('configuration.pgRoles.column.limits')}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {roles.map((role) => (
            <TableRow key={role.name} data-pg-role={role.name}>
              <TableCell>
                <UntrustedName
                  name={role.name}
                  mono
                  label={t('configuration.pgRoles.column.name')}
                />
              </TableCell>
              <TableCell className="font-mono text-xs">
                <span className={role.superuser ? 'text-destructive' : undefined}>
                  {attributesOf(role).join(' ')}
                </span>
              </TableCell>
              <TableCell className="text-xs">
                {role.memberOf.length === 0
                  ? t('configuration.pgRoles.none')
                  : role.memberOf.map((m, i) => (
                      <span key={m.role}>
                        {i === 0 ? null : ', '}
                        <UntrustedName
                          name={m.role}
                          mono
                          label={t('configuration.pgRoles.column.memberOf')}
                        />
                        {m.admin ? ` ${t('configuration.pgRoles.admin')}` : null}
                      </span>
                    ))}
              </TableCell>
              <TableCell className="text-xs">
                <div>
                  {role.connectionLimit < 0
                    ? t('configuration.pgRoles.noLimit')
                    : t('configuration.pgRoles.limit', { n: role.connectionLimit })}
                </div>
                {role.validUntil === null ? null : (
                  <div>
                    {t('configuration.pgRoles.validUntil')}{' '}
                    <DeadlineTime at={role.validUntil} withDate />
                  </div>
                )}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  )
}

function ClusterRoles({ target }: { readonly target: Target }): ReactNode {
  const placement = target.placement
  const Link = useLinkComponent()
  return (
    <Section
      id="roles"
      title={t('configuration.roles.title')}
      description={t('configuration.roles.description')}
    >
      {placement === null ? (
        <p className="m-0 text-sm text-foreground-light">{t('configuration.roles.noCluster')}</p>
      ) : (
        <CredentialRows clusterId={placement.clusterId} />
      )}
      <p className="m-0 text-sm">
        <Link href="/infrastructure/clusters" className="text-primary underline focus-ring">
          {t('configuration.roles.manage')}
        </Link>
      </p>
    </Section>
  )
}

function CredentialRows({ clusterId }: { readonly clusterId: string }): ReactNode {
  const { client } = useApi()
  const query = useQuery(clusterCredentialsQuery(client, clusterId))
  return (
    <ReadSection
      query={query}
      what={nounPhrase('configuration.roles.what')}
      permission="registry.manage"
      missing={(value) => (value.truncated ? [t('configuration.roles.more')] : undefined)}
      empty={{ isEmpty: (value) => value.items.length === 0 }}
      ready={(value) => <CredentialTable credentials={value.items} />}
    />
  )
}

function CredentialTable({
  credentials,
}: {
  readonly credentials: readonly CredentialView[]
}): ReactNode {
  return (
    <Table>
      <TableCaption className="sr-only">{t('configuration.roles.caption')}</TableCaption>
      <TableHeader>
        <TableRow>
          <TableHead scope="col">{t('configuration.roles.column.role')}</TableHead>
          <TableHead scope="col">{t('configuration.roles.column.access')}</TableHead>
          <TableHead scope="col">{t('configuration.roles.column.state')}</TableHead>
          <TableHead scope="col">{t('configuration.roles.column.verified')}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {credentials.map((credential) => (
          <TableRow key={credential.id} data-credential={credential.id}>
            <TableCell>
              <UntrustedName
                name={credential.roleName}
                mono
                label={t('configuration.roles.column.role')}
              />
            </TableCell>
            <TableCell>{credential.accessRole}</TableCell>
            <TableCell>
              {credential.state}
              {credential.failureCode === null ? null : (
                <div className="font-mono text-xs text-foreground-light">
                  {credential.failureCode}
                </div>
              )}
            </TableCell>
            <TableCell>
              {credential.verifiedAt === null ? (
                t('configuration.roles.notVerified')
              ) : (
                <ObservedTime observedAt={credential.verifiedAt} withDate />
              )}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )
}
