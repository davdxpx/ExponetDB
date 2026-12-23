/**
 * Semantic version precedence of agent releases, as the root helper decides it
 * (`agentrelease.Newer`): the plan refuses early what the host would refuse.
 */

const VERSION =
  /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/
const NUMBER = /^[0-9]+$/

/** Decimal numbers of any length; a leading zero in a prerelease is not a valid version. */
function parse(text: string): { core: string[]; pre: string[] } | undefined {
  const m = VERSION.exec(text)
  if (m === null) {
    return undefined
  }
  const pre = m[4]?.split('.') ?? []
  return pre.some((id) => NUMBER.test(id) && id.length > 1 && id.startsWith('0'))
    ? undefined
    : { core: m.slice(1, 4), pre }
}

const compareNumbers = (a: string, b: string): number =>
  a.length === b.length ? (a < b ? -1 : a > b ? 1 : 0) : a.length - b.length

function compareIdentifiers(a: string, b: string): number {
  const [an, bn] = [NUMBER.test(a), NUMBER.test(b)]
  if (an && bn) return compareNumbers(a, b)
  if (an !== bn) return an ? -1 : 1
  return a < b ? -1 : a > b ? 1 : 0
}

/** Whether `version` is higher than `installed`; false for anything that is not a version. */
export function newerVersion(version: string, installed: string): boolean {
  const [a, b] = [parse(version), parse(installed)]
  if (a === undefined || b === undefined) {
    return false
  }
  for (const [i, n] of a.core.entries()) {
    const c = compareNumbers(n, b.core[i] ?? '0')
    if (c !== 0) return c > 0
  }
  if (a.pre.length === 0 || b.pre.length === 0) {
    return a.pre.length === 0 && b.pre.length > 0
  }
  for (const [i, id] of a.pre.entries()) {
    const other = b.pre[i]
    if (other === undefined) return true
    const c = compareIdentifiers(id, other)
    if (c !== 0) return c > 0
  }
  return false
}
