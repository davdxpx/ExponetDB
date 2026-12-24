import { Plus, X } from '@exponetdb/icons'
import { Button } from '@exponetdb/ui'
import { MarkedCode, takeCodePoints } from '@exponetdb/ui-patterns'
import { type ReactNode, useEffect, useRef } from 'react'
import { t } from '../../lib/i18n/i18n.ts'
import { SavedMenu } from './saved-menu.tsx'
import type { SavedRef, SqlTab, TabsState } from './sql-model.ts'

const TAB_TITLE_MAX = 28

/** The first line of a tab's text as its title (untrusted text, shown marked). */
function tabTitle(tab: SqlTab): string {
  if (tab.saved !== undefined) return tab.saved.name
  const first = tab.sql
    .split('\n')
    .find((line) => line.trim().length > 0)
    ?.trim()
  return first === undefined || first.length === 0
    ? tab.mode === 'query'
      ? t('sql.tabs.newQuery')
      : t('sql.tabs.newDraft')
    : first
}

/**
 * A tab's title inside its button: cut at 28 code points and marked like any
 * untrusted text (hidden and direction characters by code point), with no
 * control of its own, because a button may not hold another one.
 */
function TabTitle(props: { readonly text: string }): ReactNode {
  const cut = takeCodePoints(props.text, TAB_TITLE_MAX)
  return (
    <span className="min-w-0 truncate">
      <MarkedCode text={cut.head} className="bg-transparent p-0 font-sans text-xs" />
      {cut.truncated ? <span aria-hidden="true">…</span> : null}
    </span>
  )
}

export function TabStrip(props: {
  readonly tabs: TabsState
  readonly onSelect: (id: string) => void
  readonly onClose: (id: string) => void
  readonly onNew: () => void
  /** The actions of the saved query of the selected tab (its owner only). */
  readonly onRename: () => void
  readonly onVisibility: (saved: SavedRef, visibility: SavedRef['visibility']) => void
  readonly onCopy: () => void
}): ReactNode {
  const { active } = props.tabs
  const selectedRef = useRef<HTMLLIElement>(null)
  // A strip wider than the page scrolls: the tab that was opened or chosen is brought into sight.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the active tab is the trigger
  useEffect(() => {
    selectedRef.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [active])
  return (
    <nav aria-label={t('sql.tabs.label')} className="flex min-w-0 items-center gap-2">
      <ul className="m-0 flex min-w-0 list-none items-center gap-1.5 overflow-x-auto p-0">
        {props.tabs.tabs.map((tab, index) => {
          const selected = tab.id === active
          return (
            <li
              key={tab.id}
              ref={selected ? selectedRef : undefined}
              className="flex shrink-0 items-center rounded-md border border-transparent text-foreground-light data-[selected=true]:border-default data-[selected=true]:bg-surface-100 data-[selected=true]:text-foreground"
              data-selected={selected}
              data-origin={tab.origin}
            >
              <Button
                variant="text"
                size="tiny"
                aria-current={selected ? 'true' : undefined}
                onClick={() => props.onSelect(tab.id)}
                className="max-w-[14rem]"
              >
                <span className="sr-only">
                  {t('sql.tabs.position', {
                    n: index + 1,
                    mode: tab.mode === 'query' ? t('sql.mode.query') : t('sql.mode.draft'),
                  })}
                </span>
                <TabTitle text={tabTitle(tab)} />
              </Button>
              {selected && tab.saved?.owned === true ? (
                <SavedMenu
                  iconOnly
                  label={t('sql.tabs.savedMenu', { n: index + 1 })}
                  visibility={tab.saved.visibility}
                  onRename={props.onRename}
                  onVisibility={(visibility) => {
                    if (tab.saved !== undefined) props.onVisibility(tab.saved, visibility)
                  }}
                  onCopy={props.onCopy}
                />
              ) : null}
              <Button
                variant="text"
                size="tiny"
                aria-label={t('sql.tabs.close', { n: index + 1 })}
                onClick={() => props.onClose(tab.id)}
              >
                <X aria-hidden="true" size={12} strokeWidth={1.5} />
              </Button>
            </li>
          )
        })}
      </ul>
      <Button
        variant="text"
        size="tiny"
        className="shrink-0"
        icon={<Plus aria-hidden="true" strokeWidth={1.5} />}
        onClick={props.onNew}
      >
        {t('sql.tabs.new')}
      </Button>
    </nav>
  )
}
