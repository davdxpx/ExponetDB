import { createHash, createHmac, generateKeyPairSync, pbkdf2Sync, sign } from 'node:crypto'
import { remediationOf } from '@exponetdb/contracts'
import { canonicalBytes } from '@exponetdb/kernel'
import { b64u } from '@exponetdb/kernel/node'
import { describe, expect, it } from 'vitest'
import {
  bundleTrusts,
  configHostState,
  configRuns,
  excerptCause,
  fragmentHolds,
  hbaHostState,
  hbaLeftAsItWas,
  hbaLoaded,
  hbaLockOut,
  hbaRuleShows,
  helperRefusal,
  type JobEnd,
  nodeFailureReason,
  outcomeOf,
  pemCertificates,
  rejectionCode,
  reloadProven,
  restartDigest,
  roleExpectations,
  rolesShow,
  scramVerifier,
  settingExpectations,
  stepFollowed,
  tlsProofValid,
} from '../src/index.ts'

describe('job ends (control-plane.md §9.4)', () => {
  const cap = 'postgres.config.apply@2' as const

  it('a failure before the effect point did not change the host', () => {
    expect(
      outcomeOf(
        { end: 'failed', jobId: 'j', effectBegan: false, precondition: true, steps: [] },
        cap,
      ),
    ).toMatchObject({ outcome: 'not_applied', errorCode: 'PLAN_STALE' })
    expect(
      outcomeOf(
        { end: 'failed', jobId: 'j', effectBegan: false, precondition: false, steps: [] },
        cap,
      ),
    ).toMatchObject({ outcome: 'not_applied', errorCode: 'NODE_CAPABILITY_FAILED' })
  })

  it('a failure after the effect point is unknown, as is anything unproven', () => {
    expect(
      outcomeOf(
        { end: 'failed', jobId: 'j', effectBegan: true, precondition: false, steps: [] },
        cap,
      ),
    ).toBe('unknown')
    for (const why of [
      'signature',
      'delivery_rejection',
      'schema',
      'outcome_unknown',
      'lease_lost',
    ]) {
      expect(outcomeOf({ end: 'unproven', jobId: 'j', why }, cap)).toBe('unknown')
    }
  })

  it("reads the helper's refusal from the agent's excerpt; a refused start never began (VC-061)", () => {
    expect(
      helperRefusal('start_run', "start_refused (repository_unreadable): pgBackRest's catalog"),
    ).toEqual({
      code: 'repository_unreadable',
      started: false,
    })
    expect(helperRefusal(null, 'helper refused (repository_missing): x')).toEqual({
      code: 'repository_missing',
      started: undefined,
    })
    // Only a start says its run never began; anything else proves nothing about the effect.
    expect(helperRefusal('remove_scratch', 'start_refused (failed): x')?.started).toBeUndefined()
    for (const excerpt of [
      null,
      '',
      "stopped at the job's run limit: start_refused (failed): x",
      'start_refused (Failed): x',
      'precondition_failed: y',
    ]) {
      expect(helperRefusal('start_run', excerpt)?.started).toBeUndefined()
    }
    const failed = (startRefused?: string) =>
      outcomeOf(
        {
          end: 'failed',
          jobId: 'j',
          effectBegan: false,
          precondition: false,
          steps: ['start_run:running'],
          ...(startRefused === undefined ? {} : { helperCode: startRefused }),
        },
        'backup.verify@1',
      )
    expect(failed('repository_unreadable')).toMatchObject({
      outcome: 'not_applied',
      errorCode: 'NODE_CAPABILITY_FAILED',
      detail: { capability: 'backup.verify@1', jobId: 'j', reason: 'repository_unreadable' },
    })
    expect(failed()).toMatchObject({ detail: { capability: 'backup.verify@1', jobId: 'j' } })
  })

  it('says why a node did not do a step, as a token the guidance names (never the excerpt)', () => {
    const failed = (over: Partial<Extract<JobEnd, { end: 'failed' }>> = {}): JobEnd => ({
      end: 'failed',
      jobId: 'j',
      effectBegan: false,
      precondition: false,
      steps: [],
      ...over,
    })
    const unproven = (why: string, rejection?: string): JobEnd => ({
      end: 'unproven',
      jobId: 'j',
      why,
      ...(rejection === undefined ? {} : { rejection }),
    })
    const cases: readonly (readonly [JobEnd, string])[] = [
      [unproven('delivery_rejection', 'journal_corrupt'), 'journal_corrupt'],
      [unproven('delivery_rejection', 'unknown_signing_key'), 'unknown_signing_key'],
      [unproven('signature'), 'statement_invalid'],
      [unproven('schema'), 'result_invalid'],
      [unproven('outcome_unknown'), 'no_answer'],
      [unproven('lease_lost'), 'worker_interrupted'],
      [unproven('a_newer_word'), 'no_answer'],
      [failed(), 'capability_failed'],
      [failed({ helperCode: 'repository_missing' }), 'repository_missing'],
      [failed({ helperCode: 'a_newer_word' }), 'capability_failed'],
      [failed({ helperCode: 'failed', cause: 'run_limit' }), 'run_limit'],
      [{ end: 'rejected', jobId: 'j', reason: 'args_invalid' }, 'args_invalid'],
      [{ end: 'rejected', jobId: 'j', reason: 'capability_disabled' }, 'capability_disabled'],
      [{ end: 'rejected', jobId: 'j', reason: 'clock_untrusted' }, 'clock_untrusted'],
      [{ end: 'rejected', jobId: 'j', reason: 'a_newer_word' }, 'capability_failed'],
      [{ end: 'expired', jobId: 'j' }, 'no_answer'],
    ]
    for (const [end, reason] of cases) {
      expect(nodeFailureReason(end), JSON.stringify(end)).toBe(reason)
      expect(remediationOf('NODE_CAPABILITY_FAILED', { reason }), reason).toMatch(/\.$/)
    }
    // Only the fixed beginning is recognized, and nothing of the text is kept.
    expect(excerptCause("stopped at the job's run limit: /var/lib/x")).toBe('run_limit')
    expect(excerptCause('interrupted: agent restarted')).toBe('interrupted')
    expect(excerptCause('helper unavailable: dial unix /run/x')).toBe('helper_unavailable')
    // pgwire.SystemSchema and Conn.CheckSystemSchema of the agent.
    expect(excerptCause('system_schema_shared: database app: take')).toBe('system_schema_shared')
    expect(excerptCause('system_schema_unread: database app: i/o')).toBe('system_schema_unread')
    expect(excerptCause('dial tcp: helper unavailable')).toBeUndefined()
    expect(excerptCause(null)).toBeUndefined()
  })

  it('a job that never ran is not applied, with the reason as a catalog code', () => {
    expect(outcomeOf({ end: 'expired', jobId: 'j' }, cap)).toMatchObject({
      errorCode: 'JOB_EXPIRED',
    })
    expect(outcomeOf({ end: 'canceled', jobId: 'j', revoked: true }, cap)).toMatchObject({
      errorCode: 'NODE_REVOKED',
    })
    expect(outcomeOf({ end: 'canceled', jobId: 'j', revoked: false }, cap)).toBe('not_applied')
    expect(rejectionCode('precondition_failed')).toBe('NODE_CAPABILITY_FAILED')
    expect(rejectionCode('capability_disabled')).toBe('CAPABILITY_UNAVAILABLE')
    expect(rejectionCode('clock_untrusted')).toBe('JOB_EXPIRED')
    expect(rejectionCode('args_invalid')).toBe('NODE_CAPABILITY_FAILED')
    expect(outcomeOf({ end: 'succeeded', jobId: 'j', result: {} }, cap)).toBeUndefined()
  })
})

describe('the managed fragment (verified on the host, F1)', () => {
  const plan = (
    rows: {
      name: string
      state: string
      applied: boolean | null
      effect?: string
      pendingRestart?: boolean
    }[],
  ) => ({
    parameters: rows.map((r) => ({
      name: r.name,
      effect: r.effect ?? 'reload',
      managed: {
        state: r.state,
        applied: r.applied,
        error: false,
        loaded: r.applied,
        pendingRestart: r.pendingRestart ?? false,
      },
    })),
  })
  const changes = [
    { name: 'work_mem', value: '16MB' },
    { name: 'jit', value: null },
  ]
  const proven = { reload: true, reloadProven: true }

  it('shows the plan when the host holds each requested value and no removed one', () => {
    expect(
      configRuns(
        plan([
          { name: 'work_mem', state: 'requested', applied: true },
          { name: 'jit', state: 'absent', applied: null },
        ]),
        changes,
        proven,
      ),
    ).toBe('shown')
  })

  it('does not when a value differs, is still there, or was not loaded', () => {
    const cases = [
      [
        { name: 'work_mem', state: 'other', applied: true },
        { name: 'jit', state: 'absent', applied: null },
      ],
      [
        { name: 'work_mem', state: 'requested', applied: true },
        { name: 'jit', state: 'other', applied: true },
      ],
      [
        { name: 'work_mem', state: 'requested', applied: false },
        { name: 'jit', state: 'absent', applied: null },
      ],
      [{ name: 'work_mem', state: 'requested', applied: true }],
    ]
    for (const rows of cases) {
      expect(configRuns(plan(rows), changes, proven)).toBe('not_shown')
    }
    // A change that waits for a restart is not loaded yet, and that is fine.
    expect(
      configRuns(
        plan([
          {
            name: 'work_mem',
            state: 'requested',
            applied: false,
            effect: 'restart',
            pendingRestart: true,
          },
          { name: 'jit', state: 'absent', applied: null },
        ]),
        changes,
        proven,
      ),
    ).toBe('shown')
  })

  it('needs the proof of the reload for a removal too (correction review, round 6)', () => {
    const removed = plan([{ name: 'jit', state: 'absent', applied: null }])
    const removal = [{ name: 'jit', value: null }]
    // The line is gone from the files; nothing proves the server stopped
    // running it (a reconciled operation has no statement).
    expect(configRuns(removed, removal, { reload: true })).toBe('unknown')
    expect(configRuns(removed, removal, proven)).toBe('shown')
    // Written without a reload: the files are the change.
    expect(configRuns(removed, removal, { reload: false })).toBe('shown')
  })
})

describe('a withheld value in the managed fragment (correction review, round 2)', () => {
  const plan = (state: string) => ({
    parameters: [
      {
        name: 'myext.api_key',
        effect: 'reload',
        managed: { state, applied: true, error: false, loaded: true },
      },
    ],
  })
  const changes = [{ name: 'myext.api_key', value: 'written by the plan' }]

  it('is never compared on the host, so it shows the plan only with the proof of the fragment digest', () => {
    // The node never says whether it is the requested value.
    expect(fragmentHolds(plan('held'), changes)).toBe(false)
    expect(configRuns(plan('held'), changes, { reload: true, reloadProven: true })).toBe(
      'not_shown',
    )
    // The fragment is byte for byte what the signed apply statement reported.
    expect(fragmentHolds(plan('held'), changes, true)).toBe(true)
    expect(
      configRuns(plan('held'), changes, { reload: true, heldProven: true, reloadProven: true }),
    ).toBe('shown')
    expect(fragmentHolds(plan('other'), changes, true)).toBe(false)
    expect(fragmentHolds(plan('absent'), changes, true)).toBe(false)
  })
})

describe('reconciling a configuration change whose job proved nothing (correction review, round 3)', () => {
  const plan = (state: string) => ({
    parameters: [
      {
        name: 'myext.api_key',
        effect: 'reload',
        managed: { state, applied: true, error: false, loaded: true },
      },
    ],
  })
  const changes = [{ name: 'myext.api_key', value: 'the value it already had' }]

  it('never reads an unchanged fragment as not applied when a planned value is withheld', () => {
    // The job may have written the value the fragment already held: same bytes.
    expect(configHostState({ plan: plan('held'), changes, proven: false, unchanged: true })).toBe(
      'unknown',
    )
    expect(configHostState({ plan: plan('held'), changes, proven: true, unchanged: false })).toBe(
      'applied',
    )
    // A shown value still decides: unchanged and not the requested value.
    expect(configHostState({ plan: plan('other'), changes, proven: false, unchanged: true })).toBe(
      'not_applied',
    )
    expect(
      configHostState({ plan: plan('requested'), changes, proven: false, unchanged: true }),
    ).toBe('applied')
    expect(configHostState({ plan: plan('other'), changes, proven: false, unchanged: false })).toBe(
      'unknown',
    )
  })
})

describe('a configuration change is loaded only when the server runs its line (correction review, rounds 4 to 7)', () => {
  const plan = (managed: Record<string, unknown>, effect = 'reload', context = 'user') => ({
    parameters: [
      {
        name: 'work_mem',
        effect,
        context,
        managed: { state: 'requested', error: false, pendingRestart: false, ...managed },
      },
    ],
  })
  const changes = [{ name: 'work_mem', value: '9MB' }]
  const reload = { reload: true }
  const proven = { reload: true, reloadProven: true }

  it('needs the proof of the reload by the job itself, the line effective and no other source named', () => {
    // pg_file_settings says applied for a file the server has not reloaded,
    // and pg_settings still names the same line after a rewrite in place:
    // without the job's statement nothing proves the reload.
    expect(configRuns(plan({ applied: true, loaded: true }), changes, reload)).toBe('unknown')
    expect(configRuns(plan({ applied: true, loaded: true }), changes, proven)).toBe('shown')
    // Another source runs: a later line, or one that outranks every file
    // (the command line, ALTER ROLE ALL, an override; round 6).
    expect(configRuns(plan({ applied: true, loaded: false }), changes, proven)).toBe('not_shown')
    expect(configRuns(plan({ applied: false, loaded: null }), changes, proven)).toBe('not_shown')
    // pg_settings does not show a custom parameter, or the agent's own
    // session hides the server's source: the proven reload and the
    // effective line decide.
    expect(configRuns(plan({ applied: true, loaded: null }), changes, proven)).toBe('shown')
    expect(configRuns(plan({ applied: true, loaded: null }), changes, reload)).toBe('unknown')
    // Written without a reload: the line must still be the effective one.
    expect(configRuns(plan({ applied: true, loaded: false }), changes, { reload: false })).toBe(
      'shown',
    )
    expect(configRuns(plan({ applied: false, loaded: false }), changes, { reload: false })).toBe(
      'not_shown',
    )
  })

  it('takes a restart-only line as in place when it waits for the restart or already runs', () => {
    // Waits for the restart: not an error, also without a reload.
    for (const options of [reload, { reload: false }]) {
      expect(
        configRuns(
          plan({ applied: false, loaded: false, pendingRestart: true }, 'restart', 'postmaster'),
          changes,
          options,
        ),
      ).toBe('shown')
    }
    // Pinned to the value the server runs (round 6): PostgreSQL compared the
    // line with the running value and the node reports it loaded, although
    // pg_settings keeps naming the default as its source.
    expect(
      configRuns(plan({ applied: true, loaded: true }, 'none', 'postmaster'), changes, reload),
    ).toBe('shown')
    // A later line overrides it, or a source a restart never changes wins:
    // neither waits for a restart nor runs.
    expect(
      configRuns(plan({ applied: false, loaded: false }, 'restart', 'postmaster'), changes, proven),
    ).toBe('not_shown')
    expect(
      configRuns(
        plan({ applied: false, loaded: false, error: true }, 'restart', 'postmaster'),
        changes,
        proven,
      ),
    ).toBe('not_shown')
  })

  it('never takes a line in place that a reported conflict outranks, reload or not (round 7)', () => {
    const outranked = {
      parameters: [
        {
          name: 'work_mem',
          effect: 'reload',
          context: 'user',
          conflict: 'source_overrides',
          managed: { state: 'requested', applied: true, error: false, loaded: null },
        },
      ],
    }
    expect(configRuns(outranked, changes, { reload: false })).toBe('not_shown')
    expect(configRuns(outranked, changes, proven)).toBe('not_shown')
    // The files still hold it: reconciliation reads the write as applied.
    expect(fragmentHolds(outranked, changes)).toBe(true)
  })

  it('reconciles an unchanged fragment holding a requested value that does not run as unknown', () => {
    expect(
      configHostState({
        plan: plan({ applied: false, loaded: false, error: true }),
        changes,
        proven: false,
        unchanged: true,
      }),
    ).toBe('unknown')
  })
})

describe('role expectations', () => {
  const step = (o: Record<string, unknown>) => ({
    attributes: null,
    verifier: null,
    member: null,
    admin: null,
    inherit: null,
    set: null,
    database: null,
    setting: null,
    value: null,
    ...o,
  })
  const steps = [
    step({ op: 'create_role', role: 'app', attributes: { login: true, createdb: null } }),
    step({
      op: 'grant_membership',
      role: 'readers',
      member: 'app',
      admin: false,
      inherit: true,
      set: false,
    }),
    step({ op: 'set_role_setting', role: 'app', setting: 'work_mem', value: '32MB' }),
    step({ op: 'alter_role', role: 'app', attributes: { connectionLimit: 5 } }),
  ]
  const inspect = {
    roles: [{ name: 'app', login: true, createdb: false, connectionLimit: 5, password: 'none' }],
    memberships: [{ role: 'readers', member: 'app', admin: false, inherit: true, set: false }],
    settings: [
      { role: 'app', database: null, name: 'work_mem', value: { withheld: 'unclassified' } },
    ],
    expectations: [{ holds: true }],
  }

  it('ask the host to compare each setting, never reading the value back (F1)', () => {
    expect(settingExpectations(roleExpectations(steps))).toEqual([
      { role: 'app', database: null, name: 'work_mem', value: '32MB' },
    ])
    const inDb = [
      step({ op: 'reset_role_setting', role: 'app', setting: 'work_mem', database: 'db' }),
    ]
    expect(settingExpectations(roleExpectations(inDb))).toEqual([
      { role: 'app', database: 'db', name: 'work_mem', value: null },
    ])
  })

  it('are met when the inspection shows the folded state', () => {
    expect(rolesShow(inspect, roleExpectations(steps))).toBe(true)
  })

  it('are not met when one part is missing or different', () => {
    expect(rolesShow({ ...inspect, memberships: [] }, roleExpectations(steps))).toBe(false)
    expect(
      rolesShow(
        { ...inspect, roles: [{ ...inspect.roles[0], connectionLimit: -1 }] },
        roleExpectations(steps),
      ),
    ).toBe(false)
    expect(
      rolesShow({ ...inspect, expectations: [{ holds: false }] }, roleExpectations(steps)),
    ).toBe(false)
    expect(rolesShow({ ...inspect, expectations: [] }, roleExpectations(steps))).toBe(false)
    const password = [step({ op: 'set_password', role: 'app', verifier: { ns1: {} } })]
    expect(rolesShow(inspect, roleExpectations(password))).toBe(false)
  })
})

describe('TLS proof of possession (protocol.md, OD-17)', () => {
  it('verifies an ECDSA P-256 proof over the job id and the public key, r || s', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const jwk = publicKey.export({ format: 'jwk' })
    const point = Buffer.concat([
      Buffer.from([4]),
      Buffer.from(jwk.x ?? '', 'base64url'),
      Buffer.from(jwk.y ?? '', 'base64url'),
    ])
    const pub = b64u(point)
    const value = canonicalBytes({
      purpose: 'exponetdb/pgtls-pop/v1',
      jobId: 'job_A',
      publicKey: pub,
    })
    if (!value.ok) throw new Error('jcs')
    const proof = b64u(sign('sha256', value.value, { key: privateKey, dsaEncoding: 'ieee-p1363' }))
    expect(tlsProofValid('job_A', pub, proof)).toBe(true)
    expect(tlsProofValid('job_B', pub, proof)).toBe(false)
    expect(tlsProofValid('job_A', pub, b64u(new Uint8Array(64)))).toBe(false)
    expect(tlsProofValid('job_A', 'AAAA', proof)).toBe(false)
  })
})

describe('CA bundles', () => {
  it('trust a CA only by its exact certificate', () => {
    const der = new Uint8Array([0x30, 0x03, 0x02, 0x01, 0x01])
    const pem = `-----BEGIN CERTIFICATE-----\n${Buffer.from(der).toString('base64')}\n-----END CERTIFICATE-----\n`
    expect(pemCertificates(`junk\n${pem}${pem}`)).toHaveLength(2)
    expect(bundleTrusts(pem, { certificate: der, fingerprint: '' })).toBe(true)
    expect(bundleTrusts(pem, { certificate: new Uint8Array([0x30, 0x00]), fingerprint: '' })).toBe(
      false,
    )
  })
})

describe('SCRAM-SHA-256 verifiers', () => {
  // PostgreSQL accepting a login with it is tested against a real server
  // (apps/server/test/agent-capabilities.host.test.ts, credential rotation).
  it('follow RFC 5802 and PostgreSQL storage', () => {
    const salt = Buffer.from('W22ZaJ0SNY7soEsUEjb6gQ==', 'base64')
    const verifier = scramVerifier('pencil', salt, 4096)
    const salted = pbkdf2Sync('pencil', salt, 4096, 32, 'sha256')
    const stored = createHash('sha256')
      .update(createHmac('sha256', salted).update('Client Key').digest())
      .digest('base64')
    const server = createHmac('sha256', salted).update('Server Key').digest('base64')
    expect(verifier).toBe(`SCRAM-SHA-256$4096:W22ZaJ0SNY7soEsUEjb6gQ==$${stored}:${server}`)
    expect(() => scramVerifier('pass word')).toThrow()
  })
})

describe('pg_hba rules as pg_hba_file_rules shows them', () => {
  const planned = {
    type: 'hostssl',
    database: ['app'],
    user: ['app_user'],
    address: '10.1.0.0/16',
    method: 'scram-sha-256',
    map: null,
  }
  const seen = {
    type: 'hostssl',
    database: ['app'],
    userName: ['app_user'],
    address: '10.1.0.0',
    netmask: '255.255.0.0',
    authMethod: 'scram-sha-256',
    options: [],
  }

  it('match field by field, address with its mask', () => {
    expect(hbaRuleShows(planned, seen)).toBe(true)
    expect(hbaRuleShows(planned, { ...seen, netmask: '255.255.255.0' })).toBe(false)
    expect(hbaRuleShows(planned, { ...seen, userName: ['other'] })).toBe(false)
    expect(hbaRuleShows(planned, { ...seen, authMethod: 'trust' })).toBe(false)
    expect(hbaRuleShows(planned, undefined)).toBe(false)
    expect(
      hbaRuleShows(
        { ...planned, address: 'fd00:10::/64' },
        { ...seen, address: 'fd00:10::', netmask: 'ffff:ffff:ffff:ffff::' },
      ),
    ).toBe(true)
    expect(
      hbaRuleShows(
        { type: 'local', database: ['all'], user: ['x'], address: null, method: 'peer', map: 'm' },
        {
          type: 'local',
          database: ['all'],
          userName: ['x'],
          address: null,
          netmask: null,
          authMethod: 'peer',
          options: [{ name: 'map', value: 'm' }],
        },
      ),
    ).toBe(true)
  })
})

describe('what a restart would disrupt', () => {
  const plan = {
    shutdownMode: 'fast',
    pendingRestart: [],
    connections: [{ role: 'app', application: null, count: 3 }],
    activeBackups: 0,
    activeMaintenance: 0,
    replicationSlots: [{ name: 'standby', active: false }],
  }

  it('binds backups, maintenance and active slots, never connections', () => {
    const base = restartDigest(plan)
    expect(restartDigest({ ...plan, connections: [] })).toBe(base)
    expect(restartDigest({ ...plan, activeBackups: 1 })).not.toBe(base)
    expect(restartDigest({ ...plan, activeMaintenance: 2 })).not.toBe(base)
    expect(
      restartDigest({ ...plan, replicationSlots: [{ name: 'standby', active: true }] }),
    ).not.toBe(base)
  })
})

describe('the reload proof of a configuration change (ADR-0025)', () => {
  const cap = 'postgres.config.apply@2' as const
  const failed = (steps: string[]) =>
    ({ end: 'failed', jobId: 'j', effectBegan: true, precondition: false, steps }) as const
  const journaled = [
    'check:succeeded',
    'write_fragment:running',
    'write_fragment:succeeded',
    'reload:succeeded',
  ]

  it('is the reload a succeeded statement reports', () => {
    const result = { fragmentDigest: 'kd1:x', reloaded: true }
    expect(reloadProven({ end: 'succeeded', jobId: 'j', result }, cap)).toBe(true)
    expect(
      reloadProven({ end: 'succeeded', jobId: 'j', result: { ...result, reloaded: false } }, cap),
    ).toBe(false)
  })

  it('is the reload step after the effect step of a statement recovered after a crash', () => {
    expect(reloadProven(failed(journaled), cap)).toBe(true)
  })

  it('needs the effect step to have succeeded before the reload step', () => {
    // Killed while the helper wrote: the reload never followed the write.
    expect(reloadProven(failed(journaled.slice(0, 3)), cap)).toBe(false)
    expect(reloadProven(failed(journaled.slice(0, 2)), cap)).toBe(false)
    // A reload step before the write proves nothing about the write.
    expect(reloadProven(failed(['reload:succeeded', 'write_fragment:succeeded']), cap)).toBe(false)
    // A reload that did not finish proves nothing.
    expect(reloadProven(failed(['write_fragment:succeeded', 'reload:running']), cap)).toBe(false)
  })

  it('is never a statement that proves nothing, or another capability', () => {
    expect(reloadProven(undefined, cap)).toBe(false)
    expect(reloadProven({ end: 'unproven', jobId: 'j', why: 'signature' }, cap)).toBe(false)
    expect(reloadProven({ end: 'expired', jobId: 'j' }, cap)).toBe(false)
    expect(reloadProven({ end: 'canceled', jobId: 'j', revoked: false }, cap)).toBe(false)
    expect(reloadProven({ end: 'rejected', jobId: 'j', reason: 'expired' }, cap)).toBe(false)
    // The HBA apply reloads too, but its contract names no reload step.
    expect(
      reloadProven(failed(['write_file:succeeded', 'reload:succeeded']), 'postgres.hba.apply@2'),
    ).toBe(false)
  })

  it('of access rules is the reload step after the written file, in a failed statement', () => {
    const proves = (steps: string[]) => stepFollowed(failed(steps), 'write_file', 'reload')
    expect(proves(['write_file:succeeded', 'check_rules:succeeded', 'reload:succeeded'])).toBe(true)
    expect(proves(['write_file:running'])).toBe(false)
    expect(proves(['write_file:succeeded', 'check_rules:succeeded'])).toBe(false)
    expect(proves(['reload:succeeded', 'write_file:succeeded'])).toBe(false)
    expect(stepFollowed(undefined, 'write_file', 'reload')).toBe(false)
    expect(stepFollowed({ end: 'expired', jobId: 'j' }, 'write_file', 'reload')).toBe(false)
  })

  it('knows when access rules were not written, or were put back', () => {
    const refused = (helperCode: string) =>
      hbaLeftAsItWas({ ...failed(['check:succeeded', 'write_file:running']), helperCode })
    expect(refused('precondition_failed')).toBe(true)
    expect(refused('failed')).toBe(false)
    expect(refused('outcome_unknown')).toBe(false)
    expect(refused('replayed')).toBe(false)
    const left = (steps: string[]) => hbaLeftAsItWas(failed(steps))
    expect(left(['write_file:succeeded', 'restore:succeeded'])).toBe(true)
    // The helper wrote, its answer was lost, and the agent put the file back.
    expect(left(['write_file:running', 'restore:succeeded'])).toBe(true)
    expect(left(['write_file:running', 'write_file:succeeded', 'check_rules:succeeded'])).toBe(
      false,
    )
    expect(left(['write_file:succeeded'])).toBe(false)
    expect(left(['write_file:running'])).toBe(false)
    expect(hbaLeftAsItWas(undefined)).toBe(false)
  })

  it('says of access rules what the file and the statement prove, whatever was cut off', () => {
    const lost = ['write_file:running']
    const wrote = [...lost, 'write_file:succeeded']
    const checked = [...wrote, 'check_rules:succeeded']
    const reload = 'reload:succeeded'
    const began = 'restore:running'
    const restore = [began, 'restore:succeeded']
    const refused = (helperCode: string) => ({ ...failed(lost), helperCode })
    const unproven = { end: 'unproven', jobId: 'j', why: 'outcome_unknown' } as const
    // The file: as before the job; as before, and it held the planned rules already; new, with the
    // planned rules (the job's, or someone else's). `loaded` and `open`: applied, and proven to be
    // in effect or not.
    const none = ['not_applied', 'not_applied', 'not_applied'] as const
    const cases: [JobEnd | undefined, string, string, string][] = [
      // It never began.
      [{ ...failed(['check:succeeded']), effectBegan: false }, ...none],
      [{ ...failed([]), effectBegan: false }, ...none],
      [{ end: 'expired', jobId: 'j' }, ...none],
      // Nothing was written, or it was put back before anything loaded it.
      [refused('precondition_failed'), ...none],
      [failed([...lost, ...restore]), ...none],
      [failed([...wrote, ...restore]), ...none],
      [refused('failed'), 'not_applied', 'open', 'open'],
      [failed(lost), 'not_applied', 'open', 'open'],
      [failed([...lost, began]), 'not_applied', 'open', 'open'],
      [failed(wrote), 'not_applied', 'open', 'open'],
      // PostgreSQL was told to load the rules, and whether it did is open.
      [failed(checked), 'unknown', 'open', 'open'],
      [failed([...checked, ...restore]), 'unknown', 'open', 'open'],
      [failed([...checked, reload]), 'unknown', 'loaded', 'loaded'],
      [failed([...checked, reload, ...restore]), 'unknown', 'loaded', 'open'],
      [failed([...checked, reload, began]), 'unknown', 'loaded', 'open'],
      // An earlier agent: it lists neither the begin of the restore nor the reload after it.
      [failed([...checked, reload, 'restore:succeeded']), 'unknown', 'loaded', 'open'],
      // The answer to the restore was lost: this may have loaded either file.
      [failed([...checked, began, reload]), 'unknown', 'loaded', 'open'],
      [failed([...checked, reload, began, reload]), 'unknown', 'loaded', 'open'],
      // PostgreSQL loaded the file that was put back. It may have held the rules, not in effect yet.
      [failed([...checked, ...restore, reload]), 'not_applied', 'loaded', 'not_applied'],
      [failed([...checked, reload, ...restore, reload]), 'not_applied', 'loaded', 'not_applied'],
      // Nothing usable.
      [failed([]), 'unknown', 'open', 'open'],
      [unproven, 'unknown', 'open', 'open'],
      [undefined, 'unknown', 'open', 'open'],
    ]
    const told = (same: boolean, shows: boolean, end: JobEnd | undefined) => {
      const state = hbaHostState(same, shows, end)
      return state !== 'applied' ? state : hbaLoaded(same, end) ? 'loaded' : 'open'
    }
    for (const [end, before, held, written] of cases) {
      const name = JSON.stringify(end)
      expect(told(true, false, end), name).toBe(before)
      expect(told(true, true, end), name).toBe(held)
      expect(told(false, true, end), name).toBe(written)
      // Someone else's file, without the rules.
      expect(told(false, false, end), name).toBe(written === 'not_applied' ? written : 'unknown')
    }
  })

  it('lets a recovered statement verify a change the host shows as loaded', () => {
    const plan = {
      parameters: [
        {
          name: 'work_mem',
          effect: 'reload',
          context: 'user',
          conflict: null,
          managed: { state: 'requested', error: false, applied: true, loaded: true },
        },
      ],
    }
    const changes = [{ name: 'work_mem', value: '9MB' }]
    const proven = reloadProven(failed(journaled), cap)
    expect(configRuns(plan, changes, { reload: true, reloadProven: proven })).toBe('shown')
    // Without the reload step the same host state decides nothing.
    const unproven = reloadProven(failed(journaled.slice(0, 3)), cap)
    expect(configRuns(plan, changes, { reload: true, reloadProven: unproven })).toBe('unknown')
  })
})

describe('a pg_hba block that would lock ExponetDB out (TC-018)', () => {
  const rule = (
    type: 'local' | 'hostssl',
    address: string | null,
    method: 'scram-sha-256' | 'peer' | 'reject',
    over: { database?: string[]; user?: string[] } = {},
  ) => ({
    type,
    database: over.database ?? ['all'],
    user: over.user ?? ['all'],
    address,
    method,
    map: null,
  })
  const network = {
    role: 'exponetdb_app',
    database: 'app',
    address: '203.0.113.7',
    method: 'scram-sha-256',
  } as const
  const socket = {
    role: 'exponetdb_node',
    database: 'postgres',
    address: 'local',
    method: 'peer',
  } as const

  it('names the access a reject-all block cuts off', () => {
    const rules = [rule('local', null, 'reject'), rule('hostssl', 'all', 'reject')]
    expect(hbaLockOut(rules, [network])).toEqual({ ...network, rule: 2 })
    expect(hbaLockOut(rules, [socket])).toEqual({ ...socket, rule: 1 })
    // Nothing is protected by an empty list; the first cut-off access is the one named.
    expect(hbaLockOut(rules, [])).toBeUndefined()
    expect(hbaLockOut(rules, [socket, network])).toMatchObject({ address: 'local' })
  })

  it('lets a block that keeps the access through', () => {
    const keep = [
      rule('local', null, 'peer'),
      rule('hostssl', '203.0.113.0/24', 'scram-sha-256', {
        database: ['app'],
        user: ['exponetdb_app'],
      }),
      rule('hostssl', 'all', 'reject'),
    ]
    expect(hbaLockOut(keep, [network, socket])).toBeUndefined()
  })

  it('takes the first rule that matches, in order', () => {
    const rejectFirst = [
      rule('hostssl', '203.0.113.0/24', 'reject'),
      rule('hostssl', 'all', 'scram-sha-256'),
    ]
    expect(hbaLockOut(rejectFirst, [network])).toMatchObject({ rule: 1 })
    const acceptFirst = [...rejectFirst].reverse()
    expect(hbaLockOut(acceptFirst, [network])).toBeUndefined()
    // A rule for another role, database or network does not apply to the access.
    const elsewhere = [
      rule('hostssl', '203.0.113.0/24', 'reject', { user: ['someone_else'] }),
      rule('hostssl', '198.51.100.0/24', 'reject'),
      rule('hostssl', 'all', 'reject', { database: ['other'] }),
    ]
    expect(hbaLockOut(elsewhere, [network])).toBeUndefined()
  })

  it('judges IPv6 networks and a method that is not the one the access needs', () => {
    const v6 = { ...network, address: '2001:db8::7' }
    expect(hbaLockOut([rule('hostssl', '2001:db8::/32', 'reject')], [v6])).toMatchObject({
      rule: 1,
    })
    expect(hbaLockOut([rule('hostssl', '2001:db9::/32', 'reject')], [v6])).toBeUndefined()
    // The socket role answered with a method that is not peer.
    expect(hbaLockOut([rule('local', null, 'scram-sha-256')], [socket])).toMatchObject({ rule: 1 })
  })

  it('leaves what it cannot judge to the agent, which refuses it after writing', () => {
    expect(hbaLockOut([rule('hostssl', 'samehost', 'reject')], [network])).toBeUndefined()
    expect(hbaLockOut([rule('hostssl', 'samenet', 'reject')], [network])).toBeUndefined()
  })

  it('reads every name but all as a literal name, as the helper writes it', () => {
    // The helper double-quotes every name but `all`, so `sameuser` and `samerole` are databases and
    // roles of those names, never the keywords. An access whose database is its role is not matched
    // by "sameuser"; a database that is called samerole is.
    const same = { ...network, role: 'app', database: 'app' }
    expect(
      hbaLockOut([rule('hostssl', 'all', 'reject', { database: ['sameuser'] })], [same]),
    ).toBeUndefined()
    expect(
      hbaLockOut([rule('hostssl', 'all', 'reject', { database: ['samerole'] })], [network]),
    ).toBeUndefined()
    expect(
      hbaLockOut(
        [rule('hostssl', 'all', 'reject', { database: ['samerole'] })],
        [{ ...network, database: 'samerole' }],
      ),
    ).toMatchObject({ rule: 1 })
  })
})
