/**
 * Loaded before the program (`node --import`): the wall clock of this process is off by
 * DRILL_CLOCK_SHIFT_MS, as on a host whose time synchronization broke. The monotonic clock is not
 * touched, as in the real case.
 */
const shift = Number(process.env['DRILL_CLOCK_SHIFT_MS'])
if (!Number.isFinite(shift)) throw new Error('DRILL_CLOCK_SHIFT_MS is not a number')
const RealDate = Date

globalThis.Date = class extends RealDate {
  constructor(...args) {
    if (args.length === 0) super(RealDate.now() + shift)
    else super(...args)
  }

  static now() {
    return RealDate.now() + shift
  }
}
