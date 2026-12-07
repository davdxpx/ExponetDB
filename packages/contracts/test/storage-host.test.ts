import { describe, expect, it } from 'vitest'
import {
  BackupRepositoryAdoptRequestSchema,
  reservedStorageHostSuffix,
  STORAGE_RESERVED_HOST_SUFFIXES,
  StorageHostSchema,
} from '../src/index.ts'

describe('storage endpoint hosts (UXT-2 round 2 F-N3)', () => {
  it('refuses every reserved suffix with a message that names it, and accepts a real store', () => {
    for (const suffix of STORAGE_RESERVED_HOST_SUFFIXES) {
      const parsed = StorageHostSchema.safeParse(`s3.lab${suffix}`)
      expect(parsed.success, suffix).toBe(false)
      expect(parsed.error?.issues[0]?.message, suffix).toContain(`reserved name ${suffix}`)
    }
    expect(StorageHostSchema.safeParse('s3.eu-central-1.amazonaws.com').success).toBe(true)
    // A suffix is a whole label: a name that merely contains one is accepted.
    expect(reservedStorageHostSuffix('mytest.example-store.net')).toBeUndefined()
  })
  it('names the field of the adoption request', () => {
    const parsed = BackupRepositoryAdoptRequestSchema.safeParse({
      layer: 'l1_physical',
      engine: 'pgbackrest',
      provider: 's3_compatible',
      location: {
        endpointHost: 's3.walk.exdb-lab.test',
        region: 'eu-central',
        bucket: 'uxt2-backups',
        prefix: 'analytics/',
        stanza: 'analytics',
        repoIndex: 1,
      },
    })
    expect(parsed.success).toBe(false)
    expect(parsed.error?.issues.map((i) => i.path.join('/'))).toContain('location/endpointHost')
  })
})
