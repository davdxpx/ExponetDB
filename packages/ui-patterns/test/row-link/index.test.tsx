import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { ROW_LINK_ABOVE, ROW_LINK_ROW, RowLink } from '../../src/row-link/index.tsx'
import { type LinkComponentProps, LinkProvider } from '../../src/seams/index.ts'
import { axeViolations } from '../support/axe.ts'

afterEach(cleanup)

function Table() {
  return (
    <table>
      <caption>Servers</caption>
      <thead>
        <tr>
          <th scope="col">Name</th>
          <th scope="col">Provider</th>
        </tr>
      </thead>
      <tbody>
        {['tour host', 'db host'].map((name, index) => (
          <tr key={name} className={ROW_LINK_ROW} data-row={index}>
            <td>
              <RowLink href={`/infrastructure/servers/srv_${index}`}>{name}</RowLink>
            </td>
            <td>
              <a className={ROW_LINK_ABOVE} href="/docs">
                Provider docs
              </a>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

describe('RowLink', () => {
  it('is one named link per row whose hit area stretches over the positioned row', async () => {
    const { container } = render(<Table />)
    const rows = container.querySelectorAll('tbody tr')
    expect(rows).toHaveLength(2)
    for (const row of rows) {
      expect(row).toHaveClass('relative')
      const link = within(row as HTMLElement).getAllByRole('link')[0]
      expect(link).toHaveAttribute('data-slot', 'row-link')
      expect(link?.className).toContain('after:absolute')
      expect(link?.className).toContain('after:inset-0')
    }
    expect(screen.getByRole('link', { name: 'tour host' })).toHaveAttribute(
      'href',
      '/infrastructure/servers/srv_0',
    )
    // Another control of the row stays above the stretched area.
    expect(screen.getAllByRole('link', { name: 'Provider docs' })[0]).toHaveClass(
      'relative',
      'z-10',
    )
    expect(await axeViolations(container)).toEqual([])
  })

  it('renders through the link seam, so the router handles the click', () => {
    function RouterLink({ href, children, ...rest }: LinkComponentProps) {
      return (
        <a href={href} data-router="yes" {...rest}>
          {children}
        </a>
      )
    }
    render(
      <LinkProvider component={RouterLink}>
        <RowLink href="/access/people/idn_1">Ada</RowLink>
      </LinkProvider>,
    )
    expect(screen.getByRole('link', { name: 'Ada' })).toHaveAttribute('data-router', 'yes')
  })
})
