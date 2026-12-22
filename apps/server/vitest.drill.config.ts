import { defineConfig } from 'vitest/config'
import { targetIntegrationConfig } from '../../vitest.shared.ts'

/**
 * Fault drills (`*.drill.test.ts`, exponetdb-docs/14-roadmap/fault-drills.md): a worker as a
 * process of its own that is killed, frozen or cut off while it changes a real database. They need
 * the servers of the integration tests. Run every night, never as part of `verify`: one drill
 * waits for a lease to run out (30 s).
 */
export default defineConfig({
  ...targetIntegrationConfig,
  test: {
    ...targetIntegrationConfig.test,
    include: ['test/drills/*.drill.test.ts'],
    testTimeout: 300_000,
    // One file crashes and fills the servers the others use.
    fileParallelism: false,
  },
})
