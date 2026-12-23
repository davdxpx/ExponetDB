import { defineConfig } from 'vitest/config'
import { sharedConfig } from '../../vitest.shared.ts'

export default defineConfig({
  ...sharedConfig,
  test: {
    ...sharedConfig.test,
    // The fault drills have a configuration of their own (vitest.drill.config.ts).
    exclude: [...(sharedConfig.test?.exclude ?? []), 'test/**/*.drill.test.ts'],
  },
})
