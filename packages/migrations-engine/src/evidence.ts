import type { Queryable } from '@exponetdb/control-store'
import type { EvidenceFact, LineageFact } from '@exponetdb/policy'
import {
  type LedgerRecord,
  markerWithin,
  type RelationSize,
  readLedgerRows,
  readVerifications,
  relationSizes,
  TargetError,
  type VerificationRecord,
} from '@exponetdb/postgres'
import { cutLockName } from '@exponetdb/postgres/parser'
import {
  type Connector,
  getEnvironment,
  liveTargetOf,
  RegistryError,
  type TargetRecord,
} from '@exponetdb/registry'
import { compareWithMirror, recordedRows, recordKey } from './divergence.ts'
import { MigrationError } from './errors.ts'

/**
 * Staging evidence ([staging-production-policy.md](../../../../exponetdb-docs/04-migrations/staging-production-policy.md),
 * G6 order §33): read **live** from the configured evidence target of the
 * production target's environment, never from a mirror and never from a
 * client's statement. Per migration: the evidence target's ledger has the
 * same id with the same apply checksum, not reverted, and its latest
 * verification passed with the same verify digest. The evidence target's
 * identity marker must name it at its current generation. Anything that
 * cannot be read is `unreachable` (fail closed). There is no override:
 * a production target without an evidence environment has no evidence.
 */
export interface EvidenceInput {
  readonly migrationId: string
  readonly checksum: string
  readonly verifyDigest: string | null
}

/** One migration's evidence (wire shape: `EvidenceItem`). */
export interface EvidenceItem {
  readonly migrationId: string
  readonly status: 'present' | 'missing' | 'unverified' | 'other_verify_digest' | 'unreachable'
  readonly evidenceTargetId: string | null
  readonly verificationId: string | null
  readonly verifiedAt: string | null
  readonly generation: number | null
  readonly lineage: 'match' | 'mismatch' | 'unknown' | null
}

/** What the last drift checks left open: objects changed outside of migrations. */
export interface OpenDrift {
  readonly here: number
  /** The first five objects of `here`, the security-relevant ones first, columns last (a new table brings its own). */
  readonly objects: readonly string[]
  readonly evidence: number
}

export interface EvidenceResult {
  readonly fact: EvidenceFact
  readonly lineage: LineageFact
  readonly items: readonly EvidenceItem[]
  /**
   * When the lineage is a mismatch (maturation F-12): the migrations the evidence target had
   * applied before the plan's first migration that the target lacks, and those the target has
   * that the evidence target did not have then (each sorted, at most 32). Both empty means the
   * difference is outside the ledgers (objects changed without a migration: drift).
   */
  readonly lineageDifference?: {
    readonly missingHere: readonly string[]
    readonly onlyHere: readonly string[]
    readonly openDrift: OpenDrift
  }
  /** What the plan binds: the evidence target, its generation, the verification per migration. */
  readonly binding: {
    readonly targetId: string
    readonly generation: number
    readonly verifications: Readonly<Record<string, string>>
  } | null
  /** Why the evidence target could not be read (`fact: 'unreachable'`); never part of a plan. */
  readonly unread?: unknown
}

const RANK: Readonly<Record<EvidenceFact, number>> = {
  present: 0,
  not_required: 0,
  other_verify_digest: 1,
  unverified: 2,
  missing: 3,
  unreachable: 4,
}

function latest(verifications: readonly VerificationRecord[], migrationId: string) {
  return verifications
    .filter((v) => v.migrationId === migrationId)
    .sort((a, b) => (a.finishedAt < b.finishedAt ? 1 : a.finishedAt > b.finishedAt ? -1 : 0))[0]
}

function itemsOf(
  migrations: readonly EvidenceInput[],
  status: EvidenceItem['status'],
  evidenceTargetId: string | null,
): EvidenceItem[] {
  return migrations.map((m) => ({
    migrationId: m.migrationId,
    status,
    evidenceTargetId,
    verificationId: null,
    verifiedAt: null,
    generation: null,
    lineage: null,
  }))
}

export interface EvidenceRead {
  readonly ledger: readonly LedgerRecord[]
  readonly verifications: readonly VerificationRecord[]
  readonly generation: number
  /** The sizes of its tables, when they were asked for. */
  readonly sizes?: ReadonlyMap<string, RelationSize>
}

/** Reads the evidence target's ledger and verifications as its observer (its marker checked first). */
export async function readEvidenceTarget(
  connector: Connector,
  installationId: string,
  evidence: TargetRecord,
  purpose: string,
  options: { readonly sizes?: boolean } = {},
): Promise<EvidenceRead> {
  const opened = await connector.forTarget(evidence, 'observer', purpose)
  try {
    return await opened.session.readOnly(async (tx) => {
      const marker = await markerWithin(tx)
      if (
        marker.status !== 'present' ||
        marker.marker.installationId !== installationId ||
        marker.marker.targetId !== evidence.targetId ||
        marker.marker.generation !== evidence.generation
      ) {
        throw new MigrationError('TARGET_IDENTITY_MISMATCH')
      }
      return {
        ledger: await readLedgerRows(tx),
        verifications: await readVerifications(tx),
        generation: marker.marker.generation,
        ...(options.sizes === true ? { sizes: await relationSizes(tx) } : {}),
      }
    })
  } finally {
    await opened.session.close()
  }
}

/** The evidence target of a production target (its environment's `evidenceFrom`), if any. */
export async function evidenceTargetOf(
  q: Queryable,
  target: TargetRecord,
): Promise<TargetRecord | undefined> {
  const environment = await getEnvironment(q, target.environmentId)
  if (environment === undefined || environment.evidenceFrom === null) return undefined
  return liveTargetOf(q, target.projectId, environment.evidenceFrom)
}

/**
 * What makes the evidence target's rows evidence (VC-079): the evidence was produced by this
 * installation, not written by hand. A ledger row counts only when an operation of the evidence
 * target listed that migration, the evidence target's ledger agrees with its mirror in the Control
 * Store (which exists to catch tampering: one divergence is no evidence at all), and the
 * verification is one the Control Store mirrored. An operation id alone proves nothing. Planning
 * and the apply-time re-check use the same function.
 */
export async function evidenceTrust(
  q: Queryable,
  evidenceTargetId: string,
  read: EvidenceRead,
  migrations: readonly { readonly migrationId: string }[],
): Promise<{
  /** The evidence target's ledger disagrees with its mirror: none of its rows is evidence. */
  readonly divergent: boolean
  rowTrusted(row: LedgerRecord): boolean
  verificationTrusted(v: VerificationRecord): boolean
}> {
  const concerned = read.ledger.filter((r) =>
    migrations.some((m) => m.migrationId === r.migrationId),
  )
  const recorded = await recordedRows(q, evidenceTargetId, concerned)
  const divergent =
    (await compareWithMirror(q, evidenceTargetId, read.generation, read.ledger)) !== null
  // The mirror's own copy of what evidence reads (the checksum is compared by the divergence
  // check): a live column edited by hand disagrees with it and the row is no evidence (VC-079).
  const { rows: mirroredRows } = await q.query(
    'migrations.evidence.mirrored_rows',
    `SELECT migration_id, verify_digest, fingerprint_before, reverted_at IS NOT NULL AS reverted
       FROM migrations.ledger_mirror
      WHERE target_id = $1 AND generation = $2
        AND migration_id = ANY (ARRAY(SELECT jsonb_array_elements_text($3::jsonb)))`,
    [evidenceTargetId, read.generation, JSON.stringify(concerned.map((r) => r.migrationId))],
  )
  const mirrorOf = new Map(
    mirroredRows.map((r) => [
      r.text('migration_id'),
      {
        verifyDigest: r.textOrNull('verify_digest'),
        fingerprintBefore: r.textOrNull('fingerprint_before'),
        reverted: r.bool('reverted'),
      },
    ]),
  )
  // The mirror's verifications are immutable: the live row must be the one mirrored under its id.
  const { rows } = await q.query(
    'migrations.evidence.mirrored_verifications',
    `SELECT verification_id, migration_id, verify_digest, status FROM migrations.verification_mirror
      WHERE target_id = $1 AND generation = $2
        AND verification_id = ANY (ARRAY(SELECT jsonb_array_elements_text($3::jsonb)))`,
    [
      evidenceTargetId,
      read.generation,
      JSON.stringify(read.verifications.map((v) => v.verificationId)),
    ],
  )
  const mirroredVerifications = new Map(
    rows.map((r) => [
      r.text('verification_id'),
      {
        migrationId: r.text('migration_id'),
        verifyDigest: r.textOrNull('verify_digest'),
        status: r.text('status'),
      },
    ]),
  )
  return {
    divergent,
    rowTrusted: (row) => {
      const mirror = mirrorOf.get(row.migrationId)
      return (
        !divergent &&
        recorded.has(recordKey(row.operationId, row.migrationId)) &&
        mirror !== undefined &&
        mirror.verifyDigest === row.verifyDigest &&
        mirror.fingerprintBefore === row.fingerprintBefore &&
        mirror.reverted === (row.revertedAt !== null)
      )
    },
    verificationTrusted: (v) => {
      const mirror = mirroredVerifications.get(v.verificationId)
      return (
        mirror !== undefined &&
        mirror.migrationId === v.migrationId &&
        mirror.verifyDigest === v.verifyDigest &&
        mirror.status === v.status
      )
    },
  }
}

type EvidenceTrust = Awaited<ReturnType<typeof evidenceTrust>>

/**
 * One migration's evidence in a read of the evidence target: the same id with the same apply
 * checksum, not reverted, a trusted row, and a trusted latest verification that passed with the
 * same verify digest. Planning and the hotfix watch (E16) decide with this one function.
 */
export function evidenceOf(
  read: EvidenceRead,
  trust: EvidenceTrust,
  m: EvidenceInput,
):
  | { readonly status: 'checksum_differs'; readonly row: LedgerRecord; readonly v: undefined }
  | {
      readonly status: EvidenceItem['status']
      readonly row: LedgerRecord | undefined
      readonly v: VerificationRecord | undefined
    } {
  const row = read.ledger.find((r) => r.migrationId === m.migrationId)
  if (row !== undefined && row.checksum !== m.checksum) {
    return { row, v: undefined, status: 'checksum_differs' }
  }
  const v =
    row === undefined || row.revertedAt !== null
      ? undefined
      : latest(read.verifications, m.migrationId)
  if (row === undefined || row.revertedAt !== null || !trust.rowTrusted(row)) {
    return { row, v, status: 'missing' }
  }
  return {
    row,
    v,
    status:
      v === undefined || v.status !== 'passed' || !trust.verificationTrusted(v)
        ? 'unverified'
        : v.verifyDigest === m.verifyDigest
          ? 'present'
          : 'other_verify_digest',
  }
}

export async function collectEvidence(
  q: Queryable,
  connector: Connector,
  installationId: string,
  target: TargetRecord,
  migrations: readonly EvidenceInput[],
  fingerprintNow: string,
  /** The target's own ledger, to name a lineage difference (maturation F-12). */
  targetLedger: readonly Pick<LedgerRecord, 'migrationId' | 'revertedAt'>[] = [],
  /**
   * The evidence target's read the planner already made for the plan's order (round-2 UXT-5 N4,
   * review REV-MIG round 5 P3-1): order and evidence then come from one read.
   */
  alreadyRead?: EvidenceRead,
): Promise<EvidenceResult> {
  if (target.tier !== 'prod') {
    return { fact: 'not_required', lineage: 'not_required', items: [], binding: null }
  }
  const evidence = await evidenceTargetOf(q, target)
  if (evidence === undefined) {
    return {
      fact: 'missing',
      lineage: 'unknown',
      items: itemsOf(migrations, 'missing', null),
      binding: null,
    }
  }
  let read: EvidenceRead
  try {
    read =
      alreadyRead ??
      (await readEvidenceTarget(connector, installationId, evidence, `evidence/${target.targetId}`))
  } catch (error) {
    if (
      error instanceof TargetError ||
      error instanceof RegistryError ||
      (error instanceof MigrationError && error.code === 'TARGET_IDENTITY_MISMATCH')
    ) {
      return {
        fact: 'unreachable',
        lineage: 'unknown',
        items: itemsOf(migrations, 'unreachable', evidence.targetId),
        binding: null,
        unread: error,
      }
    }
    throw error
  }
  const trust = await evidenceTrust(q, evidence.targetId, read, migrations)
  const items: EvidenceItem[] = []
  const verifications: Record<string, string> = {}
  let fact: EvidenceFact = 'present'
  let lineage: LineageFact = 'unknown'
  for (const [i, m] of migrations.entries()) {
    const found = evidenceOf(read, trust, m)
    if (found.status === 'checksum_differs') {
      throw new MigrationError('MIGRATION_CHECKSUM_MISMATCH', {
        migrationId: m.migrationId,
        knownChecksum: found.row.checksum,
        where: { kind: 'target_ledger', targetId: evidence.targetId },
      })
    }
    const { row, v, status } = found
    const itemLineage: 'match' | 'mismatch' | 'unknown' | null =
      i === 0 && row !== undefined
        ? row.fingerprintBefore === null
          ? 'unknown'
          : row.fingerprintBefore === fingerprintNow
            ? 'match'
            : 'mismatch'
        : null
    if (i === 0) lineage = itemLineage ?? 'unknown'
    if (status === 'present' && v !== undefined) verifications[m.migrationId] = v.verificationId
    if (RANK[status] > RANK[fact]) fact = status
    items.push({
      migrationId: m.migrationId,
      status,
      evidenceTargetId: evidence.targetId,
      verificationId: v?.status === 'passed' ? v.verificationId : null,
      verifiedAt: v?.status === 'passed' ? new Date(v.finishedAt).toISOString() : null,
      generation: read.generation,
      lineage: itemLineage,
    })
  }
  const first = migrations[0]
  const firstRow =
    first === undefined
      ? undefined
      : read.ledger.find((r) => r.migrationId === first.migrationId && r.revertedAt === null)
  const lineageDifference =
    lineage === 'mismatch' && firstRow !== undefined
      ? {
          ...lineageDiff(read.ledger, firstRow, targetLedger),
          openDrift: await openDrift(q, target.targetId, evidence.targetId),
        }
      : undefined
  return {
    fact,
    lineage,
    items,
    ...(lineageDifference === undefined ? {} : { lineageDifference }),
    binding:
      fact === 'present'
        ? { targetId: evidence.targetId, generation: read.generation, verifications }
        : null,
  }
}

const LINEAGE_NAMES = 32

/** The objects are the target's own; of the evidence target only the number is told. */
async function openDrift(q: Queryable, targetId: string, evidenceId: string): Promise<OpenDrift> {
  const { rows } = await q.query(
    'migrations.evidence.open_drift',
    `SELECT count(*) FILTER (WHERE target_id = $1)::int AS here,
            count(*) FILTER (WHERE target_id = $2)::int AS evidence,
            coalesce(to_json((array_agg(details ->> 'object'
                                ORDER BY (details ->> 'securityRelevant') = 'true' DESC,
                                         (details ->> 'class') = 'column', finding_id)
              FILTER (WHERE target_id = $1 AND details ->> 'object' IS NOT NULL))[1:5])::text, '[]') AS objects
       FROM observation.findings
      WHERE target_id IN ($1, $2) AND kind = 'drift' AND state = 'open'
        -- A new partition like its siblings is told, but is no deviation (diagnostics, partitions.ts).
        AND code <> 'partition_added'`,
    [targetId, evidenceId],
  )
  const row = rows[0]
  return {
    here: row?.int('here') ?? 0,
    evidence: row?.int('evidence') ?? 0,
    objects: (JSON.parse(row?.text('objects') ?? '[]') as string[]).map((o) => cutLockName(o, 130)),
  }
}

/** What the evidence ledger had before `first` against the target's ledger (maturation F-12). */
export function lineageDiff(
  evidenceLedger: readonly Pick<LedgerRecord, 'migrationId' | 'revertedAt' | 'appliedSeq'>[],
  first: Pick<LedgerRecord, 'appliedSeq'>,
  targetLedger: readonly Pick<LedgerRecord, 'migrationId' | 'revertedAt'>[],
): { readonly missingHere: readonly string[]; readonly onlyHere: readonly string[] } {
  const before = new Set(
    evidenceLedger
      .filter((r) => r.revertedAt === null && BigInt(r.appliedSeq) < BigInt(first.appliedSeq))
      .map((r) => r.migrationId),
  )
  const here = new Set(targetLedger.filter((r) => r.revertedAt === null).map((r) => r.migrationId))
  return {
    missingHere: [...before]
      .filter((id) => !here.has(id))
      .sort()
      .slice(0, LINEAGE_NAMES),
    onlyHere: [...here]
      .filter((id) => !before.has(id))
      .sort()
      .slice(0, LINEAGE_NAMES),
  }
}
