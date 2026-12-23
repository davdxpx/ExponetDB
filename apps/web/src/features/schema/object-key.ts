/**
 * An object as a link and the detail read name it: its kind and the parts of
 * its canonical key (`['public', 'orders']`; a function has its identity
 * arguments as the third part). Names are not route-safe, so a key travels in
 * a validated search parameter and in a request path only percent-encoded.
 */
export interface ObjectKey {
  readonly kind: string
  readonly key: readonly string[]
}
