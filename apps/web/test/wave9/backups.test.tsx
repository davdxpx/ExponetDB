import { RECOVERY_NOT_ACTIVATED, RESTORED_COPY_STEPS } from '@exponetdb/contracts'
import '@testing-library/jest-dom/vitest'
import { createHash, webcrypto } from 'node:crypto'
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import { BACKUP_POLL_MS, CHECK_POLL_MS, catalogQuery } from '../../src/features/wave9/keys.ts'
import type { BackupCatalog, BackupCheck, BackupEntry } from '../../src/features/wave9/model.ts'
import { wave9Messages } from '../../src/lib/i18n/messages/wave9.ts'
import {
  ago,
  BACKUP,
  CLUSTER,
  catalog,
  DRILL,
  drill,
  mountWave9,
  NODE,
  OPERATION,
  PLAN,
  placedWorld,
  protection,
  REPO,
  repository,
  restore,
  restorePreview,
  TARGET,
  type Wave9World,
} from './support.tsx'

vi.mock('../../src/shell/app-shell.tsx', async () => ({
  AppShell: (await import('../target/test-shell.tsx')).TestShell,
}))

beforeEach(() => {
  // jsdom has no object URLs; the download goes through one.
  URL.createObjectURL = vi.fn(() => 'blob:test')
  URL.revokeObjectURL = vi.fn()
})
afterEach(cleanup)

const PATH = '/t/shop/platform/staging/backups'
const ALL = [
  'backups.read',
  'backups.run',
  'restore.plan',
  'restore.execute',
  'registry.manage',
] as const

function list(key: string, items: unknown[], nextCursor: string | null = null) {
  return {
    clusterId: CLUSTER,
    [key]: items,
    nextCursor,
    source: 'control_store',
    observedAt: new Date().toISOString(),
  }
}

function world(): Wave9World {
  const w = placedWorld()
  w.permissions = [...ALL]
  w.catalog = catalog()
  w.repositories = {
    clusterId: CLUSTER,
    repositories: [repository()],
    source: 'control_store',
    observedAt: new Date().toISOString(),
  }
  w.policy = {
    clusterId: CLUSTER,
    policy: null,
    source: 'control_store',
    observedAt: new Date().toISOString(),
  }
  w.runs = list('runs', [])
  w.drills = list('drills', [
    drill(),
    drill({
      id: 'drl_01M4S9000000000000000000D2',
      mode: 'offline_runbook',
      outcome: 'attested',
      measuredRtoSeconds: 900,
    }),
  ])
  w.restores = list('restores', [restore()])
  w.clusterFindings = { items: [], nextCursor: null }
  w.nodes = {
    items: [
      {
        id: NODE,
        serverId: 'srv_01M4S9000000000000000000SV',
        state: 'online',
        agentVersion: null,
        capabilities: [],
        clockSkewMs: null,
        lastHeartbeatAt: null,
        protocolMajor: 1,
      },
    ],
    nextCursor: null,
  }
  return w
}

const protectionView = async () =>
  waitFor(() => {
    const found = document.querySelector('[data-protection-view]')
    if (found === null) throw new Error('not yet')
    return found as HTMLElement
  })

function action(name: string): HTMLElement {
  const found = document.querySelector(`[data-action="${name}"]`)
  if (found === null) throw new Error(`no action ${name}`)
  return found as HTMLElement
}

const SERVER = 'srv_01M4S9000000000000000000SV'

function clusterRead(over: Record<string, unknown> = {}) {
  return {
    id: CLUSTER,
    displayName: 'main',
    serverId: SERVER,
    managementMode: 'agent',
    state: 'active',
    confirmedAt: null,
    derivedTier: 'nonprod',
    health: null,
    postgresVersion: '17.2',
    systemIdentifier: null,
    ...over,
  }
}

function servingNode(capabilities: readonly { name: string; major: number }[]) {
  return {
    items: [
      {
        id: NODE,
        serverId: SERVER,
        state: 'active',
        agentVersion: '0.7.1',
        capabilities,
        clockSkewMs: 0,
        lastHeartbeatAt: new Date().toISOString(),
        protocolMajor: 1,
      },
    ],
    nextCursor: null,
  }
}

async function prerequisite(id: string, state: string): Promise<HTMLElement> {
  return await waitFor(() => {
    const found = document.querySelector(`[data-prerequisite="${id}"]`)
    if (!(found instanceof HTMLElement)) throw new Error(`no step ${id}`)
    expect(found).toHaveAttribute('data-state', state)
    return found
  })
}

describe('the prerequisites of backups (UXT-2 F3)', () => {
  it('says what is missing, links the steps that exist and what is not possible yet', async () => {
    const w = world()
    w.cluster = clusterRead()
    w.nodes = { items: [], nextCursor: null }
    w.repositories = {
      clusterId: CLUSTER,
      repositories: [],
      source: 'control_store',
      observedAt: new Date().toISOString(),
    }
    mountWave9(PATH, w)
    const node = await prerequisite('node', 'missing')
    expect(node).toHaveTextContent('No active node agent is enrolled on this server.')
    expect(within(node).getByRole('link', { name: SERVER })).toHaveAttribute(
      'href',
      `/infrastructure/servers/${SERVER}`,
    )
    expect(await prerequisite('capabilities', 'unknown')).toHaveTextContent(
      'Known once a node serves this server.',
    )
    expect(await prerequisite('repository', 'missing')).toHaveTextContent(
      'Adopt one under "Backup repositories" below, then allow runs on it.',
    )
    // A setting the Web App cannot read is never drawn as in place.
    expect(await prerequisite('activation', 'unknown')).toHaveTextContent(
      'EXPONETDB_BACKUP_EXECUTION',
    )
    const notYet = document.querySelector('[data-slot="backup-not-yet"]') as HTMLElement
    expect(notYet).toHaveTextContent('Creating a repository')
    expect(await axeViolations()).toEqual([])
  })

  it('names the capabilities a serving node lacks, and shows each step in place when it is', async () => {
    const w = world()
    w.cluster = clusterRead()
    w.nodes = servingNode([{ name: 'backup.list', major: 1 }])
    mountWave9(PATH, w)
    const node = await prerequisite('node', 'met')
    expect(within(node).getByRole('link', { name: NODE })).toBeInTheDocument()
    expect(await prerequisite('capabilities', 'missing')).toHaveTextContent(
      'does not offer backup.run@1, run.status@1.',
    )
    expect(await prerequisite('repository', 'met')).toHaveTextContent(
      '1 repository allows ExponetDB to start runs.',
    )
    expect(await prerequisite('restore', 'met')).toHaveTextContent('1 repository is observed')
    cleanup()

    const ready = world()
    ready.cluster = clusterRead()
    ready.nodes = servingNode([
      { name: 'backup.run', major: 1 },
      { name: 'run.status', major: 1 },
      { name: 'backup.list', major: 1 },
    ])
    mountWave9(PATH, ready)
    await prerequisite('capabilities', 'met')
  })

  it('uses the same rule as "Plan a backup run": an observed-only repository is not enough (REV-WEB1 R2-2)', async () => {
    const w = world()
    w.cluster = clusterRead()
    w.nodes = servingNode([])
    w.repositories = {
      clusterId: CLUSTER,
      repositories: [repository({ ownership: 'adopted_observed' })],
      source: 'control_store',
      observedAt: new Date().toISOString(),
    }
    w.catalog = catalog({
      repositories: [{ ...catalog().repositories[0], ownership: 'adopted_observed' }],
    } as never)
    mountWave9(PATH, w)
    expect(await prerequisite('repository', 'missing')).toHaveTextContent('Use "Allow runs" on it')
    expect(await prerequisite('restore', 'met')).toBeInTheDocument()
    // The action below says the same.
    await waitFor(() =>
      expect(action('run')).toHaveTextContent('No repository allows ExponetDB to start runs.'),
    )
  })

  it('says "not known", never "missing", when a read failed', async () => {
    const w = world()
    // No cluster read in this world: it answers 404.
    mountWave9(PATH, w)
    expect(await prerequisite('node', 'unknown')).toHaveTextContent('could not be read')
  })
})

describe('backups of a target', () => {
  it('shows the protection with reasons, RPO basis and uncertainty, and RTO only from a passed drill', async () => {
    mountWave9(PATH, world())
    const view = await protectionView()
    const badge = view.querySelector('[data-protection]') as HTMLElement
    expect(badge).toHaveTextContent('Unproven')
    // Unproven is never drawn as good.
    expect(badge).toHaveAttribute('data-tone', 'neutral')
    expect(view).toHaveTextContent('No restore drill has run.')
    // A proof nobody recorded stands apart from what is wrong.
    const unproven = view.querySelector('[data-unproven]') as HTMLElement
    expect(unproven).toHaveTextContent(
      'Not proven yetNobody recorded in the last year that the provider refuses to delete a backup.',
    )
    expect(unproven).not.toHaveTextContent('No restore drill has run.')
    const rpo = view.querySelector('[data-fact="rpo"]') as HTMLElement
    expect(rpo).toHaveTextContent('2 min (± 1 min)')
    expect(rpo).toHaveTextContent('Measured from the latest archived WAL.')
    expect(rpo).toHaveTextContent('Objective 15 min.')
    expect(view.querySelector('[data-fact="rto"]')).toHaveTextContent(
      'Not measured: no counted drill passed',
    )
  })

  it('says what is missing after a passed drill and a passed check that do not count', async () => {
    const w = world()
    w.catalog = catalog({
      protection: protection({
        reasons: ['checked_not_off_host', 'drill_cadence_missing', 'no_verified_backup'],
        lastVerifiedBackupAt: null,
        drill: { state: 'overdue', lastPassedAt: ago(60_000), cadenceDays: null },
      }),
    })
    mountWave9(PATH, w)
    const fact = async (name: string) =>
      await waitFor(() => {
        const found = document.querySelector(`[data-fact="${name}"]`)
        if (found === null) throw new Error('none')
        return found
      })
    expect(await fact('drill')).toHaveTextContent('Passed, no cadence set')
    expect(await fact('drill')).not.toHaveTextContent('Overdue')
    expect(await fact('verified')).toHaveTextContent('None that counts')
    expect(document.querySelector('[data-reason-code="checked_not_off_host"]')).toHaveTextContent(
      'checked and passed. It does not count: its repository is a directory on a server',
    )
    expect(document.querySelector('[data-reason-code="drill_cadence_missing"]')).toHaveTextContent(
      'No backup policy says how often a restore drill is due.',
    )
  })

  it('shows the measured RTO of a passed drill', async () => {
    const w = world()
    w.catalog = catalog({
      protection: protection({
        state: 'protected',
        reasons: [],
        rto: {
          measuredSeconds: 1500,
          drillId: DRILL,
          drillAt: new Date().toISOString(),
          objectiveSeconds: 3600,
        },
      }),
    })
    mountWave9(PATH, w)
    const view = await protectionView()
    expect(view.querySelector('[data-fact="rto"]')).toHaveTextContent('25 min')
    expect(view.querySelector('[data-protection]')).toHaveAttribute('data-tone', 'good')
  })

  it('never shows an unproven lock as protecting; a proven one is', async () => {
    const w = world()
    w.repositories = {
      clusterId: CLUSTER,
      repositories: [
        repository(),
        repository({
          id: 'bkr_01M4S9000000000000000000R2',
          lock: {
            mode: 's3_object_lock',
            capability: 'proven',
            retentionDays: 14,
            provenAt: new Date().toISOString(),
          },
        }),
      ],
      source: 'control_store',
      observedAt: new Date().toISOString(),
    }
    mountWave9(PATH, w)
    await waitFor(() => expect(document.querySelectorAll('[data-lock]')).toHaveLength(2))
    const unproven = document.querySelector('[data-lock="unproven"]') as HTMLElement
    expect(unproven).toHaveTextContent('Lock not proven')
    expect(unproven).toHaveAttribute('data-tone', 'neutral')
    const proven = document.querySelector('[data-lock="proven"]') as HTMLElement
    expect(proven).toHaveTextContent('Lock proven')
    expect(proven).toHaveAttribute('data-tone', 'good')
  })

  it('says why the list of a repository is incomplete or was not read', async () => {
    const w = world()
    const at = new Date().toISOString()
    w.repositories = {
      clusterId: CLUSTER,
      repositories: [
        repository(),
        repository({
          id: 'bkr_01M4S9000000000000000000R2',
          reconciliation: {
            outcome: 'partial',
            at,
            errorCode: null,
            reason: 'wal_gaps_over_limit',
          },
        }),
        repository({
          id: 'bkr_01M4S9000000000000000000R3',
          reconciliation: {
            outcome: 'failed',
            at,
            errorCode: 'NODE_CAPABILITY_FAILED',
            reason: 'journal_corrupt',
          },
        }),
      ],
      source: 'control_store',
      observedAt: at,
    }
    mountWave9(PATH, w)
    await waitFor(() => expect(document.querySelectorAll('[data-reconciliation]')).toHaveLength(3))
    expect([...document.querySelectorAll('[data-read-reason]')].map((e) => e.textContent)).toEqual([
      'The node agent reports at most 64 WAL gaps; update it.',
      'journal_corrupt',
    ])
  })

  it('counts every WAL gap where the server names only the newest', async () => {
    const w = world()
    const [range] = catalog().walCoverage
    if (range === undefined) throw new Error('no coverage')
    const gaps = [{ fromLsn: '0/9B000000', toLsn: '0/9C000000' }]
    w.catalog = catalog({ walCoverage: [{ ...range, gaps, gapCount: 70 }] })
    mountWave9(PATH, w)
    await protectionView()
    expect(document.querySelector('[data-wal-gaps="70"]')).toHaveTextContent(
      '70 gaps, the newest 1: 0/9B000000–0/9C000000. Recovery cannot cross a gap.',
    )
  })

  it('labels an offline drill as an attestation and never counts its time', async () => {
    mountWave9(PATH, world())
    const attested = await waitFor(() => {
      const found = document.querySelector('[data-mode="offline_runbook"]')
      if (found === null) throw new Error('none')
      return found as HTMLElement
    })
    expect(attested).toHaveTextContent(
      'Attestation: recorded by a person, not observed by ExponetDB',
    )
    expect(attested).toHaveTextContent('Attested')
    expect(attested).toHaveTextContent('Not measured (attestation)')
    expect(attested).not.toHaveTextContent('15 min')
    expect(document.querySelector(`[data-drill="${DRILL}"]`)).toHaveTextContent('25 min')
  })

  it('shows each failed read (a route that is not there yet) as a named failure, never an empty list', async () => {
    const w = world()
    w.catalog = undefined
    w.drills = undefined
    mountWave9(PATH, w)
    expect(
      await screen.findByRole('heading', { name: 'Could not read backup catalog' }),
    ).toBeInTheDocument()
    expect(
      await screen.findByRole('heading', { name: 'Could not read drills' }),
    ).toBeInTheDocument()
    expect(screen.queryByText('No drill is recorded for this cluster.')).toBeNull()
    expect(screen.getByText('The other actions need the catalog read above.')).toBeInTheDocument()
  })

  it('shows a cut backup list as partial, and an old catalog as stale', async () => {
    const w = world()
    w.catalog = catalog({ nextCursor: 'more-1' })
    mountWave9(PATH, w)
    expect(await screen.findByText('Showing part of backups')).toBeInTheDocument()
    cleanup()
    const old = world()
    old.catalog = catalog({ observedAt: new Date(Date.now() - 3_600_000).toISOString() })
    mountWave9(PATH, old)
    expect(
      (await screen.findAllByText('Showing an earlier read of backup catalog')).length,
    ).toBeGreaterThan(0)
  })

  it('says an empty list was read and found nothing', async () => {
    const w = world()
    w.drills = list('drills', [])
    mountWave9(PATH, w)
    expect(await screen.findByText('No drill is recorded for this cluster.')).toBeInTheDocument()
  })

  it('names the missing permission on each action it disables', async () => {
    const w = world()
    w.permissions = ['backups.read']
    mountWave9(PATH, w)
    await protectionView()
    const run = action('run')
    expect(within(run).getByRole('button', { name: 'Plan a backup run' })).toBeDisabled()
    expect(run).toHaveTextContent('You do not have the permission for this (backups.run).')
    expect(action('recovery')).toHaveTextContent('(restore.plan)')
    expect(action('offline')).toHaveTextContent('(restore.execute)')
  })

  it('disables an action with the reason after the server says FEATURE_NOT_ACTIVATED', async () => {
    const user = userEvent.setup()
    const w = world()
    w.refusals.set('POST /api/v1/clusters/', {
      status: 409,
      code: 'FEATURE_NOT_ACTIVATED',
      message: 'This installation has not activated the action for this tier.',
    })
    mountWave9(PATH, w)
    await protectionView()
    await user.click(within(action('run')).getByRole('button', { name: 'Plan a backup run' }))
    const dialog = await screen.findByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: 'Create plan' }))
    expect(await within(dialog).findByText(/FEATURE_NOT_ACTIVATED/)).toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() =>
      expect(
        within(action('run')).getByRole('button', { name: 'Plan a backup run' }),
      ).toBeDisabled(),
    )
    expect(action('run')).toHaveTextContent('FEATURE_NOT_ACTIVATED')
    expect(w.sent.find((s) => s.path.endsWith('/backup-runs'))?.body).toEqual({
      repositoryId: REPO,
      kind: 'full',
    })
  })

  it('plans a drill and opens its review page', async () => {
    const user = userEvent.setup()
    const w = world()
    const { router } = mountWave9(PATH, w)
    await protectionView()
    await user.click(within(action('drill')).getByRole('button', { name: 'Plan a drill' }))
    const dialog = await screen.findByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: 'Create plan' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/changes/plans/${PLAN}`))
    expect(w.sent.find((s) => s.path.endsWith('/drills'))?.body).toEqual({
      repositoryId: REPO,
      selection: { kind: 'latest' },
    })
  })

  it('plans a recovery only as a plan, into a new cluster on a chosen node, with a reason', async () => {
    const user = userEvent.setup()
    const w = world()
    const { router } = mountWave9(PATH, w)
    await protectionView()
    await user.click(within(action('recovery')).getByRole('button', { name: 'Plan a recovery' }))
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent(
      'Only a person can execute it, on the plan page, with the target path typed.',
    )
    await user.click(within(dialog).getByRole('button', { name: 'Create recovery plan' }))
    expect(
      await within(dialog).findByText('Choose the node for the new cluster.'),
    ).toBeInTheDocument()
    await user.selectOptions(await within(dialog).findByLabelText('Node for the new cluster'), NODE)
    await user.type(within(dialog).getByLabelText('Reason (incident reference)'), 'INC-42')
    await user.click(within(dialog).getByRole('button', { name: 'Create recovery plan' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/changes/plans/${PLAN}`))
    const sent = w.sent.find((s) => s.path.endsWith('/restore-plans'))
    expect(sent?.path).toContain(encodeURIComponent(TARGET))
    expect(sent?.body).toEqual({
      purpose: 'recovery',
      repositoryId: REPO,
      source: { latest: true },
      destination: { kind: 'new_cluster', nodeId: NODE },
      reason: 'INC-42',
    })
  })

  it('says in the recovery form what would be missing, how sure that is and what nobody knows', async () => {
    const user = userEvent.setup()
    const w = world()
    mountWave9(PATH, w)
    await protectionView()
    await user.click(within(action('recovery')).getByRole('button', { name: 'Plan a recovery' }))
    const dialog = await screen.findByRole('dialog')
    const shown = await within(dialog).findByRole('region', { name: 'What would be missing' })
    await waitFor(() =>
      expect(shown).toHaveTextContent('1 h 30 min since the last known copy, and growing'),
    )
    for (const text of [
      'the data can be older, and the repository can hold later WAL.',
      'this repository cannot bring back what it does not hold by then',
      'the copy may hold some of it',
      'Whether archiving was behind.',
      'Migration applied: add-order-index',
      'Roles changed',
      '2 older entries are not listed.',
      'Which rows were added, changed or deleted since then.',
      'Anything done without ExponetDB',
      'The running database is not touched.',
      'This is not the size of the damage',
      ...RESTORED_COPY_STEPS,
    ]) {
      expect(shown).toHaveTextContent(text)
    }
    // A time asks again; an unfinished one asks nothing and shows no stale answer.
    await user.selectOptions(within(dialog).getByLabelText('Restore from'), 'pointInTime')
    expect(within(dialog).queryByRole('region', { name: 'What would be missing' })).toBeNull()
    w.restorePreview = (url: URL) =>
      restorePreview({
        backup: { ...(restorePreview()['backup'] as object), verification: 'pending' },
        archive: { ...(restorePreview()['archive'] as object), failing: true },
        reaches: { at: url.searchParams.get('at'), basis: 'requested_time', bound: 'exact' },
      })
    fireEvent.change(within(dialog).getByLabelText('Point in time (your local time)'), {
      target: { value: '2026-11-04T21:15' },
    })
    expect(await within(dialog).findByText(/^The time you chose\./)).toBeInTheDocument()
    expect(dialog).toHaveTextContent('Archiving was failing when the node last checked:')
    expect(dialog).toHaveTextContent('A recovery from it is denied until they are.')
    expect(w.requests.filter((r) => r.includes('/restore-preview')).at(-1)).toContain('at=')
  })

  it('says what can be restored where nothing counts as protection', async () => {
    const w = world()
    const [repository] = catalog().repositories
    w.catalog = catalog({
      protection: protection({ pitrWindow: null }),
      repositories: [
        {
          ...repository,
          recoverable: { from: '2026-10-20T00:00:00Z', to: '2026-10-26T09:00:00Z' },
        },
      ],
    } as never)
    mountWave9(PATH, w)
    const view = await protectionView()
    expect(view).toHaveTextContent('None that counts as protection')
    expect(wave9Messages['wave9.preview.notActivated']).toBe(RECOVERY_NOT_ACTIVATED)
    expect(view).toHaveTextContent('Restorable all the same, by repository')
    expect(view.querySelector(`[data-restorable="${REPO}"]`)).not.toBeNull()
  })

  it('shows why there is no preview instead of an empty one', async () => {
    const user = userEvent.setup()
    const w = world()
    w.failures.set('/restore-preview', { status: 409, code: 'REGISTRY_CONFLICT' })
    mountWave9(PATH, w)
    await protectionView()
    await user.click(within(action('recovery')).getByRole('button', { name: 'Plan a recovery' }))
    const dialog = await screen.findByRole('dialog')
    const shown = await within(dialog).findByRole('region', { name: 'What would be missing' })
    await waitFor(() => expect(shown).toHaveTextContent('REGISTRY_CONFLICT'))
    expect(shown.querySelector('[data-restore-preview]')).toBeNull()
  })

  it('calls a backup proven only once it was restored and counted, and shows the counted numbers', async () => {
    const w = world()
    const [first] = catalog().backups
    const states = ['never', 'passed', 'failed'] as const
    w.catalog = catalog({
      backups: states.map((state, i) => ({
        ...first,
        id: `bkp_01M4S900000000000000000T${i}`,
        verification: { state: 'passed', verifiedAt: new Date().toISOString() },
        restoreTest: { state, at: null },
      })),
    } as never)
    w.drills = list('drills', [
      drill(),
      drill({ id: 'drl_01M4S9000000000000000000D3', counts: null }),
    ])
    mountWave9(PATH, w)
    const shown = await waitFor(() => {
      const found = [...document.querySelectorAll('[data-restore-test]')]
      expect(found).toHaveLength(3)
      return found
    })
    expect(shown.map((b) => b.textContent)).toEqual([
      'Not restored and counted',
      'Restored and counted',
      'Restore drill failed',
    ])
    const counts = await waitFor(() => {
      const found = [...document.querySelectorAll('[data-counts]')]
      expect(found).toHaveLength(2)
      return found
    })
    expect(counts[0]).toHaveTextContent('Tables: 42')
    expect(counts[0]).toHaveTextContent('Rows: 123,456')
    expect(counts[0]).toHaveTextContent('Roles: 5')
    expect(counts[1]).toHaveTextContent('Not counted')
    expect(await axeViolations()).toEqual([])
  })

  it('shows what a drill was compared with, and what its place does not prove', async () => {
    const w = world()
    const source = {
      observedAt: new Date().toISOString(),
      tables: 44,
      estimatedRows: 130_000,
      roles: 5,
      databases: [{ name: 'shop', tables: 44, estimatedRows: 130_000, grants: 96, policies: 12 }],
    }
    w.drills = list('drills', [
      drill({ comparison: { outcome: 'passed', detail: null, host: 'source', source } }),
      drill({
        id: 'drl_01M4S9000000000000000000D3',
        outcome: 'failed',
        comparison: {
          outcome: 'failed',
          detail: 'shop tables: 42 restored, 44 expected',
          host: 'other',
          source,
        },
      }),
      drill({
        id: 'drl_01M4S9000000000000000000D4',
        comparison: { outcome: 'not_run', detail: 'no answer', host: 'source', source: null },
      }),
      drill({ id: 'drl_01M4S9000000000000000000D5' }),
    ])
    mountWave9(PATH, w)
    const shown = await waitFor(() => {
      const found = [...document.querySelectorAll('[data-comparison]')]
      expect(found).toHaveLength(3)
      return found
    })
    expect(shown[0]).toHaveTextContent(
      'No fewer tables, grants, policies and roles than the source held',
    )
    expect(shown[0]).toHaveTextContent('Source then: 44 tables, about 130,000 rows')
    expect(shown[0]).toHaveTextContent('does not prove that the loss of this server')
    expect(shown[1]).toHaveTextContent('shop tables: 42 restored, 44 expected')
    expect(shown[1]).toHaveTextContent('Ran on another server')
    expect(shown[2]).toHaveTextContent('Not compared with the source cluster')
    expect(await axeViolations()).toEqual([])
  })

  it('says what a drill on another server proves, and lets the policy choose that server', async () => {
    const user = userEvent.setup()
    const w = world()
    const other = 'nod_01M4S9000000000000000000N2'
    const place = (provesServerLoss: boolean) => ({
      comparison: {
        outcome: 'not_run' as const,
        detail: 'the source cluster could not be asked (node_offline)',
        host: 'other' as const,
        provesServerLoss,
        source: null,
      },
    })
    w.drills = list('drills', [
      drill(place(true)),
      drill({ id: 'drl_01M4S9000000000000000000D3', ...place(false) }),
    ])
    w.cluster = clusterRead()
    const [own] = servingNode([]).items
    w.nodes = {
      items: [
        own,
        { ...own, id: other, serverId: 'srv_01M4S9000000000000000000S2' },
        {
          ...own,
          id: 'nod_01M4S9000000000000000000N3',
          serverId: 'srv_01M4S9000000000000000000S3',
          state: 'revoked',
        },
      ],
      nextCursor: null,
    }
    const policy = {
      id: 'bpl_01M4S9000000000000000000L1',
      clusterId: CLUSTER,
      revision: 3,
      state: 'active',
      operationId: 'op_01M4S9000000000000000000P1',
      createdAt: new Date().toISOString(),
      schedules: [],
      retention: { fullCount: 4, differentialCount: null, logicalDays: null },
      archiveTimeoutSeconds: null,
      objectives: { rpoSeconds: null, rtoSeconds: null },
      drillCadenceDays: 7,
      sizeFloorPercent: 50,
    }
    w.policy = {
      clusterId: CLUSTER,
      policy: { ...policy, drillNodeId: other },
      source: 'control_store',
      observedAt: new Date().toISOString(),
    }
    mountWave9(PATH, w)
    const shown = await waitFor(() => {
      const found = [...document.querySelectorAll('[data-comparison]')]
      expect(found).toHaveLength(2)
      return found
    })
    expect(shown[0]).toHaveTextContent('proves that the backup survives the loss')
    expect(shown[1]).toHaveTextContent("may be on the cluster's server: does not prove")
    await waitFor(() =>
      expect(document.querySelector('[data-policy]')).toHaveTextContent(
        `Another server (${other})`,
      ),
    )
    await user.click(within(action('policy')).getByRole('button', { name: 'Plan a policy change' }))
    const dialog = await screen.findByRole('dialog')
    const choice = within(dialog).getByLabelText('Drills run on')
    expect(choice).toHaveValue(other)
    // Not the cluster's own node, which has its own entry, and not a revoked one.
    await waitFor(() =>
      expect([...choice.querySelectorAll('option')].map((o) => o.value)).toEqual(['', other]),
    )
    expect(await axeViolations()).toEqual([])
    await user.selectOptions(choice, '')
    await user.click(within(dialog).getByRole('button', { name: 'Create plan' }))
    await waitFor(() =>
      expect(w.sent.find((s) => s.path.endsWith('/backup-policy'))?.body).toMatchObject({
        drillCadenceDays: 7,
        drillNodeId: null,
      }),
    )
  })

  const rowOf = (id: string) =>
    waitFor(() => {
      const found = document.querySelector(`[data-backup="${id}"]`)
      if (found === null) throw new Error('none')
      return found as HTMLElement
    })
  const withCheck = (check: Partial<BackupCheck>, over: Partial<BackupEntry> = {}) => {
    const [backup] = catalog().backups
    if (backup === undefined) throw new Error('none')
    return catalog({
      backups: [
        {
          ...backup,
          ...over,
          latestCheck: {
            operationId: OPERATION,
            state: 'waiting',
            reason: null,
            requestedAt: ago(120_000),
            startedAt: null,
            finishedAt: null,
            ...check,
          } as BackupCheck,
        },
      ],
    })
  }

  it('says in the row that the check it started waits, and offers no second one', async () => {
    const user = userEvent.setup()
    const w = world()
    mountWave9(PATH, w)
    const row = await rowOf(BACKUP)
    expect(row).toHaveTextContent('Files not checked')
    await user.click(within(row).getByRole('button', { name: 'Verify' }))
    // What the server says from now on.
    w.catalog = withCheck({ state: 'waiting' })
    await user.click(await screen.findByRole('button', { name: 'Start verification' }))
    await waitFor(() => expect(row).toHaveTextContent('Waits to be checked, since'))
    expect(within(row).getByRole('link', { name: 'Follow the check' })).toHaveAttribute(
      'href',
      `/changes/operations/${OPERATION}`,
    )
    expect(row).toHaveTextContent('Files not checked')
    const button = within(row).getByRole('button', { name: 'Verify', hidden: true })
    expect(button).toBeDisabled()
    expect(button).toHaveAccessibleDescription('A check of this backup is already on its way.')
    expect(w.sent.filter((s) => s.path.endsWith(`/backups/${BACKUP}/verify`))).toHaveLength(1)
  })

  it.each([
    ['running', { state: 'running', startedAt: ago(60_000) }, {}, 'Files are being checked, since'],
    [
      'needs_attention',
      { state: 'needs_attention', startedAt: ago(60_000) },
      {},
      'Whether the check still runs is not known.',
    ],
  ] as const)(
    'shows a check that is %s after a reload, also one of another person',
    async (_name, check, over, words) => {
      const w = world()
      w.catalog = withCheck(check, over)
      mountWave9(PATH, w)
      const row = await rowOf(BACKUP)
      expect(within(row).getByRole('status')).toHaveTextContent(words)
      expect(within(row).getByRole('button', { name: 'Verify' })).toBeDisabled()
      expect(await axeViolations()).toEqual([])
    },
  )

  it('shows how a check ended, and offers the next one', async () => {
    const w = world()
    const ended = { startedAt: ago(90_000), finishedAt: ago(60_000) }
    w.catalog = withCheck(
      { ...ended, state: 'not_finished', reason: 'repository_missing' },
      { verification: { state: 'passed', verifiedAt: ago(86_400_000) } },
    )
    mountWave9(PATH, w)
    let row = await rowOf(BACKUP)
    // The older result stays, and the check that gave no answer is told beside it.
    expect(row).toHaveTextContent('Files checked')
    expect(row).toHaveTextContent('The last check ended without an answer.')
    expect(within(row).getByRole('link', { name: 'See why and what to do' })).toBeVisible()
    expect(within(row).getByRole('button', { name: 'Verify' })).toBeEnabled()
    cleanup()
    w.catalog = withCheck(
      { ...ended, state: 'failed', reason: 'backup_damaged' },
      { verification: { state: 'failed', verifiedAt: ago(60_000) } },
    )
    mountWave9(PATH, w)
    row = await rowOf(BACKUP)
    expect(row).toHaveTextContent('File check failed')
    expect(row).toHaveTextContent('Files are damaged, incomplete or missing.')
  })

  it('says nothing beside a check that passed: the state of the backup does', async () => {
    const w = world()
    w.catalog = withCheck(
      { state: 'passed', startedAt: ago(90_000), finishedAt: ago(60_000) },
      { verification: { state: 'passed', verifiedAt: ago(60_000) } },
    )
    mountWave9(PATH, w)
    const row = await rowOf(BACKUP)
    expect(row).toHaveTextContent('Files checked')
    expect(within(row).getByRole('status')).toBeEmptyDOMElement()
    expect(within(row).getByRole('button', { name: 'Verify' })).toBeEnabled()
  })

  it('reads the list often only while a check waits or runs', () => {
    const interval = catalogQuery({} as never, CLUSTER).refetchInterval as unknown as (q: {
      state: { data: unknown; error: null }
    }) => number
    const every = (value: BackupCatalog) =>
      interval({ state: { data: { pages: [value] }, error: null } })
    expect(every(withCheck({ state: 'running' }))).toBe(CHECK_POLL_MS)
    expect(every(withCheck({ state: 'waiting' }))).toBe(CHECK_POLL_MS)
    // It waits for a person, for days if need be.
    expect(every(withCheck({ state: 'needs_attention' }))).toBe(BACKUP_POLL_MS)
    expect(every(withCheck({ state: 'passed' }))).toBe(BACKUP_POLL_MS)
    expect(every(catalog())).toBe(BACKUP_POLL_MS)
  })

  it('plans the discard of a scratch restore', async () => {
    const user = userEvent.setup()
    const w = world()
    const { router } = mountWave9(PATH, w)
    const row = await waitFor(() => {
      const found = document.querySelector('[data-restore]')
      if (found === null) throw new Error('none')
      return found as HTMLElement
    })
    await user.click(within(row).getByRole('button', { name: 'Discard' }))
    await user.click(await screen.findByRole('button', { name: 'Create discard plan' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/changes/plans/${PLAN}`))
  })

  it('downloads the runbook only after its digest matched, and shows the digest', async () => {
    if (globalThis.crypto.subtle === undefined) {
      Object.defineProperty(globalThis.crypto, 'subtle', {
        value: webcrypto.subtle,
        configurable: true,
      })
    }
    const user = userEvent.setup()
    const w = world()
    const script = '#!/bin/sh\necho restore\n'
    const digest = `sha256:${createHash('sha256').update(script).digest('hex')}`
    w.runbook = {
      clusterId: CLUSTER,
      repositoryId: REPO,
      repositoryRevision: 1,
      filename: 'exponetdb-restore-main.sh',
      digest,
      script,
      placeholders: [{ name: 'REPO_KEY_FILE', meaning: 'Path of the repository key' }],
      generatedAt: new Date().toISOString(),
    }
    mountWave9(PATH, w)
    const button = await waitFor(() => within(action('runbook')).getByRole('button'))
    await user.click(button)
    const saved = await waitFor(() => {
      const found = document.querySelector('[data-runbook]')
      if (found === null) throw new Error('none')
      return found as HTMLElement
    })
    expect(saved).toHaveTextContent(digest)
    expect(saved).toHaveTextContent('REPO_KEY_FILE')
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1)
    cleanup()

    const bad = world()
    bad.runbook = { ...(w.runbook as object), digest: `sha256:${'00'.repeat(32)}` }
    mountWave9(PATH, bad)
    await user.click(await waitFor(() => within(action('runbook')).getByRole('button')))
    expect(
      await screen.findByText(/The script does not match its digest, so it was not saved./),
    ).toBeInTheDocument()
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1)
  })

  it('records an offline drill as an attestation', async () => {
    const user = userEvent.setup()
    const w = world()
    mountWave9(PATH, w)
    await protectionView()
    await user.click(
      within(action('offline')).getByRole('button', { name: 'Record an offline drill' }),
    )
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('This is an attestation')
    await user.type(within(dialog).getByLabelText('Runbook digest'), `sha256:${'ef'.repeat(32)}`)
    fireEvent.change(within(dialog).getByLabelText('Restored at (your local time)'), {
      target: { value: '2026-10-20T10:00' },
    })
    await user.type(within(dialog).getByLabelText('Duration in minutes'), '30')
    await user.type(
      within(dialog).getByLabelText('What was run, where, and what was checked'),
      'Lab host, probes passed',
    )
    await user.click(within(dialog).getByRole('button', { name: 'Record attestation' }))
    expect(await within(dialog).findByText('Confirm the attestation.')).toBeInTheDocument()
    await user.click(within(dialog).getByRole('checkbox'))
    await user.click(within(dialog).getByRole('button', { name: 'Record attestation' }))
    expect(await screen.findByText(/Recorded as an attestation/)).toBeInTheDocument()
    const body = w.sent.find((s) => s.path.endsWith('/drills/offline'))?.body as Record<
      string,
      unknown
    >
    expect(body).toMatchObject({ repositoryId: REPO, durationSeconds: 1800, outcome: 'passed' })
  })

  it('says when no cluster is recorded for the target', async () => {
    const w = world()
    w.update(TARGET, { placement: null })
    mountWave9(PATH, w)
    expect(
      await screen.findByRole('heading', { name: 'No cluster is recorded for this target' }),
    ).toBeInTheDocument()
    expect(w.requests.some((r) => r.includes('/clusters/'))).toBe(false)
  })

  it('has no axe violations', async () => {
    mountWave9(PATH, world())
    await protectionView()
    await waitFor(() =>
      expect(document.querySelector('[data-mode="offline_runbook"]')).not.toBeNull(),
    )
    expect(await axeViolations(document.body)).toEqual([])
  })
})
