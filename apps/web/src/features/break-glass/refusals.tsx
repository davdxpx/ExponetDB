import type { ReactNode } from 'react'
import { t } from '../../lib/i18n/i18n.ts'
import type { RefusalView } from './model.ts'

/** Why break-glass is not available or was refused: each reason, its code and what to do. */
export function RefusalList({
  refusals,
}: {
  readonly refusals: readonly RefusalView[]
}): ReactNode {
  return (
    <ul className="m-0 flex list-none flex-col gap-2 p-0" data-refusals="">
      {refusals.map((refusal, index) => (
        <li
          // A refusal has no id of its own; the order is the server's.
          // biome-ignore lint/suspicious/noArrayIndexKey: stable order of one read
          key={`${refusal.code}-${index}`}
          data-refusal-code={refusal.code}
          className="flex flex-col gap-0.5 rounded-md border border-default px-3 py-2 text-sm"
        >
          <span>
            {refusal.text}{' '}
            <code className="font-mono text-xs text-foreground-lighter">({refusal.code})</code>
          </span>
          <span className="text-xs text-foreground-light">
            <span className="font-medium">{t('breakGlass.panel.whatToDo')}: </span>
            {refusal.fix}
          </span>
        </li>
      ))}
    </ul>
  )
}
