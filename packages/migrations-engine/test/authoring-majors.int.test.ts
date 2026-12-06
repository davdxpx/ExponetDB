import type { PlanRecord } from '@exponetdb/operations'
import { serverFor } from '@exponetdb/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { migrationWorld, type World } from './world.ts'

/**
 * Review REV-MIG P1-1 on PostgreSQL 16, 17 and 18: `CREATE TABLE IF NOT EXISTS` on a table that
 * already exists never makes the later locks "on a new table"; the production plan keeps the
 * migration.lock-risk approval. An unconditional CREATE TABLE still does.
 */
const verify = (t: string) => `SELECT to_regclass('public.${t}') IS NOT NULL AS ok;\n`
const lockRisk = (p: PlanRecord) =>
  (p.body['policy'] as { rules: { id: string; result: string }[] }).rules.find(
    (r) => r.id === 'migration.lock-risk',
  )
const severity = (p: PlanRecord) =>
  (p.body['content'] as { facts: { lockSeverity: string } }).facts.lockSeverity

for (const major of [16, 17, 18] as const) {
  describe(`IF NOT EXISTS on an existing table, PostgreSQL ${major}`, () => {
    const pg = serverFor(major)
    let w: World

    beforeAll(async () => {
      w = await migrationWorld(`exdb_it_mig_ine${major}`, pg)
    }, 240_000)

    afterAll(async () => {
      await w?.close()
    })

    it('keeps the lock-risk approval on production; a plain CREATE TABLE needs none', async () => {
      const stg = await w.registerTarget('ine-stg', 'nonprod')
      const prd = await w.registerTarget('ine-prd', 'prod', 'ine-stg')
      const baseId = w.ulid()
      const base = w.bundle({
        id: baseId,
        name: 'big',
        up: 'CREATE TABLE public.big (id bigint PRIMARY KEY, c int);\nGRANT SELECT ON public.big TO PUBLIC;\n',
        verify: verify('big'),
      })
      expect(await w.apply(await w.plan(stg, { bundles: [base] }))).toMatchObject({
        state: 'succeeded',
      })
      const basePrd = await w.plan(prd, { migrationIds: [baseId] })
      // A new table with grants: nothing on it waits for anybody.
      expect(lockRisk(basePrd)?.result).not.toBe('fail')
      expect(await w.apply(basePrd)).toMatchObject({ state: 'succeeded' })

      const nextId = w.ulid()
      const next = w.bundle({
        id: nextId,
        name: 'big-again',
        up: 'CREATE TABLE IF NOT EXISTS public.big (id bigint PRIMARY KEY, c int);\nGRANT SELECT ON public.big TO PUBLIC;\nALTER TABLE public.big ADD COLUMN d int;\nCREATE INDEX big_c ON public.big (c);\n',
        verify: verify('big'),
        declared: 'potentially_breaking',
        dependsOn: [baseId],
      })
      expect(await w.apply(await w.plan(stg, { bundles: [next] }))).toMatchObject({
        state: 'succeeded',
      })
      const p = await w.plan(prd, { migrationIds: [nextId] })
      expect(['high', 'critical']).toContain(severity(p))
      expect(lockRisk(p)?.result).toBe('fail')
      expect(p.decision).not.toBe('allow')
    })

    it('keeps the lock-risk approval when a live table is renamed onto a dropped new name (REV-MIG round 3, R3-1)', async () => {
      const stg = await w.registerTarget('mv-stg', 'nonprod')
      const prd = await w.registerTarget('mv-prd', 'prod', 'mv-stg')
      const baseId = w.ulid()
      const base = w.bundle({
        id: baseId,
        name: 'old-big',
        up: 'CREATE TABLE public.old_big (id bigint PRIMARY KEY, c int);\nGRANT SELECT ON public.old_big TO PUBLIC;\n',
        verify: verify('old_big'),
      })
      expect(await w.apply(await w.plan(stg, { bundles: [base] }))).toMatchObject({
        state: 'succeeded',
      })
      expect(await w.apply(await w.plan(prd, { migrationIds: [baseId] }))).toMatchObject({
        state: 'succeeded',
      })
      const nextId = w.ulid()
      const next = w.bundle({
        id: nextId,
        name: 'big-renamed',
        up: 'CREATE TABLE public.big (id bigint, c int);\nGRANT SELECT ON public.big TO PUBLIC;\nDROP TABLE public.big;\nALTER TABLE public.old_big RENAME TO big;\nCREATE INDEX big_c ON public.big (c);\n',
        verify: verify('big'),
        declared: 'destructive',
        dependsOn: [baseId],
      })
      expect(await w.apply(await w.plan(stg, { bundles: [next] }))).toMatchObject({
        state: 'succeeded',
      })
      const p = await w.plan(prd, { migrationIds: [nextId] })
      expect(['high', 'critical']).toContain(severity(p))
      expect(lockRisk(p)?.result).toBe('fail')
      expect(p.decision).not.toBe('allow')
    })

    it('keeps the lock-risk approval when a new parent attaches a live table (REV-MIG round 4, R4-1)', async () => {
      const stg = await w.registerTarget('at-stg', 'nonprod')
      const prd = await w.registerTarget('at-prd', 'prod', 'at-stg')
      const baseId = w.ulid()
      const base = w.bundle({
        id: baseId,
        name: 'big-part',
        up: 'CREATE TABLE public.big_part (id bigint, k int NOT NULL);\nGRANT SELECT ON public.big_part TO PUBLIC;\n',
        verify: verify('big_part'),
      })
      expect(await w.apply(await w.plan(stg, { bundles: [base] }))).toMatchObject({
        state: 'succeeded',
      })
      expect(await w.apply(await w.plan(prd, { migrationIds: [baseId] }))).toMatchObject({
        state: 'succeeded',
      })
      const nextId = w.ulid()
      const next = w.bundle({
        id: nextId,
        name: 'new-parent',
        up: 'CREATE TABLE public.parted (id bigint, k int NOT NULL) PARTITION BY LIST (k);\nGRANT SELECT ON public.parted TO PUBLIC;\nALTER TABLE public.parted ATTACH PARTITION public.big_part FOR VALUES IN (1);\n',
        verify: verify('parted'),
        declared: 'potentially_breaking',
        dependsOn: [baseId],
      })
      expect(await w.apply(await w.plan(stg, { bundles: [next] }))).toMatchObject({
        state: 'succeeded',
      })
      const p = await w.plan(prd, { migrationIds: [nextId] })
      expect(['high', 'critical']).toContain(severity(p))
      expect(lockRisk(p)?.result).toBe('fail')
      expect(p.decision).not.toBe('allow')
    })

    for (const [label, form, searchPath] of [
      ['pg_temp_N', 'CREATE TABLE pg_temp_3.big (id bigint, c int);', undefined],
      [
        '"PG_TEMP" (a persistent schema)',
        'CREATE SCHEMA "PG_TEMP";\nCREATE TABLE "PG_TEMP".big (id bigint, c int);\nGRANT SELECT ON "PG_TEMP".big TO PUBLIC;',
        undefined,
      ],
      [
        'search path [pg_temp, public]',
        'CREATE TABLE big (id bigint, c int);',
        ['pg_temp', 'public'],
      ],
    ] as const) {
      it(`keeps the lock-risk approval after ${label} (REV-MIG round 3)`, async () => {
        const slug = label
          .replace(/[^a-z0-9]+/gi, '-')
          .toLowerCase()
          .replace(/^-|-$/g, '')
          .slice(0, 12)
        const stg = await w.registerTarget(`t-${slug}-s`, 'nonprod')
        const prd = await w.registerTarget(`t-${slug}-p`, 'prod', `t-${slug}-s`)
        const baseId = w.ulid()
        const base = w.bundle({
          id: baseId,
          name: 'big-live',
          up: 'CREATE TABLE public.big (id bigint PRIMARY KEY, c int);\nGRANT SELECT ON public.big TO PUBLIC;\n',
          verify: verify('big'),
        })
        expect(await w.apply(await w.plan(stg, { bundles: [base] }))).toMatchObject({
          state: 'succeeded',
        })
        expect(await w.apply(await w.plan(prd, { migrationIds: [baseId] }))).toMatchObject({
          state: 'succeeded',
        })
        const nextId = w.ulid()
        const next = w.bundle({
          id: nextId,
          name: 'big-temp-form',
          up: `${form}\nALTER TABLE public.big ADD COLUMN d int;\nCREATE INDEX big_c ON public.big (c);\n`,
          verify: verify('big'),
          declared: 'potentially_breaking',
          dependsOn: [baseId],
          ...(searchPath === undefined ? {} : { searchPath }),
        })
        // Staging may refuse the form at apply (pg_temp_N is another session's schema: 3F000,
        // nothing applied); either way the production plan's lock facts must keep the approval.
        const stagingPlan = await w.plan(stg, { bundles: [next] })
        if (searchPath !== undefined) {
          // pg_temp in the search path is refused by the lint on every tier.
          expect(stagingPlan.decision, label).toBe('deny')
        } else {
          const onStaging = await w.apply(stagingPlan)
          expect(['succeeded', 'failed'], label).toContain(onStaging.state)
          expect(onStaging.applyOutcome, label).not.toBe('partially_applied')
        }
        const plan = await w.plan(prd, { migrationIds: [nextId] })
        expect(['high', 'critical'], label).toContain(severity(plan))
        expect(lockRisk(plan)?.result, label).toBe('fail')
        expect(plan.decision, label).not.toBe('allow')
      })
    }

    it('keeps the lock-risk approval after a temporary table of the same name (REV-MIG round 2, P1-1b)', async () => {
      const stg = await w.registerTarget('tmp-stg', 'nonprod')
      const prd = await w.registerTarget('tmp-prd', 'prod', 'tmp-stg')
      const baseId = w.ulid()
      const base = w.bundle({
        id: baseId,
        name: 'big-live',
        up: 'CREATE TABLE public.big (id bigint PRIMARY KEY, c int);\nGRANT SELECT ON public.big TO PUBLIC;\n',
        verify: verify('big'),
      })
      expect(await w.apply(await w.plan(stg, { bundles: [base] }))).toMatchObject({
        state: 'succeeded',
      })
      expect(await w.apply(await w.plan(prd, { migrationIds: [baseId] }))).toMatchObject({
        state: 'succeeded',
      })
      const nextId = w.ulid()
      const next = w.bundle({
        id: nextId,
        name: 'big-temp',
        up: 'CREATE TEMP TABLE big (id bigint, c int);\nALTER TABLE public.big ADD COLUMN d int;\nCREATE INDEX big_c ON public.big (c);\n',
        verify: verify('big'),
        declared: 'potentially_breaking',
        dependsOn: [baseId],
      })
      // The temporary table works on staging (no expectation on public.big from it).
      expect(await w.apply(await w.plan(stg, { bundles: [next] }))).toMatchObject({
        state: 'succeeded',
      })
      const p = await w.plan(prd, { migrationIds: [nextId] })
      expect(['high', 'critical']).toContain(severity(p))
      expect(lockRisk(p)?.result).toBe('fail')
      expect(p.decision).not.toBe('allow')
    })
  })
}
