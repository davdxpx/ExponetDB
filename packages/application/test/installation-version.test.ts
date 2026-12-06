import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { InstallationSchema } from '@exponetdb/contracts'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { installationVersions } from '../src/index.ts'

/**
 * The four-part product version (versioning.md §3a) must not break a released
 * client. `version` stays SemVer (the projection MAJOR.MAJORFEATURE.FEATURE),
 * the exact value is the new optional `releaseVersion`. The proof runs the
 * response validation of CLI 0.6.0 (its contracts at the tag `cli@0.6.0` and
 * its acceptance rule: success, or only unknown keys) on the new answer.
 */

const ROOT = fileURLToPath(new URL('../../..', import.meta.url))

const answer = (build: string) => ({
  installationId: 'ins_01JBZ8Q3W1M0Y3K2N5R7T9V0XA',
  ...installationVersions(build),
  minCliVersion: '0.6.0',
  contracts: {
    restApi: 'v1',
    mcpCatalog: 'exponetdb.mcp/v1',
    nodeProtocol: 'exponetdb.node/v1',
    migrationManifest: 'exponetdb.migration/v1',
    projectConfig: 'exponetdb.project/v1',
  },
  features: [],
})

describe('installation versions', () => {
  it('projects a four-part version to SemVer and keeps the exact value', () => {
    expect(installationVersions('0.10.4.0')).toEqual({
      version: '0.10.4',
      releaseVersion: '0.10.4.0',
    })
    expect(installationVersions('1.0.0.3')).toEqual({ version: '1.0.0', releaseVersion: '1.0.0.3' })
    expect(installationVersions('0.0.0-dev')).toEqual({ version: '0.0.0-dev' })
    expect(installationVersions('0.2.0')).toEqual({ version: '0.2.0' })
  })

  it('never orders a later release below an earlier one, and stays above the last SemVer release', () => {
    const order = ['0.9.5.1', '0.9.5.2', '0.9.6.0', '0.10.0.0', '0.10.4.0', '1.0.0.0']
    const projected = order.map((v) => installationVersions(v).version.split('.').map(Number))
    for (let i = 1; i < projected.length; i++) {
      const [a = [], b = []] = [projected[i - 1], projected[i]]
      const cmp =
        (a[0] ?? 0) - (b[0] ?? 0) || (a[1] ?? 0) - (b[1] ?? 0) || (a[2] ?? 0) - (b[2] ?? 0)
      expect(cmp, `${order[i - 1]} → ${order[i]}`).toBeLessThanOrEqual(0)
    }
    // The last SemVer server version was 0.2.0; the first projection is above it.
    expect(installationVersions('0.9.5.1').version).toBe('0.9.5')
  })

  it('validates against the current contract', () => {
    expect(InstallationSchema.safeParse(answer('0.10.4.0')).success).toBe(true)
    expect(
      InstallationSchema.safeParse({ ...answer('0.10.4.0'), releaseVersion: '0.10.04.0' }).success,
    ).toBe(false)
  })

  describe('as CLI 0.6.0 reads it (contracts at the tag cli@0.6.0)', () => {
    let dir = ''
    let oldSchema: {
      safeParse: (v: unknown) => { success: boolean; error?: { issues: { code: string }[] } }
    }

    beforeAll(async () => {
      dir = mkdtempSync(join(tmpdir(), 'exdb-cli-0.6.0-'))
      // The commit of the tag cli@0.6.0 (#80), named by hash so a clone without tags works too.
      const archive = execFileSync(
        'git',
        ['archive', '059963077a97c6acc0e95565b30d3e247ca371b6', 'packages/contracts/src'],
        { cwd: ROOT },
      )
      execFileSync('tar', ['-x', '-C', dir], { input: archive })
      // The released contracts resolve their dependencies (zod, @exponetdb/kernel) from this checkout.
      symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'))
      symlinkSync(
        join(ROOT, 'packages/contracts/node_modules'),
        join(dir, 'packages/contracts/node_modules'),
      )
      const old = (await import(join(dir, 'packages/contracts/src/rest/resources.ts'))) as {
        InstallationSchema: typeof oldSchema
      }
      oldSchema = old.InstallationSchema
    })

    afterAll(() => {
      if (dir !== '') rmSync(dir, { recursive: true, force: true })
    })

    // apps/cli/src/cli/remote.ts `matchesContract` of 0.6.0: success, or only unknown keys.
    const accepts = (body: unknown) => {
      const r = oldSchema.safeParse(body)
      return r.success || (r.error?.issues ?? []).every((i) => i.code === 'unrecognized_keys')
    }

    it('accepts the new answer of a four-part server', () => {
      expect(accepts(answer('0.10.4.0'))).toBe(true)
    })

    it('would have refused the four-part value in `version` (why releaseVersion is a new field)', () => {
      expect(accepts({ ...answer('0.10.4.0'), version: '0.10.4.0' })).toBe(false)
    })
  })
})
