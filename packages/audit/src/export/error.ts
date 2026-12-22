/** A checkpoint could not be written to, listed in or read from the sink. */
export class CheckpointExportError extends Error {
  override readonly name = 'CheckpointExportError'
  readonly code = 'audit_export_failed'
  /** HTTP status or file-system code; never response bodies or credentials. */
  readonly detailCode: string
  constructor(detailCode: string) {
    super('The audit checkpoint could not be exported.')
    this.detailCode = /^[A-Za-z0-9_]{1,32}$/.test(detailCode) ? detailCode : 'unknown'
  }
}
