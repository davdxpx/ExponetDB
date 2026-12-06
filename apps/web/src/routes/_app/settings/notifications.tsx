import { createFileRoute } from '@tanstack/react-router'
import { InboxPage } from '../../../features/break-glass/inbox-page.tsx'
import { inboxSearch } from '../../../features/break-glass/search.ts'

/** The in-product notification inbox and, for owners and admins, the external channels. */
export const Route = createFileRoute('/_app/settings/notifications')({
  validateSearch: inboxSearch,
  component: NotificationsRoute,
})

function NotificationsRoute() {
  const search = Route.useSearch()
  return <InboxPage search={search} />
}
