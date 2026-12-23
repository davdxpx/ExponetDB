import '@testing-library/jest-dom/vitest'
import { render, screen } from '@testing-library/react'
import { expect, it } from 'vitest'
import { NativeSelect } from '../../src/features/access/fields.tsx'

it('keeps no padding above and below the text of a select, which would cut it', () => {
  render(<NativeSelect aria-label="Outcome" options={[{ value: 'any', label: 'Any outcome' }]} />)
  const select = screen.getByRole('combobox', { name: 'Outcome' })
  expect(select).toHaveClass('py-0')
  expect(select).not.toHaveClass('py-2')
})
