/**
 * A maintenance task's failure with a reason the task loop records (a
 * short code, never a message: `task_failed` when it is not one).
 */
export class TaskFailure extends Error {
  readonly reason: string
  /** When to run the task again; absent: the loop's own delay after a failure. */
  readonly retrySeconds: number | undefined
  constructor(reason: string, retrySeconds?: number) {
    super(reason)
    this.reason = /^[a-z][a-z0-9_]{0,63}$/.test(reason) ? reason : 'task_failed'
    this.retrySeconds = retrySeconds
  }
}
