import {
  Input,
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@exponetdb/ui'
import { ResourceSheet, ResourceSheetAlert, UntrustedName } from '@exponetdb/ui-patterns'
import { useInfiniteQuery } from '@tanstack/react-query'
import { type ReactNode, useId, useRef, useState } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { usePlanAction } from '../../lib/api/plan-action.ts'
import { describeError, t } from '../../lib/i18n/i18n.ts'
import { toReadable } from '../../lib/query/readable.ts'
import { useMe } from '../../lib/session/guard.tsx'
import { holdsForAll } from '../../lib/session/holds-at.ts'
import { CreateButton } from '../../lib/ui/create-button.tsx'
import { Field } from '../access/fields.tsx'
import { ListView } from '../access/list-view.tsx'
import { loadedPages } from '../access/paged-list.ts'
import { LoadMore } from '../target-ops/paged.tsx'
import { type Product, productPagesQuery, SETTINGS_PAGE_LIMIT } from './keys.ts'
import { DISPLAY_NAME, SLUG } from './registry-names.ts'
import { SettingsFrame } from './settings-frame.tsx'

/**
 * `/settings/products`: the products of the registry (the first segment of
 * every target path), page by page ("Load more"). "New product" in the header
 * (and in the empty list) opens the resource sheet; a new product is a plan
 * (`POST /products`, needs `registry.manage`), its review page opens and
 * nothing exists until it is applied. Display names are untrusted text.
 */

export function ProductsPage(): ReactNode {
  const { client } = useApi()
  const me = useMe()
  const canManage = holdsForAll(me, 'registry.manage')
  const [creating, setCreating] = useState(false)
  const products = useInfiniteQuery(productPagesQuery(client))
  const readable = toReadable(loadedPages(products), {
    missing: (page) =>
      page.nextCursor === null
        ? undefined
        : [t('settings.products.more', { count: page.items.length || SETTINGS_PAGE_LIMIT })],
  })
  const create = canManage ? (
    <CreateButton onClick={() => setCreating(true)}>{t('settings.products.new')}</CreateButton>
  ) : undefined
  return (
    <SettingsFrame
      title={t('settings.products.title')}
      description={t('settings.products.description')}
      actions={create}
    >
      {canManage ? null : (
        <p className="text-sm text-foreground-light">{t('settings.products.missing')}</p>
      )}
      <section aria-label={t('settings.products.list')} className="flex flex-col gap-4">
        <ListView
          readable={readable}
          error={products.error}
          what={t('settings.products.what')}
          permission="targets.read"
          isEmpty={(page) => page.items.length === 0 && page.nextCursor === null}
          emptyTitle={t('settings.products.empty.title')}
          emptyDescription={t('settings.products.empty.body')}
          emptyAction={create}
          onRetry={() => void products.refetch()}
          busy={products.isFetching && !products.isFetchingNextPage}
        >
          {(page) =>
            page.items.length === 0 ? null : (
              <>
                <ProductTable products={page.items} />
                <LoadMore
                  more={page.nextCursor !== null}
                  loading={products.isFetchingNextPage}
                  onLoad={() => void products.fetchNextPage()}
                  label={t('settings.products.loadMore')}
                />
              </>
            )
          }
        </ListView>
      </section>
      {creating ? <ProductSheet onClose={() => setCreating(false)} /> : null}
    </SettingsFrame>
  )
}

function ProductTable({ products }: { readonly products: readonly Product[] }): ReactNode {
  return (
    <Table id="product-list">
      <TableCaption className="sr-only">{t('settings.products.caption')}</TableCaption>
      <TableHeader>
        <TableRow>
          <TableHead scope="col">{t('settings.products.column.name')}</TableHead>
          <TableHead scope="col">{t('settings.products.column.slug')}</TableHead>
          <TableHead scope="col">{t('settings.products.column.id')}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {products.map((product) => (
          <TableRow key={product.id} data-product={product.id}>
            <TableCell>
              <UntrustedName
                name={product.displayName}
                label={t('settings.products.column.name')}
              />
            </TableCell>
            <TableCell>
              <code className="font-mono text-xs">{product.slug}</code>
            </TableCell>
            <TableCell>
              <code className="font-mono text-xs text-foreground-light">{product.id}</code>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )
}

/** The "New product" sheet: slug and display name; the submit creates the plan. */
function ProductSheet({ onClose }: { readonly onClose: () => void }): ReactNode {
  const { client } = useApi()
  const createPlan = usePlanAction()
  const id = useId()
  const [slug, setSlug] = useState('')
  const [name, setName] = useState('')
  const [errors, setErrors] = useState<{ slug?: string; name?: string }>({})
  const [failure, setFailure] = useState('')
  const [busy, setBusy] = useState(false)
  const inFlight = useRef(false)

  const submit = async (): Promise<void> => {
    const next = {
      ...(SLUG.test(slug.trim()) ? {} : { slug: t('settings.slug.invalid') }),
      ...(DISPLAY_NAME.test(name.trim()) ? {} : { name: t('settings.displayName.invalid') }),
    }
    setErrors(next)
    if (next.slug !== undefined || next.name !== undefined || inFlight.current) return
    inFlight.current = true
    setBusy(true)
    setFailure('')
    try {
      await createPlan(() =>
        client.operation('planProduct', {
          body: { slug: slug.trim(), displayName: name.trim() },
        }),
      )
    } catch (error) {
      setFailure(describeError(error))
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
      title={t('settings.products.sheet.title')}
      description={t('settings.products.sheet.description')}
      submitLabel={t('settings.products.create.submit')}
      onSubmit={submit}
      pending={busy}
      dirty={slug !== '' || name !== ''}
      formId="product-create"
    >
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
      <Field id={`${id}-name`} label={t('settings.displayName')} error={errors.name}>
        <Input
          id={`${id}-name`}
          autoComplete="off"
          maxLength={120}
          value={name}
          aria-invalid={errors.name !== undefined}
          onChange={(event) => setName(event.target.value)}
        />
      </Field>
      <p className="m-0 text-sm text-foreground-light">{t('resource.plan.note')}</p>
      <ResourceSheetAlert>{failure}</ResourceSheetAlert>
    </ResourceSheet>
  )
}
