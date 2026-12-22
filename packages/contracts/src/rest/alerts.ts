import * as z from 'zod'
import { AlertIdSchema, openEnum, TimestampSchema, untrustedText } from '../common.ts'

/**
 * Self-monitoring (2026-12; self-observability.md §8): an alert the worker's
 * self-watch opened because a part of ExponetDB or of a managed server fails
 * silently. Every alert says in words what happened (`cause`), what it means
 * (`consequence`) and what to do (`nextStep`). The words are composed by the
 * server from codes, counts, times and registered names; those names are
 * chosen by people, so a client renders the texts as data.
 */
export const ALERT_CODES = [
  'web_down',
  'gateway_down',
  'node_unreachable',
  'node_refuses_jobs',
  'node_jobs_unanswered',
  'capability_failing',
  'backup_storage_unreadable',
  'backup_storage_mismatch',
  'backup_list_stale',
  'backup_list_incomplete',
  'backup_too_old',
  'backup_storage_missing',
  'wal_archive_failing',
  'restore_drill_due',
  'node_certificate_expiring',
  'clock_skewed',
  'disk_filling',
  'database_unreachable',
  'database_replaced',
  'database_at_limit',
  'database_unwatched',
  'operations_stuck',
  'operation_needs_person',
  'maintenance_failing',
  'channel_failing',
] as const

export const InstallationAlertSchema = z
  .object({
    alertId: AlertIdSchema,
    code: openEnum(ALERT_CODES, 'What fails, as a stable code.'),
    severity: z.enum(['warning', 'critical']),
    title: untrustedText(200, 'What is wrong, in one sentence.'),
    cause: untrustedText(600, 'What ExponetDB observed.'),
    consequence: untrustedText(600, 'What does not work until it is fixed.'),
    nextStep: untrustedText(600, 'What a person does about it.'),
    openedAt: TimestampSchema,
    resolvedAt: TimestampSchema.nullable(),
  })
  .meta({ id: 'InstallationAlert' })

export type InstallationAlert = z.infer<typeof InstallationAlertSchema>
export type AlertCode = (typeof ALERT_CODES)[number]
