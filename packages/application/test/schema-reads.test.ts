import { AuthError } from '@exponetdb/auth'
import { currentSchema, schemaObject } from '@exponetdb/diagnostics'
import { describe, expect, it, vi } from 'vitest'
import { type RegistryHost, RegistryUseCases } from '../src/registry.ts'

vi.mock('@exponetdb/diagnostics', async (original) => ({
  ...(await original<object>()),
  currentSchema: vi.fn(),
  schemaObject: vi.fn(),
}))
vi.mock('@exponetdb/registry', async (original) => ({
  ...(await original<object>()),
  findTarget: vi.fn(async () => ({ targetId: 'tgt_1', generation: 1 })),
}))

/**
 * Views of a schema share one live read (`currentSchema`). Whoever may not read the target never gets
 * that far: the right is checked for every caller on its own, whatever read is under way.
 */
describe('schema reads of a caller without the right', () => {
  const caller = { kind: 'session' } as const
  const page = { limit: 10 } as never
  it.each<[string, (r: RegistryUseCases) => Promise<unknown>]>([
    ['overview', (r) => r.schemaOverview(caller, 'a/b/c')],
    ['fingerprint', (r) => r.schemaFingerprint(caller, 'a/b/c')],
    ['search', (r) => r.searchSchema(caller, 'a/b/c', { q: 'x' }, page)],
    ['list', (r) => r.listSchemaObjects(caller, 'a/b/c', {} as never, page)],
    ['object', (r) => r.schemaObject(caller, 'a/b/c', 'table', 'public.a')],
    [
      'diff',
      (r) => r.schemaDiff(caller, { left: { target: 'a/b/c' }, right: { target: 'a/b/d' } }),
    ],
  ])('refuses before any read is asked for or joined: %s', async (_, ask) => {
    const authorize = vi.fn(async () => {
      throw new AuthError('PERMISSION_DENIED')
    })
    const cases = new RegistryUseCases({
      store: {},
      services: { observation: {} },
      admit: async () => ({ grants: [] }),
      authorize,
    } as unknown as RegistryHost)
    await expect(ask(cases)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    expect(authorize).toHaveBeenCalled()
    expect(currentSchema).not.toHaveBeenCalled()
    expect(schemaObject).not.toHaveBeenCalled()
  })
})
