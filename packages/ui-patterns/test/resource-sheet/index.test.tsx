import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { type ReactNode, useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ResourceSheet, ResourceSheetAlert } from '../../src/resource-sheet/index.tsx'
import { axeViolations } from '../support/axe.ts'

afterEach(cleanup)

/** A page with a primary "New product" button that mounts the sheet while it is open. */
function Page({
  onSubmit,
  pending = false,
  initialName = '',
}: {
  onSubmit: (name: string) => void | Promise<void>
  pending?: boolean
  initialName?: string
}): ReactNode {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        New product
      </button>
      {open ? (
        <ProductSheet
          onOpenChange={setOpen}
          onSubmit={onSubmit}
          pending={pending}
          initialName={initialName}
        />
      ) : null}
    </>
  )
}

function ProductSheet({
  onOpenChange,
  onSubmit,
  pending,
  initialName,
}: {
  onOpenChange: (open: boolean) => void
  onSubmit: (name: string) => void | Promise<void>
  pending: boolean
  initialName: string
}): ReactNode {
  const [name, setName] = useState(initialName)
  const [problem, setProblem] = useState('')
  return (
    <ResourceSheet
      open
      onOpenChange={onOpenChange}
      title="New product"
      description="A product is the first segment of every target path."
      submitLabel="Create plan to add product"
      formId="product-create"
      pending={pending}
      dirty={name !== initialName}
      onSubmit={async () => {
        if (name.trim() === '') {
          setProblem('Enter a name.')
          return
        }
        setProblem('')
        await onSubmit(name)
      }}
    >
      <label htmlFor="name">Display name</label>
      <input
        id="name"
        value={name}
        aria-invalid={problem === '' ? undefined : true}
        onChange={(event) => setName(event.target.value)}
      />
      <ResourceSheetAlert>{problem}</ResourceSheetAlert>
    </ResourceSheet>
  )
}

describe('ResourceSheet', () => {
  it('opens from the page action as a named dialog with its form, and returns focus when closed', async () => {
    const user = userEvent.setup()
    render(<Page onSubmit={vi.fn()} />)
    const opener = screen.getByRole('button', { name: 'New product' })
    await user.click(opener)

    const sheet = await screen.findByRole('dialog', { name: 'New product' })
    expect(sheet).toHaveAccessibleDescription(
      'A product is the first segment of every target path.',
    )
    expect(sheet).toHaveAttribute('data-slot', 'resource-sheet')
    const form = within(sheet).getByRole('form', { name: 'New product' })
    expect(form).toHaveAttribute('id', 'product-create')
    expect(form).toHaveAttribute('novalidate')
    expect(
      within(form).getByRole('button', { name: 'Create plan to add product' }),
    ).toHaveAttribute('type', 'submit')
    expect(await axeViolations(document.body)).toEqual([])

    await user.click(within(form).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await waitFor(() => expect(opener).toHaveFocus())
  })

  it('submits through the caller, who validates and shows the problem in the sheet', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn()
    render(<Page onSubmit={onSubmit} />)
    await user.click(screen.getByRole('button', { name: 'New product' }))
    const sheet = await screen.findByRole('dialog', { name: 'New product' })

    await user.click(within(sheet).getByRole('button', { name: 'Create plan to add product' }))
    expect(await within(sheet).findByRole('alert')).toHaveTextContent('Enter a name.')
    expect(onSubmit).not.toHaveBeenCalled()

    await user.type(within(sheet).getByLabelText('Display name'), 'Acme')
    await user.keyboard('{Enter}')
    expect(onSubmit).toHaveBeenCalledWith('Acme')
  })

  it('closes at once while clean, and asks before discarding typed changes', async () => {
    const user = userEvent.setup()
    const confirm = vi.spyOn(window, 'confirm')
    render(<Page onSubmit={vi.fn()} />)
    await user.click(screen.getByRole('button', { name: 'New product' }))
    let sheet = await screen.findByRole('dialog', { name: 'New product' })
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

    await user.click(screen.getByRole('button', { name: 'New product' }))
    sheet = await screen.findByRole('dialog', { name: 'New product' })
    await user.type(within(sheet).getByLabelText('Display name'), 'Acme')
    await user.keyboard('{Escape}')
    const ask = await screen.findByRole('alertdialog', { name: 'Discard changes?' })
    await user.click(within(ask).getByRole('button', { name: 'Keep editing' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(within(sheet).getByLabelText('Display name')).toHaveValue('Acme')

    await user.click(within(sheet).getByRole('button', { name: 'Cancel' }))
    const again = await screen.findByRole('alertdialog', { name: 'Discard changes?' })
    await user.click(within(again).getByRole('button', { name: 'Discard changes' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(confirm).not.toHaveBeenCalled()
    confirm.mockRestore()
  })

  it('cannot be closed or submitted again while its request is in flight', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn()
    render(<Page onSubmit={onSubmit} pending initialName="Acme" />)
    await user.click(screen.getByRole('button', { name: 'New product' }))
    const sheet = await screen.findByRole('dialog', { name: 'New product' })
    expect(sheet).toHaveAttribute('aria-busy', 'true')
    expect(within(sheet).getByRole('button', { name: 'Cancel' })).toBeDisabled()

    await user.keyboard('{Escape}')
    expect(screen.getByRole('dialog', { name: 'New product' })).toBeInTheDocument()
    await user.click(within(sheet).getByRole('button', { name: /Close/ }))
    expect(screen.getByRole('dialog', { name: 'New product' })).toBeInTheDocument()
    within(sheet)
      .getByRole('form')
      .dispatchEvent(new Event('submit', { bubbles: true }))
    expect(onSubmit).not.toHaveBeenCalled()
  })
})

describe('ResourceSheetAlert', () => {
  it('renders nothing without a message and an alert with one', () => {
    const { container, rerender } = render(<ResourceSheetAlert>{''}</ResourceSheetAlert>)
    expect(container).toBeEmptyDOMElement()
    rerender(<ResourceSheetAlert>The server refused it. (CONFLICT)</ResourceSheetAlert>)
    expect(screen.getByRole('alert')).toHaveTextContent('The server refused it. (CONFLICT)')
  })

  it('moves focus to the first invalid field after a refused submit', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn()
    render(<Page onSubmit={onSubmit} />)
    await user.click(screen.getByRole('button', { name: 'New product' }))
    const sheet = await screen.findByRole('dialog', { name: 'New product' })
    await user.click(within(sheet).getByRole('button', { name: 'Create plan to add product' }))
    await waitFor(() => expect(within(sheet).getByLabelText('Display name')).toHaveFocus())
    expect(onSubmit).not.toHaveBeenCalled()
  })
})
