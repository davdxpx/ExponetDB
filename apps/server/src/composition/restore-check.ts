import { createReadStream } from 'node:fs'
import { open } from 'node:fs/promises'
import { createGunzip } from 'node:zlib'
import { type ChainVerification, verifyAuditChain } from '@exponetdb/audit'
import {
  CONTROL_STORE_DATABASE,
  checkRestoredStore,
  DUMP_REPORT_FORMAT,
  type DumpProblem,
  type DumpReport,
  inspectDump,
  loadBundleSet,
  type StoreCheck,
  type StoreFinding,
} from '@exponetdb/control-store'
import { type KeyringStatus, keyringStatus, loadKeyring, openEverySecret } from '@exponetdb/secrets'
import { z } from 'zod'
import { BUILD } from '../config/build-info.ts'
import type { RestoreCheckConfig } from '../config/env.ts'

/**
 * `exponetdb control-store inspect-dump` and `check-restore`: the two halves
 * of `deploy/check-control-store-dump.sh`. The first reads the export as text
 * (is it whole, how many rows), the second reads the restored copy on a
 * throwaway server. Neither needs a running ExponetDB; neither prints a row, a
 * verifier or key material.
 */

/** `true` for a gzip file, by its first two bytes (its name says nothing). */
async function gzipped(path: string): Promise<boolean> {
  const file = await open(path, 'r')
  try {
    const { bytesRead, buffer } = await file.read(Buffer.alloc(2), 0, 2, 0)
    return bytesRead === 2 && buffer[0] === 0x1f && buffer[1] === 0x8b
  } finally {
    await file.close()
  }
}

export async function inspectDumpFile(
  path: string,
  database = CONTROL_STORE_DATABASE,
): Promise<DumpReport> {
  if (!(await gzipped(path))) {
    return inspectDump(createReadStream(path), database)
  }
  const source = createReadStream(path)
  const text = createGunzip()
  source.on('error', (error) => text.destroy(error))
  source.pipe(text)
  try {
    return await inspectDump(text, database)
  } catch (error) {
    // `Z_BUF_ERROR` (the file ends early) and `Z_DATA_ERROR` (damaged): not a whole export.
    const code: unknown = error instanceof Error ? Reflect.get(error, 'code') : undefined
    if (typeof code === 'string' && code.startsWith('Z_')) {
      const empty = await inspectDump((async function* () {})(), database)
      return { ...empty, problems: ['dump_incomplete'] }
    }
    throw error
  } finally {
    source.destroy()
  }
}

const DumpReportSchema = z.strictObject({
  format: z.literal(DUMP_REPORT_FORMAT),
  database: z.string(),
  problems: z.array(
    z.enum(['dump_incomplete', 'dump_not_complete_cluster', 'dump_without_control_store']),
  ),
  bytes: z.int(),
  tables: z.array(z.strictObject({ table: z.string(), rows: z.int() })),
  sequences: z.array(
    z.strictObject({ sequence: z.string(), lastValue: z.string(), isCalled: z.boolean() }),
  ),
  otherDatabases: z.array(z.strictObject({ database: z.string(), tables: z.int() })),
})

/** The file `inspect-dump` wrote, or `undefined` when it is anything else. */
export function parseDumpReport(text: string): DumpReport | undefined {
  try {
    return DumpReportSchema.safeParse(JSON.parse(text)).data
  } catch {
    return undefined
  }
}

/** A daily export plus two hours for its run and its copy. */
export const DEFAULT_MAX_AGE_HOURS = 26

const DUMP_PROBLEMS: Readonly<Record<DumpProblem, string>> = {
  dump_incomplete:
    'The file ends before the export does: it was cut off or damaged. Use another copy.',
  dump_not_complete_cluster:
    'This is the export of one database without roles and grants. Use the complete export (pg_dumpall).',
  dump_without_control_store: 'The export does not contain the Control Store database.',
}

export const describeDumpProblem = (problem: DumpProblem): string => DUMP_PROBLEMS[problem]

export interface CheckFinding {
  readonly code: string
  readonly message: string
  readonly details?: unknown
}

export interface RestoreCheckReport {
  readonly result: 'passed' | 'failed'
  readonly findings: readonly CheckFinding[]
  readonly image: string
  readonly store: Omit<StoreCheck, 'findings'>
  readonly auditEvents: number | null
  readonly auditLastSeq: number | null
  readonly secretVersions: number | null
  readonly keysInUse: readonly string[]
}

function describeStoreFinding(f: StoreFinding): CheckFinding {
  const { code, ...details } = f
  const say = (message: string): CheckFinding => ({ code, message, details })
  switch (f.code) {
    case 'store_not_initialized':
      return { code, message: 'The restored database holds no Control Store.' }
    case 'installation_missing':
      return { code, message: 'The restored store has no installation id.' }
    case 'migration_changed':
      return say('Migrations are recorded with another content than this image ships.')
    case 'image_older_than_dump':
      return say('A newer release wrote this export. Run the check with the image of that release.')
    case 'migration_missing':
      return { code, message: 'The ledger lacks migrations that recorded ones depend on.' }
    case 'migration_unverified':
      return say('Migrations are recorded without a passed verification.')
    case 'definition_differs':
      return say(
        `${f.count} definitions, roles or grants differ from what the recorded migrations create.`,
      )
    case 'rows_differ':
      return say(
        f.dump === null
          ? `The export has no data for the table ${f.table}.`
          : f.restored === null
            ? `The table ${f.table} of the export is missing in the restored store.`
            : `The table ${f.table} has ${f.restored} rows, the export has ${f.dump}.`,
      )
    case 'sequence_differs':
      return say(`The sequence ${f.sequence} does not stand where the export left it.`)
    case 'activity_unknown':
      return { code, message: 'Nothing in the store says from when the export is.' }
    case 'dump_too_old':
      return say(
        `The newest sign of life in the export is ${f.ageHours} hours old; at most ${f.maxAgeHours} are allowed.`,
      )
    case 'dump_from_the_future':
      return say('The export is newer than the clock of this machine: its age is unknown.')
  }
}

function auditFinding(audit: ChainVerification, checkpoint: number | null): CheckFinding[] {
  return audit.ok
    ? checkpoint === null || checkpoint <= audit.lastSeq
      ? []
      : [
          {
            code: 'audit_events_missing',
            message: `The audit chain ends at event ${audit.lastSeq}, but the store has a checkpoint of event ${checkpoint}.`,
            details: { lastSeq: audit.lastSeq, checkpointSeq: checkpoint },
          },
        ]
    : [
        {
          code: 'audit_chain_broken',
          message: `The audit chain does not verify at event ${audit.firstFailingSeq}.`,
          details: { firstFailingSeq: audit.firstFailingSeq, reason: audit.reason },
        },
      ]
}

function keyFindings(status: KeyringStatus): CheckFinding[] {
  return [
    ...status.missing.map((keyId) => ({
      code: 'key_missing',
      message: `The keyring lacks the key "${keyId}"; ${status.references.get(keyId) ?? 0} stored secrets cannot be opened without it.`,
      details: { keyId },
    })),
    ...status.mismatched.map((keyId) => ({
      code: 'key_mismatched',
      message: `The key "${keyId}" of the keyring is not the key the store was sealed with.`,
      details: { keyId },
    })),
  ]
}

const SECRETS_SHOWN = 20

/** Runs every check to its end, so one run names everything that is wrong. */
export async function checkRestore(
  config: RestoreCheckConfig,
  dump: DumpReport,
  options: { readonly maxAgeHours: number; readonly nowMs: number },
): Promise<RestoreCheckReport> {
  const keyring = await loadKeyring(config.keyringEnv)
  let audit: ChainVerification | undefined
  let checkpoint: number | null = null
  let keys: KeyringStatus | undefined
  let secrets: Awaited<ReturnType<typeof openEverySecret>> | undefined
  try {
    const { findings, ...store } = await checkRestoredStore({
      restoredUrl: config.restoredUrl,
      referenceUrl: config.referenceUrl,
      dump,
      bundles: await loadBundleSet(),
      engineVersion: BUILD.version,
      nowMs: options.nowMs,
      maxAgeHours: options.maxAgeHours,
      also: async (q) => {
        audit = await verifyAuditChain(q)
        const newest = await q.query(
          'restore_check.checkpoint',
          'SELECT max(seq) AS seq FROM audit.audit_chain_checkpoints',
        )
        checkpoint = newest.rows[0]?.intOrNull('seq') ?? null
        keys = await keyringStatus(q, keyring)
        secrets = await openEverySecret(q, keyring)
      },
    })
    const named = new Set([...(keys?.missing ?? []), ...(keys?.mismatched ?? [])])
    // A secret under a key named above needs no line of its own.
    const damaged = (secrets?.unreadable ?? []).filter(
      (s) => s.keyId === null || !named.has(s.keyId),
    )
    const all: CheckFinding[] = [
      ...dump.problems.map((code) => ({ code, message: describeDumpProblem(code) })),
      ...findings.map(describeStoreFinding),
      ...(audit === undefined ? [] : auditFinding(audit, checkpoint)),
      ...(keys === undefined ? [] : keyFindings(keys)),
      ...(damaged.length === 0
        ? []
        : [
            {
              code: 'secrets_damaged',
              message: `${damaged.length} stored secrets do not open although their key is there.`,
              details: damaged.slice(0, SECRETS_SHOWN),
            },
          ]),
    ]
    return {
      result: all.length === 0 ? 'passed' : 'failed',
      findings: all,
      image: BUILD.version,
      store,
      auditEvents: audit?.verifiedEvents ?? null,
      auditLastSeq: audit?.ok === true ? audit.lastSeq : null,
      secretVersions: secrets?.versions ?? null,
      keysInUse: [...(keys?.references.keys() ?? [])].sort(),
    }
  } finally {
    keyring.destroy()
  }
}
