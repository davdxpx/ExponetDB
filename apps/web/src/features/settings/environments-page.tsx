import { Button, Input } from '@exponetdb/ui'
import {
  ReadableView,
  ResourceSheet,
  ResourceSheetAlert,
  TierChip,
  UntrustedName,
} from '@exponetdb/ui-patterns'
import { useQuery } from '@tanstack/react-query'
import { type ReactNode, useId, useRef, useState } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { usePlanAction } from '../../lib/api/plan-action.ts'
import { describeError, t } from '../../lib/i18n/i18n.ts'
import { toReadable } from '../../lib/query/readable.ts'
import { useMe } from '../../lib/session/guard.tsx'
import { holdsAt, holdsForSomeProduct } from '../../lib/session/holds-at.ts'
import { CreateButton } from '../../lib/ui/create-button.tsx'
import { Field, NativeSelect } from '../access/fields.tsx'
import { ListView } from '../access/list-view.tsx'
import {
  byRank,
  changeOf,
  draftOf,
  type EnvironmentDraft,
  evidenceChains,
  validRank,
} from './environment-model.ts'
import {
  type Environment,
  environmentsQuery,
  type Product,
  productsQuery,
  SETTINGS_PAGE_LIMIT,
} from './keys.ts'
import { DISPLAY_NAME, SLUG } from './registry-names.ts'
import { SettingsFrame } from './settings-frame.tsx'

/**
 * `/settings/environments`: the environments of each product with their tier
 * (taken from the contract, never from a slug), their order and the evidence
 * chain a production change follows. "New environment" in the header (and in
 * a product's empty list, there with that product chosen) and a row's "Edit"
 * open the resource sheet. A change of tier, evidence, order or name, and a
 * new environment, are plans (`registry.manage`); the review page opens. A
 * production environment carries the production chip.
 */
type Sheet =
  | { readonly kind: 'new'; readonly product: Product | undefined }
  | { readonly kind: 'edit'; readonly product: Product; readonly environment: Environment }

export function EnvironmentsPage(): ReactNode {
  const { client } = useApi()
  const me = useMe()
  // An environment belongs to its product: a role in one product manages those of that product.
  const canCreate = holdsForSomeProduct(me, 'registry.manage')
  const [sheet, setSheet] = useState<Sheet | undefined>(undefined)
  const products = useQuery(productsQuery(client))
  const readable = toReadable(products, {
    missing: (page) =>
      page.nextCursor === null
        ? undefined
        : [t('settings.products.more', { count: SETTINGS_PAGE_LIMIT })],
  })
  return (
    <SettingsFrame
      title={t('settings.environments.title')}
      description={t('settings.environments.description')}
      actions={
        canCreate ? (
          <CreateButton onClick={() => setSheet({ kind: 'new', product: undefined })}>
            {t('settings.environments.new')}
          </CreateButton>
        ) : undefined
      }
    >
      {canCreate ? null : (
        <p className="text-sm text-foreground-light">{t('settings.registry.missing')}</p>
      )}
      <ListView
        readable={readable}
        error={products.error}
        what={t('settings.products.what')}
        permission="targets.read"
        isEmpty={(page) => page.items.length === 0}
        emptyTitle={t('settings.products.empty.title')}
        emptyDescription={t('settings.environments.noProducts')}
        onRetry={() => void products.refetch()}
        busy={products.isFetching}
      >
        {(page) => (
          <div className="flex flex-col gap-10">
            {page.items.map((product) => (
              <ProductEnvironments
                key={product.id}
                product={product}
                onNew={() => setSheet({ kind: 'new', product })}
                onEdit={(environment) => setSheet({ kind: 'edit', product, environment })}
              />
            ))}
          </div>
        )}
      </ListView>
      {sheet === undefined ? null : sheet.kind === 'edit' ? (
        <EnvironmentSheet
          product={sheet.product}
          environment={sheet.environment}
          onClose={() => setSheet(undefined)}
        />
      ) : (
        <NewEnvironmentSheet initial={sheet.product} onClose={() => setSheet(undefined)} />
      )}
    </SettingsFrame>
  )
}

function ProductEnvironments({
  product,
  onNew,
  onEdit,
}: {
  readonly product: Product
  readonly onNew: () => void
  readonly onEdit: (environment: Environment) => void
}): ReactNode {
  const { client } = useApi()
  const me = useMe()
  const canManage = holdsAt(me, 'registry.manage', { productId: product.id })
  // A change of an environment is a production decision: only a role on a production one carries it.
  const manages = (environment: Environment): boolean =>
    canManage ||
    (environment.tier === 'prod' &&
      holdsAt(me, 'registry.manage', { environmentId: environment.id }))
  const environments = useQuery(environmentsQuery(client, product.id))
  const id = useId()
  const readable = toReadable(environments, {
    missing: (page) =>
      page.nextCursor === null
        ? undefined
        : [t('settings.environments.more', { count: SETTINGS_PAGE_LIMIT })],
  })
  return (
    <section
      aria-labelledby={`${id}-title`}
      className="flex flex-col gap-3"
      data-product={product.id}
    >
      <h2 id={`${id}-title`} className="text-base font-medium text-foreground">
        <UntrustedName name={product.displayName} label={t('settings.products.column.name')} />{' '}
        <code className="font-mono text-xs text-foreground-light">{product.slug}</code>
      </h2>
      <ListView
        readable={readable}
        error={environments.error}
        what={t('settings.environments.what')}
        permission="targets.read"
        isEmpty={(page) => page.items.length === 0}
        emptyTitle={t('settings.environments.empty.title')}
        emptyDescription={t('settings.environments.empty.body')}
        emptyAction={
          canManage ? (
            <CreateButton onClick={onNew}>{t('settings.environments.new')}</CreateButton>
          ) : undefined
        }
        onRetry={() => void environments.refetch()}
        busy={environments.isFetching}
      >
        {(page) =>
          page.items.length === 0 ? null : (
            <div className="flex flex-col gap-3">
              <Chains environments={page.items} />
              <ul className="environment-list m-0 flex list-none flex-col divide-y divide-border p-0">
                {byRank(page.items).map((environment) => (
                  <EnvironmentRow
                    key={environment.id}
                    environment={environment}
                    onEdit={manages(environment) ? () => onEdit(environment) : undefined}
                  />
                ))}
              </ul>
            </div>
          )
        }
      </ListView>
    </section>
  )
}

function Chains({ environments }: { readonly environments: readonly Environment[] }): ReactNode {
  const chains = evidenceChains(environments)
  if (chains.length === 0) {
    return <p className="text-sm text-foreground-light">{t('settings.environments.chain.none')}</p>
  }
  return (
    <div className="flex flex-col gap-1">
      <p className="text-sm text-foreground">{t('settings.environments.chain')}</p>
      <ul className="flex flex-col gap-0.5">
        {chains.map((chain) => (
          <li key={chain.join('>')} className="font-mono text-xs text-foreground-light">
            {chain.join(' → ')}
          </li>
        ))}
      </ul>
    </div>
  )
}

function EnvironmentRow({
  environment,
  onEdit,
}: {
  readonly environment: Environment
  readonly onEdit: (() => void) | undefined
}): ReactNode {
  return (
    <li
      className="flex flex-wrap items-center gap-x-3 gap-y-1 py-3 text-sm"
      data-environment={environment.id}
      data-tier={environment.tier}
    >
      <span className="font-medium text-foreground">
        <UntrustedName name={environment.displayName} label={t('settings.displayName')} />
      </span>
      <code className="font-mono text-xs text-foreground-light">{environment.slug}</code>
      <TierChip tier={environment.tier} />
      <span className="text-foreground-light">
        {environment.evidenceFrom === null
          ? t('settings.environments.evidence.none')
          : t('settings.environments.evidence.from', { slug: environment.evidenceFrom })}
      </span>
      <span className="text-foreground-lighter">
        {t('settings.environments.rank', { rank: environment.rank })}
      </span>
      <span className="text-foreground-lighter">
        {t('settings.environments.revision', { revision: environment.revision })}
      </span>
      {onEdit === undefined ? null : (
        <Button
          type="button"
          variant="default"
          size="tiny"
          className="ml-auto"
          aria-haspopup="dialog"
          aria-label={t('settings.environments.edit.label', { slug: environment.slug })}
          onClick={onEdit}
        >
          {t('settings.environments.edit')}
        </Button>
      )}
    </li>
  )
}

/**
 * "New environment" from the header: the product is chosen in the sheet (or comes from the
 * product's empty list); its environments are read for the evidence choices.
 */
function NewEnvironmentSheet({
  initial,
  onClose,
}: {
  readonly initial: Product | undefined
  readonly onClose: () => void
}): ReactNode {
  const { client } = useApi()
  const me = useMe()
  const products = useQuery(productsQuery(client))
  const [productId, setProductId] = useState(initial?.id ?? '')
  const product = products.data?.items.find((item) => item.id === productId) ?? initial
  const id = useId()
  return (
    <EnvironmentSheet
      product={product}
      onClose={onClose}
      productField={(error, onChoose) => (
        <ReadableView
          readable={toReadable(products)}
          what={t('settings.products.what')}
          onRetry={() => void products.refetch()}
          busy={products.isFetching}
          headingLevel={3}
          ready={(page) => (
            <Field
              id={`${id}-product`}
              label={t('settings.environments.sheet.product')}
              error={error}
            >
              <NativeSelect
                id={`${id}-product`}
                value={productId}
                aria-invalid={error !== undefined}
                options={[
                  { value: '', label: t('settings.environments.sheet.product.placeholder') },
                  ...page.items
                    .filter((item) => holdsAt(me, 'registry.manage', { productId: item.id }))
                    .map((item) => ({ value: item.id, label: item.slug })),
                ]}
                onChange={(event) => {
                  setProductId(event.target.value)
                  onChoose()
                }}
              />
            </Field>
          )}
        />
      )}
    />
  )
}

const EMPTY: EnvironmentDraft = { displayName: '', tier: 'nonprod', evidenceFrom: '', rank: '' }

type Problems = Partial<Record<'product' | 'slug' | 'name' | 'rank' | 'form', string>>

/** A new environment (without `environment`) or a change of one, as a plan, in the sheet. */
function EnvironmentSheet({
  product,
  environment,
  productField,
  onClose,
}: {
  readonly product: Product | undefined
  readonly environment?: Environment
  /** The product choice of a new environment from the header (its error, and a reset hook). */
  readonly productField?: (error: string | undefined, onChoose: () => void) => ReactNode
  readonly onClose: () => void
}): ReactNode {
  const { client } = useApi()
  const createPlan = usePlanAction()
  const id = useId()
  const siblingsQuery = useQuery({
    ...environmentsQuery(client, product?.id ?? ''),
    enabled: product !== undefined,
  })
  const siblings = siblingsQuery.data?.items ?? []
  const [slug, setSlug] = useState('')
  const start = environment === undefined ? EMPTY : draftOf(environment)
  const [draft, setDraft] = useState<EnvironmentDraft>(start)
  const [errors, setErrors] = useState<Problems>({})
  const [busy, setBusy] = useState(false)
  const inFlight = useRef(false)
  const evidenceOptions = [
    { value: '', label: t('settings.environments.evidence.noneOption') },
    ...byRank(siblings)
      .filter((sibling) => sibling.id !== environment?.id)
      .map((sibling) => ({ value: sibling.slug, label: sibling.slug })),
  ]
  const dirty =
    slug !== '' ||
    draft.displayName !== start.displayName ||
    draft.tier !== start.tier ||
    draft.evidenceFrom !== start.evidenceFrom ||
    draft.rank !== start.rank

  const submit = async (): Promise<void> => {
    const next: Problems = {}
    if (product === undefined) next.product = t('settings.environments.sheet.product.required')
    if (environment === undefined && !SLUG.test(slug.trim())) next.slug = t('settings.slug.invalid')
    if (!DISPLAY_NAME.test(draft.displayName.trim())) next.name = t('settings.displayName.invalid')
    if (draft.rank.trim() !== '' && !validRank(draft.rank)) next.rank = t('settings.rank.invalid')
    if (environment !== undefined && draft.rank.trim() === '')
      next.rank = t('settings.rank.invalid')
    const change = environment === undefined ? undefined : changeOf(environment, draft)
    if (
      change !== undefined &&
      Object.keys(change).length === 0 &&
      Object.keys(next).length === 0
    ) {
      next.form = t('settings.environments.edit.noChange')
    }
    setErrors(next)
    if (Object.keys(next).length > 0 || inFlight.current || product === undefined) return
    inFlight.current = true
    setBusy(true)
    try {
      if (environment === undefined || change === undefined) {
        const rank = draft.rank.trim()
        await createPlan(() =>
          client.operation('planEnvironment', {
            params: { productId: product.id },
            body: {
              slug: slug.trim(),
              displayName: draft.displayName.trim(),
              tier: draft.tier,
              evidenceFrom: draft.evidenceFrom === '' ? null : draft.evidenceFrom,
              ...(rank === '' ? {} : { rank: Number(rank) }),
            },
          }),
        )
      } else {
        await createPlan(() =>
          client.operation('planEnvironmentChange', {
            params: { productId: product.id, environmentId: environment.id },
            body: change,
          }),
        )
      }
    } catch (error) {
      setErrors({ form: describeError(error) })
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }

  return (
    <ResourceSheet
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
      title={
        environment === undefined
          ? t('settings.environments.sheet.title')
          : t('settings.environments.edit.title', { slug: environment.slug })
      }
      description={
        environment === undefined
          ? t('settings.environments.sheet.description')
          : t('settings.environments.edit.description')
      }
      formLabel={
        environment === undefined
          ? t('settings.environments.create.title')
          : t('settings.environments.edit.form', { slug: environment.slug })
      }
      submitLabel={
        environment === undefined
          ? t('settings.environments.create.submit')
          : t('settings.environments.edit.submit')
      }
      onSubmit={submit}
      pending={busy}
      dirty={dirty}
      formId={environment === undefined ? 'environment-create' : 'environment-edit'}
    >
      <div className="environment-form flex flex-col gap-4">
        {productField === undefined
          ? null
          : productField(errors.product, () => {
              setErrors((current) => ({ ...current, product: undefined }))
              setDraft((current) => ({ ...current, evidenceFrom: '' }))
            })}
        {environment === undefined ? (
          <Field
            id={`${id}-slug`}
            label={t('settings.slug')}
            description={t('settings.slug.hint')}
            error={errors.slug}
          >
            <Input
              id={`${id}-slug`}
              autoComplete="off"
              spellCheck={false}
              maxLength={39}
              className="font-mono"
              value={slug}
              aria-invalid={errors.slug !== undefined}
              aria-describedby={`${id}-slug-description`}
              onChange={(event) => setSlug(event.target.value)}
            />
          </Field>
        ) : null}
        <Field id={`${id}-name`} label={t('settings.displayName')} error={errors.name}>
          <Input
            id={`${id}-name`}
            autoComplete="off"
            maxLength={120}
            value={draft.displayName}
            aria-invalid={errors.name !== undefined}
            onChange={(event) => setDraft({ ...draft, displayName: event.target.value })}
          />
        </Field>
        <Field
          id={`${id}-tier`}
          label={t('settings.environments.tier')}
          description={t('settings.environments.tier.hint')}
        >
          <NativeSelect
            id={`${id}-tier`}
            value={draft.tier}
            aria-describedby={`${id}-tier-description`}
            options={[
              { value: 'nonprod', label: t('settings.tier.nonprod') },
              { value: 'prod', label: t('settings.tier.prod') },
            ]}
            onChange={(event) =>
              setDraft({ ...draft, tier: event.target.value === 'prod' ? 'prod' : 'nonprod' })
            }
          />
        </Field>
        {draft.tier === 'prod' && environment?.tier !== 'prod' ? (
          <p className="m-0 text-sm text-foreground-light">
            {t('settings.environments.tier.prodNote')}
          </p>
        ) : null}
        <Field id={`${id}-evidence`} label={t('settings.environments.evidence')}>
          <NativeSelect
            id={`${id}-evidence`}
            value={draft.evidenceFrom}
            options={evidenceOptions}
            onChange={(event) => setDraft({ ...draft, evidenceFrom: event.target.value })}
          />
        </Field>
        <Field
          id={`${id}-rank`}
          label={t('settings.environments.rankLabel')}
          description={t('settings.rank.hint')}
          error={errors.rank}
        >
          <Input
            id={`${id}-rank`}
            inputMode="numeric"
            autoComplete="off"
            maxLength={4}
            value={draft.rank}
            aria-invalid={errors.rank !== undefined}
            aria-describedby={`${id}-rank-description`}
            onChange={(event) => setDraft({ ...draft, rank: event.target.value })}
          />
        </Field>
      </div>
      {environment === undefined ? (
        <p className="m-0 text-sm text-foreground-light">{t('resource.plan.note')}</p>
      ) : null}
      <ResourceSheetAlert>{errors.form}</ResourceSheetAlert>
    </ResourceSheet>
  )
}
