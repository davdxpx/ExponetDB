// Derived from supabase/supabase packages/ui/src/components/shadcn/ui/badge.tsx @ 8b9af568. Apache-2.0 (Copyright 2024 Supabase); package declared MIT. Modified for ExponetDB.
import { cva, type VariantProps } from 'class-variance-authority'
import * as React from 'react'

import { cn } from './lib/utils.ts'

// ExponetDB: a quiet label (maturation 2026-12, design-system.md §4 "Badges"): 12 px sentence
// case on a tinted surface, no hairline. The text colors are the ones the contrast sweep checks.
const badgeVariants = cva(
  'inline-flex items-center gap-1 justify-center rounded-full whitespace-nowrap font-medium text-xs leading-4 px-2 py-0.5',
  {
    variants: {
      variant: {
        default: 'bg-surface-200 text-foreground-light',
        warning: 'bg-warning/10 text-warning-600',
        success: 'bg-success/10 text-success-600',
        destructive: 'bg-destructive/10 text-destructive',
        // Secondary is invisible
        secondary:
          'bg-secondary/50 hover:bg-secondary/80 border-transparent text-secondary-foreground',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  },
)

export interface BadgeProps
  extends React.HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof badgeVariants> {}

// Forward refs in order to allow tooltips to be applied to the badge. A span, so a badge
// is valid inside a paragraph, a label or a button.
const Badge = React.forwardRef<HTMLSpanElement, BadgeProps>(
  ({ className, variant = 'default', children, ...props }, ref) => {
    return (
      <span ref={ref} className={cn(badgeVariants({ variant }), className)} {...props}>
        {children}
      </span>
    )
  },
)
Badge.displayName = 'Badge'

export { Badge }
