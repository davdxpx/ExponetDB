import * as z from 'zod'

/**
 * The machine-oriented next step (maturation AGT, 2026-12-05): one small
 * structure, used on every refusal (`ToolError`, `Problem`) and on every
 * operation (`OperationView.resolution`), so an agent reads the same field
 * wherever it lands. Kinds:
 *
 * - `retry`: the same request may succeed later unchanged (after
 *   `pollAfterSeconds` when given);
 * - `wait`: the server or another operation is still working; observe again
 *   (after `pollAfterSeconds`), do not repeat the request;
 * - `replan`: the plan or operation can no longer run; make a new plan;
 * - `fix_input`: change the request (arguments, bundle, filters) and send it again;
 * - `ask_human`: only a person can continue (an approval, a human-only step,
 *   a decision about a stuck operation); stop and tell your human;
 * - `ask_admin`: an administrator must change configuration, roles, grants
 *   or the installation; stop and report;
 * - `none`: nothing to do (finished, or a terminal answer with no follow-up).
 *
 * Additive in `exponetdb.errors/v1` (error-model.md §3.1): clients that do not
 * know the field ignore it; the kinds are an open set (a client treats an
 * unknown kind as `ask_human`).
 */
export const RESOLUTION_KINDS = [
  'retry',
  'wait',
  'replan',
  'fix_input',
  'ask_human',
  'ask_admin',
  'none',
] as const
export type ResolutionKind = (typeof RESOLUTION_KINDS)[number]

export const ResolutionKindSchema = z.enum(RESOLUTION_KINDS).meta({ id: 'ResolutionKind' })

export const ResolutionSchema = z
  .object({
    kind: ResolutionKindSchema,
    pollAfterSeconds: z.int().min(1).max(3600).optional(),
    reason: z.string().max(512).optional(),
  })
  .meta({
    id: 'Resolution',
    description:
      'Next step: retry, wait (observe again after pollAfterSeconds), replan, fix_input, ask_human or ask_admin (stop and report), none. Unknown kind: ask_human.',
  })
export type Resolution = z.infer<typeof ResolutionSchema>
