import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { GitHub, type Release, type ReleaseAsset } from '../release/github.ts'
import { attachSbom, releaseWithoutSbom, sbomName, serverVersion } from '../release/server-sbom.ts'

/** The bill of materials on a release of the Control Plane (versioning.md §8). */

describe('the bill of materials of a release', () => {
  const TAG = 'exponetdb@1.2.3.4'
  const NAME = sbomName('1.2.3.4')
  const content = new TextEncoder().encode(
    '{"metadata":{"component":{"name":"exponetdb","version":"1.2.3.4"}}}',
  )
  const digest = `sha256:${createHash('sha256').update(content).digest('hex')}`
  const asset = (over: Partial<ReleaseAsset> = {}): ReleaseAsset => ({
    id: 1,
    name: NAME,
    state: 'uploaded',
    size: content.length,
    digest,
    ...over,
  })
  const release = (tag_name: string, over: Partial<Release> = {}): Release => ({
    id: 5,
    tag_name,
    name: null,
    body: null,
    draft: false,
    prerelease: false,
    html_url: 'x',
    assets: [],
    ...over,
  })

  function github(releases: Release[], stored: Partial<ReleaseAsset> = {}) {
    const writes: string[] = []
    const fetch = async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input))
      const method = init?.method ?? 'GET'
      if (method === 'GET') return new Response(JSON.stringify(releases))
      writes.push(`${method} ${url.searchParams.get('name') ?? url.pathname.split('/').at(-1)}`)
      if (method === 'DELETE') return new Response(null, { status: 204 })
      return new Response(JSON.stringify(asset(stored)), { status: 201 })
    }
    return { gh: new GitHub({ token: 't', repository: 'o/r', fetch }), writes }
  }

  it('is due for the newest published release only', () => {
    expect(serverVersion('exponetdb@0.2.0')).toBeUndefined()
    expect(serverVersion('node-agent@1.2.3.4')).toBeUndefined()
    const old = release('exponetdb@1.2.3.3')
    const other = release('node-agent@9.0.0')
    const draft = release('exponetdb@1.2.4.0', { draft: true })
    expect(releaseWithoutSbom([old, release(TAG), other, draft])).toBe(TAG)
    // By number, not by text or by order in the list.
    expect(releaseWithoutSbom([release('exponetdb@1.2.10.0'), release(TAG)])).toBe(
      'exponetdb@1.2.10.0',
    )
    expect(releaseWithoutSbom([old, release(TAG, { assets: [asset()] })])).toBeUndefined()
    expect(releaseWithoutSbom([release(TAG, { assets: [asset({ state: 'starter' })] })])).toBe(TAG)
    expect(releaseWithoutSbom([other, draft])).toBeUndefined()
  })

  it('is attached once, and never over other content', async () => {
    const fresh = github([release(TAG)])
    expect(await attachSbom(fresh.gh, TAG, content)).toContain('attached (sha256:')
    expect(fresh.writes).toEqual([`POST ${NAME}`])

    const same = github([release(TAG, { assets: [asset()] })])
    expect(await attachSbom(same.gh, TAG, content)).toContain('already attached')
    const changed = github([release(TAG, { assets: [asset({ digest: 'sha256:0' })] })])
    await expect(attachSbom(changed.gh, TAG, content)).rejects.toThrow('never replaced')
    expect([...same.writes, ...changed.writes]).toEqual([])

    const half = github([release(TAG, { assets: [asset({ id: 7, state: 'starter' })] })])
    await attachSbom(half.gh, TAG, content)
    expect(half.writes).toEqual(['DELETE 7', `POST ${NAME}`])
  })

  it('is refused for a draft, for another version and after a short upload', async () => {
    const draft = github([release(TAG, { draft: true })])
    await expect(attachSbom(draft.gh, TAG, content)).rejects.toThrow('not a published release')
    const { gh, writes } = github([release('exponetdb@1.2.3.5')])
    await expect(attachSbom(gh, 'exponetdb@1.2.3.5', content)).rejects.toThrow(
      'describes exponetdb',
    )
    expect([...draft.writes, ...writes]).toEqual([])
    const short = github([release(TAG)], { size: 1 })
    await expect(attachSbom(short.gh, TAG, content)).rejects.toThrow('stored 1 of')
  })
})
