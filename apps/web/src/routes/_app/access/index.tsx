import { createFileRoute } from '@tanstack/react-router'
import { SectionIndex } from '../../../shell/section-index.tsx'

/** `/access`: the section's first page this person is offered. */
export const Route = createFileRoute('/_app/access/')({
  component: () => <SectionIndex section="access" />,
})
