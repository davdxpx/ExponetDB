// Derived from supabase/supabase packages/ui-patterns/src/CommandMenu/api/CommandMenuList.tsx @ 8b9af568. Apache-2.0 (Copyright 2024 Supabase); package declared MIT. Modified for ExponetDB.
import { CommandList, cn } from '@exponetdb/ui'
import {
  type ComponentPropsWithoutRef,
  type ComponentRef,
  forwardRef,
  type ReactNode,
  useContext,
  useEffect,
  useRef,
} from 'react'

import { CommandMenuEmpty } from '../internal/command-menu-empty.tsx'
import { CommandMenuGroup } from '../internal/command-menu-group.tsx'
import { CommandMenuItem } from '../internal/command-menu-item.tsx'
import { SelectionContext } from '../internal/selection.ts'
import { useCommands } from './hooks/commands-hooks.ts'
import { useCommandMenuQuery } from './hooks/query-hooks.ts'
import { TextHighlighter } from './text-highlighter.tsx'

const CommandMenuList = forwardRef<
  ComponentRef<typeof CommandList>,
  ComponentPropsWithoutRef<typeof CommandList> & {
    /**
     * What the app found for the search, as groups of options above the commands. The list does
     * not filter them (mount them with `forceMount`), so the app passes how many there are.
     */
    found?: ReactNode
    foundCount?: number
    /** The words of the state line, where the list holds more than commands. */
    statusText?: (state: { searching: boolean; count: number }) => string
  }
>(({ className, found, foundCount = 0, statusText, ...props }, ref) => {
  const commandSections = useCommands()
  const query = useCommandMenuQuery()

  const shown = commandSections
    .map((section) => ({
      section,
      commands: section.commands.filter((command) => !command.defaultHidden || query),
    }))
    .filter(({ commands }) => commands.length > 0)

  const forcedCount = shown.reduce(
    (total, { section, commands }) =>
      total + commands.filter((command) => command.forceMount ?? section.forceMount).length,
    0,
  )

  // Results that arrive while no command matches would leave nothing selected, and Enter without
  // effect: then the first entry is selected. A selection the person sees is never moved.
  const select = useContext(SelectionContext)
  const list = useRef<ComponentRef<typeof CommandList> | null>(null)
  useEffect(() => {
    if (select === undefined || foundCount === 0) return
    const element = list.current
    if (!element || element.querySelector('[cmdk-item][aria-selected="true"]') !== null) return
    const first = element.querySelector('[cmdk-item]')?.getAttribute('data-value')
    if (first) select(first)
  })

  return (
    <>
      <CommandList
        ref={(element) => {
          list.current = element
          if (typeof ref === 'function') ref(element)
          else if (ref) ref.current = element
        }}
        label="Commands"
        className={cn(
          'max-h-[initial] overflow-y-auto overflow-x-hidden bg-transparent',
          className,
        )}
        {...props}
      >
        {found}
        {shown.map(({ section, commands }) => (
          <CommandMenuGroup key={section.id} heading={section.name} forceMount={section.forceMount}>
            {commands.map((command) => (
              <CommandMenuItem key={command.id} command={command}>
                <TextHighlighter>{command.name}</TextHighlighter>
              </CommandMenuItem>
            ))}
          </CommandMenuGroup>
        ))}
      </CommandList>
      {/* Outside the listbox, which may hold options and groups only. */}
      <CommandMenuEmpty forcedCount={forcedCount + foundCount} statusText={statusText} />
    </>
  )
})
CommandMenuList.displayName = 'CommandMenuList'

export { CommandMenuList }
