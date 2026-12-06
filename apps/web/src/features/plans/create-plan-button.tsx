import { Button, type ButtonProps } from '@exponetdb/ui'
import { type ActionFailure, FailureReport } from '@exponetdb/ui-patterns'
import { type ReactNode, useRef, useState } from 'react'
import { useGuardedPlan } from '../targets/plan-request.ts'
import { failureOf } from './failure.ts'

/**
 * A button that creates a plan at once and opens its review page
 * (approval-ux P5): creating a plan changes nothing (a `record` action), so
 * the review page, with the full facts and the Apply dialog, is the
 * confirmation; a dialog before it only added a click. It runs once while
 * pending; a refusal is shown below the button with its details
 * (`FailureReport`). Not for a request that submits or reveals secret
 * material: that keeps its own dialog.
 */
export function CreatePlanButton({
  label,
  create,
  variant = 'default',
  size = 'tiny',
  disabled = false,
  className,
  ...button
}: {
  readonly label: ReactNode
  readonly create: () => Promise<{ readonly id: string }>
  readonly variant?: ButtonProps['variant']
  readonly size?: ButtonProps['size']
  readonly disabled?: boolean
  readonly className?: string
} & Pick<ButtonProps, 'id' | 'aria-label' | 'aria-describedby' | 'focusableWhenDisabled'> &
  Readonly<Record<`data-${string}`, string>>): ReactNode {
  const createPlan = useGuardedPlan()
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<ActionFailure | undefined>(undefined)
  const inFlight = useRef(false)
  const run = async (): Promise<void> => {
    if (inFlight.current) return
    inFlight.current = true
    setPending(true)
    setFailure(undefined)
    try {
      await createPlan(create)
    } catch (error) {
      setFailure(failureOf(error))
    } finally {
      inFlight.current = false
      setPending(false)
    }
  }
  return (
    <div className={className ?? 'flex min-w-0 flex-col items-start gap-2'}>
      <Button
        type="button"
        variant={variant}
        size={size}
        loading={pending}
        disabled={disabled}
        onClick={() => void run()}
        {...button}
      >
        {label}
      </Button>
      {failure === undefined ? null : <FailureReport failure={failure} />}
    </div>
  )
}
