const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/** A ULID: 48 bits of milliseconds, 80 random bits (migration-bundles.md §1). */
export function newUlid(
  now: number = Date.now(),
  random: (n: number) => Uint8Array = (n) => crypto.getRandomValues(new Uint8Array(n)),
): string {
  let time = ''
  let rest = Math.max(0, Math.trunc(now))
  for (let i = 0; i < 10; i += 1) {
    time = `${CROCKFORD[rest % 32]}${time}`
    rest = Math.floor(rest / 32)
  }
  const bytes = random(16)
  let tail = ''
  for (let i = 0; i < 16; i += 1) tail += CROCKFORD[(bytes[i] ?? 0) % 32]
  return `${time}${tail}`
}
