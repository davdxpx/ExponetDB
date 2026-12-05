import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { LifecycleAction, LifecycleSection } from '../../src/lifecycle-section/index.tsx'
import { axeViolations } from '../support/axe.ts'

afterEach(cleanup)

describe('LifecycleSection', () => {
  it('is a named region with one row per action, each with its consequence and its control', async () => {
    const { container } = render(
      <LifecycleSection title="Lifecycle" description="Changes to the account itself.">
        <LifecycleAction
          title="Disable"
          description="Ends its sessions and keys at once."
          action={<button type="button">Disable account</button>}
        />
        <LifecycleAction
          title="Erase"
          description="Removes its name and credentials; the audit keeps a label."
          action={<button type="button">Erase account</button>}
        />
      </LifecycleSection>,
    )
    const region = screen.getByRole('region', { name: 'Lifecycle' })
    expect(within(region).getByRole('heading', { level: 2, name: 'Lifecycle' })).toBeVisible()
    const rows = within(region).getAllByRole('listitem')
    expect(rows).toHaveLength(2)
    expect(within(rows[0] as HTMLElement).getByRole('heading', { level: 3 })).toHaveTextContent(
      'Disable',
    )
    expect(within(rows[1] as HTMLElement).getByRole('button')).toHaveTextContent('Erase account')
    // Quiet: no frame or colored surface around the block.
    expect(region.className).not.toMatch(/border|bg-/)
    expect(await axeViolations(container)).toEqual([])
  })

  it('says what applies when no action does, instead of an empty block', () => {
    render(
      <LifecycleSection title="Lifecycle" empty="An erased account has no lifecycle actions." />,
    )
    const region = screen.getByRole('region', { name: 'Lifecycle' })
    expect(within(region).queryByRole('list')).toBeNull()
    expect(region).toHaveTextContent('An erased account has no lifecycle actions.')
  })

  it('leaves out rows the caller did not render', () => {
    render(
      <LifecycleSection title="Lifecycle" headingLevel={3}>
        {false}
        <LifecycleAction headingLevel={4} title="Enable" description="Plans it." action={null} />
      </LifecycleSection>,
    )
    expect(screen.getByRole('heading', { level: 3, name: 'Lifecycle' })).toBeVisible()
    expect(screen.getAllByRole('listitem')).toHaveLength(1)
    expect(screen.getByRole('heading', { level: 4, name: 'Enable' })).toBeVisible()
  })
})
