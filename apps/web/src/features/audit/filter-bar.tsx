import { ChevronDown, X } from '@exponetdb/icons'
import { Button, cn } from '@exponetdb/ui'
import { formatUtc, useNavigate } from '@exponetdb/ui-patterns'
import { useQuery } from '@tanstack/react-query'
import { type ReactNode, useRef, useState } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { t } from '../../lib/i18n/i18n.ts'
import { useMe } from '../../lib/session/guard.tsx'
import { holdsForAll } from '../../lib/session/holds-at.ts'
import { identityChoicesQuery, targetChoicesQuery } from '../access/scope-reads.ts'
import { inlineName } from '../consent/inline-name.ts'
import { outcomeLabel } from './event-model.ts'
import { actionWords } from './event-words.ts'
import { FilterForm, personLabel } from './filter-form.tsx'
import { AUDIT_FILTERS, type AuditSearch, auditHref } from './search.ts'

/**
 * What narrows the audit search: the three questions asked most as buttons, every other filter
 * behind "Filters", and each filter that is on in words, so a list that is not the whole log
 * always says so and each filter can be taken back alone. The filters live in the address.
 */
export function FilterBar({ search }: { readonly search: AuditSearch }): ReactNode {
  const navigate = useNavigate()
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const go = (next: Partial<Record<keyof AuditSearch, string | undefined>>): void =>
    navigate(auditHref({ ...search, ...next } as AuditSearch))
  const quick = [
    ['failed', t('audit.filter.quickChoice.failed'), search.result === 'failed'],
    ['denied', t('audit.filter.quickChoice.denied'), search.result === 'denied'],
    ['self', t('audit.filter.quickChoice.self'), search.actor === 'self'],
  ] as const
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          ref={button}
          type="button"
          size="small"
          variant="default"
          aria-expanded={open}
          aria-controls="audit-filter-panel"
          iconRight={
            <ChevronDown
              aria-hidden="true"
              className={cn(
                'transition-transform motion-reduce:transition-none',
                open && 'rotate-180',
              )}
            />
          }
          onClick={() => setOpen(!open)}
        >
          {t('audit.filter.open')}
        </Button>
        <fieldset className="m-0 flex min-w-0 flex-wrap items-center gap-2 border-0 p-0">
          <legend className="sr-only">{t('audit.filter.quickChoice')}</legend>
          {quick.map(([id, label, on]) => (
            <Button
              key={id}
              type="button"
              size="small"
              variant={on ? 'secondary' : 'outline'}
              aria-pressed={on}
              onClick={() =>
                go(
                  id === 'self'
                    ? { actor: on ? undefined : 'self' }
                    : { result: on ? undefined : id },
                )
              }
            >
              {label}
            </Button>
          ))}
        </fieldset>
      </div>
      <ActiveFilters
        search={search}
        onRemove={(name) => {
          button.current?.focus()
          go({ [name]: undefined })
        }}
        onClear={() => {
          button.current?.focus()
          navigate('/audit')
        }}
      />
      {/* Mounted only while open: the names it offers are not read before. */}
      <div id="audit-filter-panel" hidden={!open}>
        {open ? (
          <FilterForm
            search={search}
            onSearched={() => {
              setOpen(false)
              button.current?.focus()
            }}
          />
        ) : null}
      </div>
    </div>
  )
}

function ActiveFilters(props: {
  readonly search: AuditSearch
  readonly onRemove: (name: keyof AuditSearch) => void
  readonly onClear: () => void
}): ReactNode {
  const { client } = useApi()
  const { search } = props
  const canReadPeople = holdsForAll(useMe(), 'access.read')
  // Names for the IDs of the address; until they are read, and when that fails, the ID stands.
  const targets = useQuery({
    ...targetChoicesQuery(client),
    enabled: search.target !== undefined,
  })
  const people = useQuery(
    identityChoicesQuery(client, canReadPeople && search.identity !== undefined),
  )
  const person = people.data?.items.find(({ id }) => id === search.identity)
  const target = targets.data?.items.find(({ id }) => id === search.target)
  const words = (name: keyof AuditSearch, value: string): string => {
    switch (name) {
      case 'actor':
        return t('audit.filter.actor.self')
      case 'result':
        return search.result === undefined ? value : outcomeLabel(search.result)
      case 'action': {
        // Two actions can share their words; the filter means exactly one.
        const own = actionWords(value)
        return own === undefined
          ? value
          : t('audit.filter.chip.action', { words: own, action: value })
      }
      case 'target':
        return target === undefined ? value : (inlineName(target.path, 80) ?? value)
      case 'identity':
        return person === undefined ? value : personLabel(person)
      case 'from':
      case 'to':
        return formatUtc(value) ?? value
      case 'client':
      case 'grant':
        return value
    }
  }
  const label = {
    actor: t('audit.filter.actor'),
    identity: t('audit.filter.person'),
    client: t('audit.details.client'),
    grant: t('audit.filter.grant'),
    action: t('audit.filter.action'),
    result: t('audit.filter.result'),
    target: t('audit.filter.targetChoice'),
    from: t('audit.filter.from'),
    to: t('audit.filter.to'),
  } satisfies Record<keyof AuditSearch, string>
  // "Anyone" is what the search does without a filter.
  const on = AUDIT_FILTERS.flatMap((name) => {
    const value = search[name]
    return value === undefined || value === 'any' ? [] : [[name, value] as const]
  })
  if (on.length === 0) return null
  return (
    <ul
      aria-label={t('audit.filter.active')}
      className="m-0 flex list-none flex-wrap items-center gap-2 p-0"
    >
      {on.map(([name, value]) => {
        const text = t('audit.filter.chip', { name: label[name], value: words(name, value) })
        return (
          <li key={name} data-filter={name} className="min-w-0">
            <button
              type="button"
              aria-label={t('audit.filter.remove', { filter: text })}
              className="flex max-w-full items-center gap-1.5 rounded-full border bg-surface-100 px-3 py-1 text-left text-xs hover:bg-surface-200 focus-ring"
              onClick={() => props.onRemove(name)}
            >
              <span className="min-w-0 wrap-anywhere">{text}</span>
              <X aria-hidden="true" className="size-3 shrink-0 text-foreground-light" />
            </button>
          </li>
        )
      })}
      <li>
        <Button type="button" variant="text" size="tiny" onClick={props.onClear}>
          {t('audit.filter.clear')}
        </Button>
      </li>
    </ul>
  )
}
