import { createFileRoute } from '@tanstack/react-router'
import { SectionIndex } from '../../../shell/section-index.tsx'

/** `/settings`: the section's first page this person is offered. */
export const Route = createFileRoute('/_app/settings/')({
  component: () => <SectionIndex section="settings" />,
})
