import { createFileRoute } from '@tanstack/react-router'
import { AccessReviewPage } from '../../../features/access/access-review-page.tsx'

/** Access review: the live role bindings that reach production (authorization.md §3.3). */
export const Route = createFileRoute('/_app/access/review')({
  component: AccessReviewPage,
})
