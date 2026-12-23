import type { MessageKey } from '../../lib/i18n/i18n.ts'
import type { Sampling } from './model.ts'

/**
 * The words of the Performance pages for the states of the statement sampler. They are not in
 * `model.ts`, which pages without the `performance` chunk of the catalog use too.
 */
export const SAMPLING_KEYS: Readonly<
  Record<
    Exclude<Sampling['state'], 'active'>,
    { readonly title: MessageKey; readonly body: MessageKey }
  >
> = {
  extension_missing: {
    title: 'wave9.statements.sampling.missing.title',
    body: 'wave9.statements.sampling.missing.body',
  },
  not_permitted: {
    title: 'wave9.statements.sampling.notPermitted.title',
    body: 'wave9.statements.sampling.notPermitted.body',
  },
  failing: {
    title: 'wave9.statements.sampling.failing.title',
    body: 'wave9.statements.sampling.failing.body',
  },
  not_sampled_yet: {
    title: 'wave9.statements.sampling.notYet.title',
    body: 'wave9.statements.sampling.notYet.body',
  },
}

export const RESET_KEYS: Readonly<Record<Sampling['resets'][number]['kind'], MessageKey>> = {
  stats_reset: 'wave9.statements.reset.stats',
  server_restart: 'wave9.statements.reset.restart',
  entries_deallocated: 'wave9.statements.reset.deallocated',
}
