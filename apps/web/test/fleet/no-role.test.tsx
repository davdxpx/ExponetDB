import '@testing-library/jest-dom/vitest'
import { cleanup, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import { mountApp, World } from './support.tsx'

afterEach(cleanup)

describe('the start page of somebody without a role', () => {
  it('says so in one place, whom to ask, and reads nothing else', async () => {
    const world = new World()
    world.permissions = []
    mountApp('/', world)
    expect(await screen.findByRole('heading', { name: 'You have no role' })).toBeVisible()
    expect(screen.getByText(/Ask an owner or administrator/)).toBeVisible()
    expect(screen.getByRole('link', { name: 'Your account' })).toHaveAttribute('href', '/account')
    for (const path of ['/api/v1/fleet', '/api/v1/findings', '/api/v1/backups/overview']) {
      expect(world.gets(path)).toHaveLength(0)
    }
    expect(screen.queryByText(/You do not have access/)).toBeNull()
    expect(await axeViolations(document.body)).toEqual([])
  })

  it('shows the overview once a role is there', async () => {
    const world = new World()
    world.permissions = []
    mountApp('/', world)
    const check = await screen.findByRole('button', { name: 'Check again' })
    world.permissions = ['targets.read']
    await userEvent.setup().click(check)
    expect(await screen.findByRole('list', { name: 'What was checked' })).toBeVisible()
    expect(screen.queryByText('You have no role')).toBeNull()
  })
})
