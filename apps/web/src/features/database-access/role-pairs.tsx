import type { DatabaseAccessComparison } from '@exponetdb/sdk/operations'
import { Button } from '@exponetdb/ui'
import { UntrustedName, useLinkComponent, useNavigate } from '@exponetdb/ui-patterns'
import { type FormEvent, type ReactNode, useId, useState } from 'react'
import { t } from '../../lib/i18n/i18n.ts'
import { withNodes } from '../../lib/i18n/with-nodes.tsx'
import { NativeSelect } from '../access/fields.tsx'
import { inlineName } from '../consent/inline-name.ts'
import { useTargetHref } from '../target-ops/links.ts'
import { Section } from '../target-ops/section.tsx'
import { useSides } from './differences.tsx'
import { compareSuffix, PAIRS_MAX, type RolePair } from './search.ts'

/** Roles that carry the environment in their name are told apart from missing ones by a person. */
export function PairRoles({
  roles,
  pairs,
}: {
  readonly roles: DatabaseAccessComparison['rolesOnOneSide']
  readonly pairs: readonly RolePair[]
}): ReactNode {
  const navigate = useNavigate()
  const href = useTargetHref()
  const sides = useSides()
  const [left, setLeft] = useState('')
  const [right, setRight] = useState('')
  if (roles.left.items.length === 0 || roles.right.items.length === 0) return null
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (left === '' || right === '') return
    navigate(href(compareSuffix(sides.right.slug, [...pairs, { left, right }])))
  }
  const unnamed =
    roles.left.total - roles.left.items.length + roles.right.total - roles.right.items.length
  if (pairs.length >= PAIRS_MAX) {
    return <p className="text-sm">{t('accessCompare.pairs.full', { count: PAIRS_MAX })}</p>
  }
  return (
    <Section
      title={t('accessCompare.pairs.title')}
      description={t('accessCompare.pairs.description')}
    >
      {unnamed === 0 ? null : (
        <p className="text-sm">{t('accessCompare.pairs.more', { count: unnamed })}</p>
      )}
      <form onSubmit={submit} className="flex flex-wrap items-end gap-3">
        <RoleChoice
          environment={sides.left.slug}
          names={roles.left.items.map((r) => r.name)}
          value={left}
          onChange={setLeft}
        />
        <RoleChoice
          environment={sides.right.slug}
          names={roles.right.items.map((r) => r.name)}
          value={right}
          onChange={setRight}
        />
        <Button type="submit" variant="default" size="small" disabled={left === '' || right === ''}>
          {t('accessCompare.pairs.add')}
        </Button>
      </form>
    </Section>
  )
}

function RoleChoice({
  environment,
  names,
  value,
  onChange,
}: {
  readonly environment: string
  readonly names: readonly string[]
  readonly value: string
  readonly onChange: (name: string) => void
}): ReactNode {
  const id = useId()
  return (
    <div className="flex min-w-0 max-w-full flex-col gap-1">
      <label htmlFor={id} className="text-sm font-medium">
        {t('accessCompare.pairs.label', { environment })}
      </label>
      <NativeSelect
        id={id}
        value={value}
        className="max-w-full"
        onChange={(event) => onChange(event.target.value)}
        options={[
          { value: '', label: t('accessCompare.pairs.choose') },
          ...[...names]
            .sort()
            .map((name) => ({ value: name, label: inlineName(name, 63) ?? name })),
        ]}
      />
    </div>
  )
}

/** The pairs of the address, each with the way to drop it, also when the server refused them. */
export function ChosenPairs({ pairs }: { readonly pairs: readonly RolePair[] }): ReactNode {
  const Link = useLinkComponent()
  const href = useTargetHref()
  const sides = useSides()
  if (pairs.length === 0) return null
  return (
    <ul data-list="pairs" className="flex flex-col gap-2 text-sm">
      {pairs.map((pair, index) => (
        <li key={JSON.stringify(pair)} className="flex flex-wrap items-center gap-x-3">
          <span className="min-w-0">
            {withNodes(t('accessCompare.pairs.line'), {
              left: <UntrustedName name={pair.left} mono expandable={false} />,
              right: <UntrustedName name={pair.right} mono expandable={false} />,
            })}
          </span>
          <Link
            href={href(
              compareSuffix(
                sides.right.slug,
                pairs.filter((_, i) => i !== index),
              ),
            )}
            className="text-primary underline focus-ring"
          >
            {t('accessCompare.pairs.remove')}
          </Link>
        </li>
      ))}
    </ul>
  )
}
