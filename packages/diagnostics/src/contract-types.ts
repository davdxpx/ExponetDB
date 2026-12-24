import type {
  ActivityHistorySchema,
  AdvisorRunSchema,
  ConnectionCancelRequestSchema,
  ConnectionTerminateRequestSchema,
  FindingSummarySchema,
  ObservationCostSchema,
  QueryStatsSchema,
  RoleLimitsSchema,
  StatementAdviceSchema,
  StatementHistorySchema,
  StorageHistorySchema,
  TableHistorySchema,
  TableStatsSchema,
} from '@exponetdb/contracts'

/**
 * The Wave 9 Part B response shapes, as the contracts' schemas output them
 * (the contracts export the schemas; these are their parsed types).
 */
export type QueryStats = ReturnType<typeof QueryStatsSchema.parse>
export type StatementAdvice = ReturnType<typeof StatementAdviceSchema.parse>
export type StatementHistory = ReturnType<typeof StatementHistorySchema.parse>
export type ActivityHistory = ReturnType<typeof ActivityHistorySchema.parse>
export type ObservationCost = ReturnType<typeof ObservationCostSchema.parse>
export type RoleLimits = ReturnType<typeof RoleLimitsSchema.parse>
export type StorageHistory = ReturnType<typeof StorageHistorySchema.parse>
export type TableHistory = ReturnType<typeof TableHistorySchema.parse>
export type TableStats = ReturnType<typeof TableStatsSchema.parse>
export type AdvisorRun = ReturnType<typeof AdvisorRunSchema.parse>
export type FindingSummary = ReturnType<typeof FindingSummarySchema.parse>
export type ConnectionCancelRequest = ReturnType<typeof ConnectionCancelRequestSchema.parse>
export type ConnectionTerminateRequest = ReturnType<typeof ConnectionTerminateRequestSchema.parse>
