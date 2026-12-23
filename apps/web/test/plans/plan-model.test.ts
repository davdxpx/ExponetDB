import type { ApprovalReview, PlanView } from '@exponetdb/sdk/operations'
import { describe, expect, it } from 'vitest'
import {
  analysisOf,
  classificationsOf,
  confirmFactsOf,
  evidenceOf,
  filesOf,
  isOperationId,
  isPlanId,
  migrationAnalysisOf,
  planPath,
  requirementsOf,
  rulesOf,
} from '../../src/features/plans/plan-model.ts'
import { HASH, hostileItem, hostilePlan, MIGRATION, PLAN, SHY } from './support.tsx'

const plan = (over: Partial<PlanView> = {}): PlanView => ({ ...hostilePlan(), ...over }) as PlanView

describe('plan ids and paths', () => {
  it('accepts a plan id and builds its review path only from one', () => {
    expect(isPlanId(PLAN)).toBe(true)
    expect(planPath(PLAN)).toBe(`/changes/plans/${PLAN}`)
    expect(isOperationId('op_01M4S9000000000000000000AA')).toBe(true)
  })

  it('refuses anything else, so a server value never becomes a path', () => {
    for (const bad of [
      '',
      'pln_',
      'pln_x',
      `${PLAN}/../../admin`,
      `/${PLAN}`,
      `${PLAN}?x=1`,
      `${PLAN}#x`,
      'pln_01m4s9000000000000000000aa',
      'pln_81M4S9000000000000000000AA',
      'pln_01M4S9000000000000000000AU',
      `${PLAN}\n`,
      `pln_01M4S9000000000000000000A${String.fromCodePoint(0x0391)}`,
      '//evil.example/x',
      'javascript:alert(1)',
      null,
      42,
    ]) {
      expect(isPlanId(bad), String(bad)).toBe(false)
      expect(planPath(bad), String(bad)).toBeUndefined()
    }
    expect(isOperationId(`op_01M4S9000000000000000000AA${String.fromCodePoint(0x202e)}`)).toBe(
      false,
    )
  })
})

describe('the confirmation facts of a plan', () => {
  it('binds the hash, the tier (failing closed), the class and the path to type', () => {
    expect(confirmFactsOf(plan())).toEqual({
      planHash: HASH,
      tier: 'prod',
      planClass: 'high',
      targetPath: 'shop/platform/production',
    })
    const noTier = plan({ subject: { ...plan().subject, tier: null } })
    expect(confirmFactsOf(noTier).tier).toBe('prod')
    const nonprod = plan({ subject: { ...plan().subject, tier: 'nonprod' } })
    expect(confirmFactsOf(nonprod).tier).toBe('nonprod')
  })

  it('types the node id or the cluster id when the plan has no target path (REV-WEB1 P2-2)', () => {
    const node = 'nod_01M4S9000000000000000000AN'
    const cluster = 'cls_01M4S9000000000000000000AF'
    const base = plan().subject
    expect(
      confirmFactsOf(
        plan({
          kind: 'node.revoke',
          subject: { ...base, targetPath: null, clusterId: null, nodeId: node },
        }),
      ),
    ).toMatchObject({ planClass: 'high', targetPath: node })
    expect(
      confirmFactsOf(
        plan({
          kind: 'postgres.roles.apply',
          class: 'critical',
          subject: { ...base, targetPath: null, clusterId: cluster, nodeId: node },
        }),
      ),
    ).toMatchObject({
      planClass: 'critical',
      targetPath: cluster,
      effect: `postgres.roles.apply ${cluster}`,
    })
  })

  it('needs the typed path for a class it does not know and the typed effect for critical', () => {
    expect(confirmFactsOf(plan({ class: 'read' })).planClass).toBe('high')
    expect(confirmFactsOf(plan({ class: 'standard' })).planClass).toBe('standard')
    expect(confirmFactsOf(plan({ class: 'critical' }))).toMatchObject({
      planClass: 'critical',
      effect: 'migration.apply shop/platform/production',
    })
  })

  it('types the cluster, the node or the plan id when the plan has no target', () => {
    const subject = { targetId: null, targetPath: null, clusterId: null, nodeId: null, tier: null }
    expect(
      confirmFactsOf(plan({ subject: { ...subject, clusterId: 'cls_01M4S9000000000000000000AF' } }))
        .targetPath,
    ).toBe('cls_01M4S9000000000000000000AF')
    expect(
      confirmFactsOf(plan({ subject: { ...subject, nodeId: 'nod_01M4S9000000000000000000AF' } }))
        .targetPath,
    ).toBe('nod_01M4S9000000000000000000AF')
    expect(confirmFactsOf(plan({ subject })).targetPath).toBe(PLAN)
  })

  it('calls an id by what it is, never a target path', () => {
    const none = { targetId: null, targetPath: null, clusterId: null, nodeId: null, tier: null }
    const named = (subject: Partial<PlanView['subject']>) => {
      const facts = confirmFactsOf(plan({ subject: { ...none, ...subject } }))
      return [facts.subjectLabel, facts.typedName]
    }
    expect(named({ clusterId: 'cls_01M4S9000000000000000000AF' })).toEqual([
      'Cluster',
      'the cluster id',
    ])
    expect(named({ nodeId: 'nod_01M4S9000000000000000000AF' })).toEqual(['Node', 'the node id'])
    expect(named({})).toEqual(['Plan', 'the plan id'])
    expect(named({ targetPath: 'shop/web/staging' })).toEqual([undefined, undefined])
  })
})

describe('the analysis of a migration plan', () => {
  it('keeps a lock the analysis did not derive apart from one it does not know', () => {
    const migration = migrationAnalysisOf(
      { migrationId: MIGRATION, name: 'x', checksum: 'sha256:c1:x' },
      {
        statements: [
          { index: 0, line: 1, kind: 'SELECT', lock: null, coverage: 'derived' },
          { index: 1, line: 2, kind: 'ALTER TABLE' },
          { index: 2, line: 3, kind: 'ALTER TABLE', lock: { mode: 'SHARE', severity: 'low' } },
          {
            index: 3,
            line: 4,
            kind: 'CREATE INDEX',
            lock: { mode: 'SHARE', severity: 'medium', onNewTable: true },
          },
        ],
      },
    )
    expect(migration.statements?.map((s) => s.lock)).toEqual([
      'none',
      null,
      { mode: 'SHARE', severity: 'low' },
      // MIG F-12: kept, so the page can say it waits for nobody.
      { mode: 'SHARE', severity: 'medium', onNewTable: true },
    ])
    // A field the server did not send stays not known.
    expect(migration.statements?.[1]?.rewrite).toBeUndefined()
    expect(migration.statements?.[1]?.transactional).toBeNull()
    expect(migration.compatibility).toBeNull()
    expect(migration.drops).toBeNull()
    expect(migration.rollback).toBeNull()
  })

  it('says "not known" for every fact of a migration the analysis does not cover', () => {
    expect(
      migrationAnalysisOf({ migrationId: MIGRATION, name: `n${SHY}`, checksum: null }, undefined),
    ).toEqual({
      migrationId: MIGRATION,
      name: `n${SHY}`,
      compatibility: null,
      lockSeverity: null,
      statements: null,
      drops: null,
      rewrites: null,
      rollback: null,
      checksum: null,
    })
  })

  it('keeps foreign names raw for the untrusted-text renderer', () => {
    const analysis = analysisOf(plan())
    expect(analysis?.migrations?.[0]?.name).toBe(`add${SHY}notes`)
    expect(analysis?.migrations?.[0]?.drops?.[0]).toBe(`table public.acc${SHY}ounts`)
    expect(analysis?.migrations?.[0]?.compatibility).toEqual({
      declared: 'additive',
      observed: 'destructive',
      disagree: true,
    })
  })

  it('names the statement classes only when every fact behind them is known', () => {
    const analysis = analysisOf(plan())
    expect(analysis?.classifications).toEqual(['destructive', 'rewrite'])
    expect(classificationsOf(null, [])).toBeNull()
    expect(
      classificationsOf(
        { compatibility: null, lockSeverity: null, destructive: null, nontransactional: false },
        [],
      ),
    ).toBeNull()
    const unknownRewrite = migrationAnalysisOf(
      { migrationId: MIGRATION },
      { statements: [{ index: 0, line: 1, kind: 'UPDATE' }], rewriteRisk: [] },
    )
    expect(
      classificationsOf(
        { compatibility: null, lockSeverity: null, destructive: false, nontransactional: false },
        [unknownRewrite],
      ),
    ).toBeNull()
    const rewrite = migrationAnalysisOf(
      { migrationId: MIGRATION },
      { statements: [{ index: 0, line: 1, kind: 'ALTER', rewrite: 'table' }], rewriteRisk: [] },
    )
    expect(
      classificationsOf(
        { compatibility: null, lockSeverity: null, destructive: false, nontransactional: true },
        [rewrite],
      ),
    ).toEqual(['rewrite', 'non_transactional'])
  })

  it('reads the work on existing rows, and leaves it out for a plan made before', () => {
    const item = {
      statement: 2,
      relation: 'public.orders',
      work: 'index',
      bytes: 10,
      rows: null,
      extraBytes: null,
      blocks: 'writes',
    }
    const run = { appliedAt: '2026-12-22T10:00:00.000Z', durationMs: 12, bytes: null }
    const now = migrationAnalysisOf(
      { migrationId: MIGRATION },
      { rowWork: { items: [item], more: 1 }, evidenceRun: run },
    )
    expect(now.rowWork).toEqual({ items: [item], more: 1 })
    expect(now.evidenceRun).toEqual(run)
    const before = migrationAnalysisOf({ migrationId: MIGRATION }, { rewriteRisk: [] })
    expect(before).not.toHaveProperty('rowWork')
    expect(before).not.toHaveProperty('evidenceRun')
  })

  it('reads a rollback plan like an apply plan, with its strongest lock and unread sizes (MIG round 2)', () => {
    const rollback = {
      kind: 'migration.rollback',
      change: {
        content: { migrations: [{ migrationId: MIGRATION, name: 'add_notes', checksum: null }] },
        analysis: {
          migrationId: MIGRATION,
          perMigration: [
            {
              migrationId: MIGRATION,
              statements: [{ index: 0, line: 1, kind: 'DROP TABLE' }],
              destructive: ['table public.notes'],
              lockSeverity: 'critical',
              rewriteRisk: [],
              sizes: { status: 'unknown', reason: 'size_read_failed' },
            },
          ],
          summary: {
            compatibility: 'destructive',
            lockSeverity: 'critical',
            destructive: true,
            nontransactional: false,
            strongestLock: {
              migrationId: MIGRATION,
              statement: 1,
              mode: 'ACCESS EXCLUSIVE',
              severity: 'critical',
              on: 'public.notes',
              onNewTable: false,
            },
          },
        },
      },
    } as unknown as PlanView
    const analysis = analysisOf(rollback)
    expect(analysis?.overall).toMatchObject({
      destructive: true,
      strongestLock: { mode: 'ACCESS EXCLUSIVE', on: 'public.notes', onNewTable: false },
    })
    expect(analysis?.migrations?.[0]?.drops).toEqual(['table public.notes'])
    expect(analysis?.migrations?.[0]?.sizes).toEqual({ read: false, reason: 'size_read_failed' })
    // No declared safety or dependents in this plan: both read as not given.
    expect(analysis?.rollback).toEqual({ safety: null, dependents: null })
    // A plan made before sends neither: no strongest lock and no sizes fact.
    const before = analysisOf(plan())
    expect(before?.overall).not.toHaveProperty('strongestLock')
    expect(before?.migrations?.[0]).not.toHaveProperty('sizes')
  })

  it("reads a rollback plan's declared safety and dependents, and drops its agreement (R5-1, R5-2)", () => {
    const rollback = {
      kind: 'migration.rollback',
      change: {
        content: { migrations: [{ migrationId: MIGRATION, name: 'add_notes' }] },
        analysis: {
          migrationId: MIGRATION,
          safety: 'lossy',
          dependents: 1,
          perMigration: [
            {
              migrationId: MIGRATION,
              compatibility: { declared: 'destructive', observed: 'destructive' },
            },
          ],
          summary: {
            compatibility: 'destructive',
            lockSeverity: 'high',
            destructive: true,
            nontransactional: false,
          },
        },
      },
    } as unknown as PlanView
    const analysis = analysisOf(rollback)
    expect(analysis?.rollback).toEqual({ safety: 'lossy', dependents: 1 })
    expect(analysis?.migrations?.[0]?.compatibility).toMatchObject({
      disagree: null,
      agreementApplies: false,
    })
    // An apply plan has no rollback facts and keeps its agreement.
    const apply = analysisOf(plan())
    expect(apply).not.toHaveProperty('rollback')
    expect(apply?.migrations?.[0]?.compatibility).not.toHaveProperty('agreementApplies')
  })

  it('has no analysis, evidence or policy rules for a plan that is not a migration', () => {
    const access = plan({
      kind: 'access.role_binding.create' as PlanView['kind'],
      policyRules: undefined,
    })
    expect(analysisOf(access)).toBeUndefined()
    expect(evidenceOf(access)).toBeUndefined()
    expect(rulesOf(access)).toBeNull()
  })

  it('names the rules of such a plan by the ids the server gives, and claims nothing else', () => {
    const access = {
      ...plan({ kind: 'access.role_binding.create' as PlanView['kind'], policyRules: undefined }),
      confirmation: { ruleIds: ['access.approval-above'] },
    } as unknown as Parameters<typeof rulesOf>[0]
    expect(rulesOf(access)).toEqual([
      { id: 'access.approval-above', severity: null, result: null, message: null },
    ])
  })

  it('reads the evidence, the bound fingerprint and the requirements', () => {
    expect(evidenceOf(plan())).toEqual({
      evidence: 'present',
      items: [],
      breakGlass: null,
      schemaFingerprint: `sha256:fp1:${'01'.repeat(32)}`,
    })
    expect(requirementsOf(plan())).toEqual([
      {
        kind: 'approval',
        count: 1,
        permission: 'plans.approve',
        withinSeconds: null,
        newerThan: null,
        windowId: null,
        rules: null,
      },
    ])
  })
})

describe('the files the plan runs', () => {
  it('puts the statement facts on up.sql only and keeps the text as received', () => {
    const review = hostileItem().review as ApprovalReview
    const files = filesOf(review)
    expect(files.files.map((f) => f.file)).toEqual(['up.sql', 'verify.sql'])
    expect(files.files[0]?.lines.filter((l) => l.statement !== undefined)).toHaveLength(2)
    expect(files.files[1]?.lines.every((l) => l.statement === undefined)).toBe(true)
    expect(files.files[0]?.text).toBe(review.sources[0]?.text)
    expect(files.omitted).toBe(0)
    expect(files.runs).toBe(2)
  })

  it('counts the files the server did not send', () => {
    const review = hostileItem().review as ApprovalReview
    const files = filesOf({ ...review, sources: review.sources.slice(0, 1) })
    expect(files.omitted).toBe(1)
  })
})
