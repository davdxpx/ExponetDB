import '@testing-library/jest-dom/vitest'
import { cleanup, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { PlanChangeSummary } from '../../src/plan/plan-change-summary.tsx'
import { axeViolations } from '../support/axe.ts'
import { renderPlan, ZWSP } from './support.tsx'

afterEach(cleanup)

const PEM = '-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIU\nQ2VydGlmaWNhdGU=\n'

function show(value: string, name = 'caBundle', label = 'Ca bundle') {
  return renderPlan(
    <PlanChangeSummary
      sentence="Register an external cluster"
      facts={[{ name, label, value, untrusted: true }]}
    />,
  )
}

/** The code points the list marks as hidden, in order. */
function marked(): (string | null)[] {
  return [...document.querySelectorAll('dd [data-segment="hidden"]')].map((e) =>
    e.getAttribute('data-code-point'),
  )
}

describe('PlanChangeSummary', () => {
  it('shows a certificate in lines and marks no ordinary line end', async () => {
    const { container } = show(PEM)
    expect(marked()).toEqual([])
    expect(screen.queryByText(/hidden character/)).toBeNull()
    expect(container.querySelector('dd [dir="ltr"]')?.textContent).toBe(PEM)
    expect(await axeViolations(container)).toEqual([])
  })

  it('marks no line end of a certificate with CRLF', () => {
    show(PEM.replaceAll('\n', '\r\n'))
    expect(marked()).toEqual([])
  })

  it('still marks what hides something in a certificate, a lone carriage return too', () => {
    show(`-----BEGIN CERTIFICATE-----\nMIIB\rszCC\nAV${ZWSP}mg\u2028A\r\r\nBC`)
    expect(marked()).toEqual(['U+000D', 'U+200B', 'U+2028', 'U+000D'])
  })

  it('says that the server shortened a certificate, and marks nothing for it', () => {
    show(`${PEM.repeat(4).slice(0, 199)}…`)
    expect(marked()).toEqual([])
    expect(screen.getByRole('region', { name: 'Ca bundle' })).toHaveTextContent(
      'Only the beginning is shown.',
    )
    expect(screen.queryByText(/non-ASCII/)).toBeNull()
  })

  it('folds no line of a certificate away', () => {
    show(`-----BEGIN CERTIFICATE-----\n${'\n'.repeat(12)}LAST`)
    expect(screen.getByRole('region', { name: 'Ca bundle' })).toHaveTextContent('LAST')
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('marks every line break of free text that only begins like a certificate', () => {
    show(`-----BEGIN NOTE-----\nroutine${'\n'.repeat(9)}REAL`, 'reason', 'Reason')
    expect(marked()).toEqual(Array(10).fill('U+000A'))
    expect(document.querySelector('dd')).toHaveTextContent('REAL')
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('marks a line break in every other value, so a name never fakes a second fact', () => {
    show('app-01\nTier: nonprod', 'displayName', 'Display name')
    expect(marked()).toEqual(['U+000A'])
  })

  it('marks a line break of a certificate inside the sentence, which is one line', () => {
    renderPlan(
      <PlanChangeSummary
        sentence="Trust {caBundle}"
        facts={[{ name: 'caBundle', label: 'Ca bundle', value: PEM, untrusted: true }]}
      />,
    )
    expect(document.querySelectorAll('p [data-code-point="U+000A"]')).toHaveLength(3)
    expect(marked()).toEqual([])
  })
})
