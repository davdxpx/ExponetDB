import { describe, expect, it } from 'vitest'
import type { Me } from '../../src/lib/session/guard.tsx'
import { holdsAt } from '../../src/lib/session/holds-at.ts'

const me = (scopes: unknown[]): Me =>
  ({ effectivePermissions: [{ permission: 'registry.manage', scopes }] }) as unknown as Me

const subject = {
  productId: 'prd_1',
  projectId: 'prj_1',
  environmentId: 'env_1',
  targetId: 'tgt_1',
}

describe('holdsAt: a permission at a scope that covers the subject (REV-WEB1 P2-3)', () => {
  it('lets a global binding cover everything, an installation-wide subject included', () => {
    expect(holdsAt(me([{ kind: 'global' }]), 'registry.manage', {})).toBe(true)
    expect(holdsAt(me([{ kind: 'global' }]), 'registry.manage', subject)).toBe(true)
  })

  it('lets a narrower binding cover only a subject that names it', () => {
    expect(holdsAt(me([{ kind: 'project', projectId: 'prj_1' }]), 'registry.manage', subject)).toBe(
      true,
    )
    expect(holdsAt(me([{ kind: 'project', projectId: 'prj_2' }]), 'registry.manage', subject)).toBe(
      false,
    )
    expect(
      holdsAt(me([{ kind: 'environment', environmentId: 'env_1' }]), 'registry.manage', subject),
    ).toBe(true)
    expect(
      holdsAt(me([{ kind: 'environment', environmentId: 'env_1' }]), 'registry.manage', {
        productId: 'prd_1',
        projectId: 'prj_1',
      }),
    ).toBe(false)
    // Production authority over the registry (an empty subject) needs a global binding.
    expect(holdsAt(me([{ kind: 'product', productId: 'prd_1' }]), 'registry.manage', {})).toBe(
      false,
    )
  })

  it('is false for another permission and for an unknown scope kind', () => {
    expect(holdsAt(me([{ kind: 'global' }]), 'migrations.read', {})).toBe(false)
    expect(holdsAt(me([{ kind: 'galaxy' }]), 'registry.manage', subject)).toBe(false)
  })
})
