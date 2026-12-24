import { Navigate } from '@tanstack/react-router'
import { type ReactNode, useMemo } from 'react'
import { useMe } from '../lib/session/guard.tsx'
import { offeredPermissions } from '../lib/session/holds-at.ts'
import { NAV_SECTIONS, type SectionId, shownSections } from './navigation.ts'

/**
 * The address of a section itself (`/settings`): it goes on to the page the rail opens for this
 * person, the section's first or the first they are offered. Whoever is offered none gets the
 * first, which names the missing permission. It replaces itself, so Back never lands on it again.
 */
export function SectionIndex({ section }: { readonly section: SectionId }): ReactNode {
  const me = useMe()
  const page = useMemo(() => {
    const own = (s: { readonly id: SectionId }) => s.id === section
    return (shownSections(offeredPermissions(me)).find(own) ?? NAV_SECTIONS.find(own))?.path
  }, [me, section])
  // The path is one of the navigation, which the router types as any string.
  return <Navigate to={page ?? '/'} replace />
}
