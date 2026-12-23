import { CircleHelp, Clock } from '@exponetdb/icons'
import { cn, Skeleton, StatusIcon, Tooltip, TooltipContent, TooltipTrigger } from '@exponetdb/ui'
import {
  describeRead,
  type Readable,
  type ReadSource,
  readableValue,
  useResolvedNow,
} from '@exponetdb/ui-patterns'
import { type QueryKey, useQuery, useQueryClient } from '@tanstack/react-query'
import { type ReactNode, useSyncExternalStore } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { type MessageKey, t } from '../../lib/i18n/i18n.ts'
import { toReadable } from '../../lib/query/readable.ts'
import { useSettled } from '../fleet/settled.ts'
import { targetHealthQuery } from './keys.ts'
import type { Target, TargetHealth } from './queries.ts'

/**
 * The health of the target the person is on, as a chip in the context bar.
 * It shows the health the page on the screen reads, or what the layout already reads (the target,
 * polled every 30 seconds), and claims only what that read proves (C-28):
 *
 * - a read that failed is "Health not read", neutral, never green: the target
 *   may be fine or not, the bar cannot tell;
 * - a read that failed after an earlier success is "Health out of date": the
 *   earlier state is named in the tooltip with its age, never shown as
 *   current; so is a sample older than the page counts as current, and the
 *   tooltip says that the sample is old, not that a read failed;
 * - a target without a sample yet is "No health sample", neutral;
 * - a sample is its state word with a glyph of its own shape; hovering or
 *   focusing the chip says where the sample came from and how old it is.
 *
 * Below `lg` the word leaves the screen (the glyph and the tooltip stay, the
 * word stays for assistive technology) and below `md` the chip leaves the
 * header, which has no room for it on a phone.
 */
type SampleState = NonNullable<Target['health']>['state']

type ChipState = SampleState | 'none' | 'notRead' | 'outdated'

const COLORS: Readonly<Record<ChipState, string>> = {
  healthy: 'border-transparent bg-success/10 text-success-600',
  degraded: 'border-transparent bg-warning/10 text-warning-600',
  unhealthy: 'border-state-unhealthy bg-state-unhealthy text-state-unhealthy-foreground',
  unreachable: 'border-state-unhealthy bg-state-unhealthy text-state-unhealthy-foreground',
  unknown: 'border-state-unknown bg-state-unknown text-state-unknown-foreground',
  suspended: 'border-state-stale bg-state-stale text-state-stale-foreground',
  none: 'border-state-unknown bg-state-unknown text-state-unknown-foreground',
  notRead: 'border-state-unknown bg-state-unknown text-state-unknown-foreground',
  outdated: 'border-state-stale bg-state-stale text-state-stale-foreground',
}

const LABELS: Readonly<Record<ChipState, MessageKey>> = {
  healthy: 'health.healthy',
  degraded: 'health.degraded',
  unhealthy: 'health.unhealthy',
  unreachable: 'health.unreachable',
  unknown: 'health.unknown',
  suspended: 'health.suspended',
  none: 'target.health.noSample',
  notRead: 'target.health.notRead',
  outdated: 'target.health.stale',
}

function Glyph({ state }: { readonly state: ChipState }): ReactNode {
  switch (state) {
    case 'healthy':
      return <StatusIcon variant="success" hideBackground decorative className="text-current" />
    case 'degraded':
      return <StatusIcon variant="warning" hideBackground decorative className="text-current" />
    case 'unhealthy':
    case 'unreachable':
      return <StatusIcon variant="destructive" hideBackground decorative className="text-current" />
    case 'suspended':
    case 'outdated':
      return <Clock aria-hidden="true" className="size-3" />
    default:
      return <CircleHelp aria-hidden="true" className="size-3" />
  }
}

/** A state the page does not know reads as unknown, in the neutral colors. */
function sampleState(state: string): SampleState {
  switch (state) {
    case 'healthy':
    case 'degraded':
    case 'unhealthy':
    case 'unreachable':
    case 'suspended':
      return state
    default:
      return 'unknown'
  }
}

/** What the chip shows for a read of the target, and the sentence that explains it. */
export type HealthView =
  | { readonly kind: 'loading' }
  | { readonly kind: 'chip'; readonly state: ChipState; readonly explanation: Explanation }

type Explanation =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'sample'; readonly source: string; readonly observedAt: string }
  | {
      readonly kind: 'earlier'
      /** Whether the last read failed; else the sample itself is old. */
      readonly failed: boolean
      readonly state: SampleState | undefined
      readonly source: string | undefined
      readonly observedAt: string | undefined
    }

export function healthViewOf(read: Readable<Pick<Target, 'health'>>): HealthView {
  switch (read.state) {
    case 'loading':
      return { kind: 'loading' }
    case 'failed':
      return {
        kind: 'chip',
        state: 'notRead',
        explanation: { kind: 'text', text: t('target.health.notReadWhy') },
      }
    case 'stale': {
      const earlier = read.value.health
      return {
        kind: 'chip',
        state: 'outdated',
        explanation: {
          kind: 'earlier',
          failed: read.error !== undefined,
          state: earlier === null ? undefined : sampleState(earlier.state),
          source: earlier?.source,
          observedAt: earlier?.observedAt,
        },
      }
    }
    case 'partial':
    case 'ready': {
      const health = readableValue(read)?.health
      if (health === null || health === undefined) {
        return {
          kind: 'chip',
          state: 'none',
          explanation: { kind: 'text', text: t('target.health.noSampleWhy') },
        }
      }
      return {
        kind: 'chip',
        state: sampleState(health.state),
        explanation: { kind: 'sample', source: health.source, observedAt: health.observedAt },
      }
    }
  }
}

const SOURCES: readonly ReadSource[] = ['live', 'sampled', 'cached', 'agent_reported', 'inferred']

function readSource(value: string | undefined): ReadSource | undefined {
  return SOURCES.find((source) => source === value)
}

function ExplanationText({ explanation }: { readonly explanation: Explanation }): ReactNode {
  const now = useResolvedNow()
  switch (explanation.kind) {
    case 'text':
      return explanation.text
    case 'sample':
      return (
        describeRead(readSource(explanation.source), explanation.observedAt, now) ??
        t('target.health.noSampleWhy')
      )
    case 'earlier': {
      if (explanation.state === undefined || explanation.observedAt === undefined) {
        return t(explanation.failed ? 'target.health.notReadWhy' : 'target.health.noSampleWhy')
      }
      const source =
        describeRead(readSource(explanation.source), explanation.observedAt, now) ?? 'time unknown'
      // The server calls a sample unknown once it is too old, whatever the sample said.
      if (!explanation.failed && explanation.state === 'unknown') {
        return t('target.health.oldUnknownWhy', { source })
      }
      return t(explanation.failed ? 'target.health.staleWhy' : 'target.health.oldWhy', {
        state: t(LABELS[explanation.state]).toLowerCase(),
        source,
      })
    }
  }
}

type HealthRead = Readable<Pick<Target, 'health'>>

/** A sample older than this is out of date, as on the pages that read the health. */
const CURRENT_MS = 60_000

/** The time of the sample a read holds, or `undefined`, also when the last read failed. */
function sampledAt(read: HealthRead): number | undefined {
  if (read.state === 'loading' || read.state === 'failed') return undefined
  if (read.state === 'stale' && read.error !== undefined) return undefined
  const at = Date.parse(read.value.health?.observedAt ?? '')
  return Number.isFinite(at) ? at : undefined
}

/** The target's own health: a fresh read can hold an old sample, and that is not current. */
function ownHealth(read: Readable<Target>): HealthRead {
  const health = read.state === 'ready' || read.state === 'partial' ? read.value.health : null
  // The exact time, as `toReadable` takes it; a time that cannot be read counts as old.
  if (health === null || Date.now() - Date.parse(health.observedAt) <= CURRENT_MS) return read
  return {
    state: 'stale',
    value: { health },
    source: readSource(health.source) ?? 'cached',
    observedAt: health.observedAt,
  }
}

/** Whether a page on the screen reads this query itself (an observer that only listens is none). */
function usePageReads(queryKey: QueryKey): boolean {
  const cache = useQueryClient().getQueryCache()
  return useSyncExternalStore(
    (changed) => cache.subscribe(changed),
    () => cache.find({ queryKey })?.isActive() ?? false,
  )
}

/**
 * The health to show. While the page on the screen reads the health itself, exactly that read, so
 * the bar and the page never give two answers to one question. Else the target's own, or the
 * answer a page got before when its sample is newer. The bar asks for nothing here, it listens.
 */
function useShownHealth(read: Readable<Target>, path: string): HealthRead {
  const { client } = useApi()
  // Whether a sample is current is decided when this renders, so it renders with the clock.
  useResolvedNow()
  const own = ownHealth(read)
  const options = targetHealthQuery(client, path, false)
  const pageReads = usePageReads(options.queryKey)
  const page = pageHealth(toReadable(useSettled(useQuery(options))))
  if (pageReads) return page.state === 'loading' ? own : page
  const ownAt = sampledAt(own)
  const pageAt = sampledAt(page)
  return ownAt !== undefined && pageAt !== undefined && pageAt > ownAt ? page : own
}

function pageHealth(health: Readable<TargetHealth>): HealthRead {
  if (health.state === 'loading' || health.state === 'failed') return health
  const { state, source, observedAt, unknownBecause } = health.value
  // The server answers "never sampled" with the time of asking: there is no sample to show.
  const sample = unknownBecause === 'never_sampled' ? null : { state, source, observedAt }
  return { ...health, value: { health: sample } }
}

export function TargetHealthChip(props: {
  readonly read: Readable<Target>
  readonly path: string
}): ReactNode {
  const view = healthViewOf(useShownHealth(props.read, props.path))
  if (view.kind === 'loading') {
    return <Skeleton className="h-5 w-8 max-md:hidden lg:w-20" />
  }
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          // biome-ignore lint/a11y/noNoninteractiveTabindex: the chip explains itself on keyboard focus
          tabIndex={0}
          data-slot="target-health"
          data-health={view.state}
          className="inline-flex shrink-0 rounded-md focus-ring max-md:hidden"
        >
          <span
            className={cn(
              'inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-xs leading-4 font-medium whitespace-nowrap lg:px-2',
              COLORS[view.state],
            )}
          >
            <Glyph state={view.state} />
            <span className="max-lg:sr-only">
              <span className="sr-only">{t('target.health.label')}: </span>
              {t(LABELS[view.state])}
            </span>
          </span>
        </span>
      </TooltipTrigger>
      <TooltipContent className="max-w-80">
        <ExplanationText explanation={view.explanation} />
      </TooltipContent>
    </Tooltip>
  )
}
