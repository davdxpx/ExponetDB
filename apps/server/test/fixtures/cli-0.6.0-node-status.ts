/**
 * Frozen fixture: how the released CLIs 0.6.0 to 0.10.0 read `GET /nodes/{nodeId}`.
 *
 * A verbatim copy of `NodeStatusSchema` at the tag `cli@0.6.0`, the same at every tag up to
 * `cli@0.10.0`; never edited. What it extends is today's. Those CLIs forgive unknown keys and
 * refuse every other difference (`matchesContract`, apps/cli/src/cli/remote.ts).
 */
import {
  ClusterIdSchema,
  NodeSchema,
  ObservationSourceSchema,
  TimestampSchema,
} from '@exponetdb/contracts'
import * as z from 'zod'

const name = (max: number, description: string) => z.string().min(1).max(max).meta({ description })

// <verbatim packages/contracts/src/rest/resources.ts>
export const NodeStatusSchema = NodeSchema.extend({
  clusters: z.array(
    z.object({
      clusterId: ClusterIdSchema.nullable(),
      localName: name(64, 'Local cluster name such as 17/main.'),
      running: z.boolean(),
      pendingRestart: z.boolean(),
      serverCertificateExpiresAt: TimestampSchema.nullable(),
    }),
  ),
  host: z
    .object({
      loadAverage1m: z.number().min(0),
      memoryUsedBytes: z.int().min(0),
      diskUsedPercent: z.number().min(0).max(100),
    })
    .nullable(),
  nodeCertificateExpiresAt: TimestampSchema.nullable(),
  source: ObservationSourceSchema,
  observedAt: TimestampSchema,
}).meta({ id: 'NodeStatus' })
// </verbatim>

export function matchesReleasedCli(body: unknown): boolean {
  const parsed = NodeStatusSchema.safeParse(body)
  return parsed.success || parsed.error.issues.every((i) => i.code === 'unrecognized_keys')
}
