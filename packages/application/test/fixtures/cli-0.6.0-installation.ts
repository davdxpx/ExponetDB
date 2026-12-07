/**
 * Frozen fixture: how CLI 0.6.0 reads `GET /installation`.
 *
 * Verbatim copies from commit 059963077a97c6acc0e95565b30d3e247ca371b6
 * (`davdxpx/ExponetDB#80`, the commit of the tag `cli@0.6.0`):
 *
 * - `InstallationSchema` from `packages/contracts/src/rest/resources.ts`;
 * - the acceptance rule of `matchesContract` from `apps/cli/src/cli/remote.ts`
 *   (its `return (…)`; the original reads the schema from the route table).
 *
 * Only the text between the `verbatim` markers is copied; it is never edited.
 * `installation-version.test.ts` compares it with the archived originals when
 * that commit is in the clone. `InstallationIdSchema` is today's: since
 * 05996307 only its description changed, not what it accepts.
 */
import { InstallationIdSchema } from '@exponetdb/contracts'
import * as z from 'zod'

// <verbatim packages/contracts/src/rest/resources.ts>
export const InstallationSchema = z
  .object({
    installationId: InstallationIdSchema.optional().meta({
      description:
        "This installation's id (Wave 6, additive): a client that recorded it notices when another installation answers at the same origin.",
    }),
    version: z.string().regex(/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/),
    minCliVersion: z
      .string()
      .regex(/^\d+\.\d+\.\d+$/)
      .optional()
      .meta({
        description:
          'The oldest CLI release this server still serves (additive, TC-040): a CLI below it stops with `cli_outdated` and the command to update, instead of failing on the first response it cannot read.',
      }),
    contracts: z.object({
      restApi: z.literal('v1'),
      mcpCatalog: z.literal('exponetdb.mcp/v1'),
      nodeProtocol: z.literal('exponetdb.node/v1'),
      migrationManifest: z.literal('exponetdb.migration/v1'),
      projectConfig: z.literal('exponetdb.project/v1'),
    }),
    features: z.array(z.string().regex(/^[a-z][a-z0-9_.-]{0,63}$/)),
    oauthClientRegistration: z.enum(['open', 'review']).optional().meta({
      description:
        'How this installation admits a new OAuth client (Wave 8, additive; `EXPONETDB_OAUTH_CLIENT_REGISTRATION`, OD-5): `open` approves a new CIMD or DCR client automatically, `review` waits for an administrator. A person still consents in both modes. Absent when the serving process does not report it.',
    }),
  })
  .meta({ id: 'Installation' })
// </verbatim>

/** CLI 0.6.0's verdict on a response body: valid, or wrong only by unknown keys. */
export function matchesContract060(body: unknown): boolean {
  const parsed = InstallationSchema.safeParse(body)
  // <verbatim apps/cli/src/cli/remote.ts>
  return (
    parsed !== undefined &&
    (parsed.success || parsed.error.issues.every((i) => i.code === 'unrecognized_keys'))
  )
  // </verbatim>
}
