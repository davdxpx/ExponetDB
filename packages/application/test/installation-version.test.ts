import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { InstallationSchema } from '@exponetdb/contracts'
import { describe, expect, it } from 'vitest'
import { installationVersions } from '../src/index.ts'
import { matchesContract060 } from './fixtures/cli-0.6.0-installation.ts'

/**
 * The four-part product version (versioning.md §3a) must not break a released
 * client. `version` stays SemVer (the projection MAJOR.MAJORFEATURE.FEATURE),
 * the exact value is the new optional `releaseVersion`. The proof runs the
 * response validation of CLI 0.6.0 (a frozen verbatim fixture of its schema
 * and acceptance rule from the commit of `cli@0.6.0`) on the new answer; it
 * runs in every clone, shallow ones included.
 */

const ROOT = fileURLToPath(new URL('../../..', import.meta.url))
/** The commit of the tag cli@0.6.0 (#80). */
const SOURCE = '059963077a97c6acc0e95565b30d3e247ca371b6'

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

  describe('as CLI 0.6.0 reads it (frozen fixture of its schema and acceptance rule)', () => {
    it('accepts the new answer of a four-part server', () => {
      expect(matchesContract060(answer('0.10.4.0'))).toBe(true)
    })

    it('would have refused the four-part value in `version` (why releaseVersion is a new field)', () => {
      expect(matchesContract060({ ...answer('0.10.4.0'), version: '0.10.4.0' })).toBe(false)
    })

    // The fixture is a verbatim copy; where the source commit is in the clone (not in a
    // shallow one), every copied block must equal its original byte for byte.
    const available =
      spawnSync('git', ['cat-file', '-e', `${SOURCE}^{commit}`], { cwd: ROOT }).status === 0
    it.runIf(available)('is a verbatim copy of the files at the tag cli@0.6.0', () => {
      const fixture = readFileSync(
        fileURLToPath(new URL('./fixtures/cli-0.6.0-installation.ts', import.meta.url)),
        'utf8',
      )
      const blocks = [
        ...fixture.matchAll(/\/\/ <verbatim ([^>]+)>\n([\s\S]*?)\n *\/\/ <\/verbatim>/g),
      ]
      expect(blocks.map((b) => b[1])).toEqual([
        'packages/contracts/src/rest/resources.ts',
        'apps/cli/src/cli/remote.ts',
      ])
      for (const [, file = '', text = ''] of blocks) {
        const original = execFileSync('git', ['show', `${SOURCE}:${file}`], {
          cwd: ROOT,
          encoding: 'utf8',
        })
        expect(original, file).toContain(text)
      }
    })
  })
})
