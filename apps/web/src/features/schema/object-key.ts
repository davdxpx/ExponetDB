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

/**
 * The kinds whose rows the row browser reads: a table or a materialized view. The server refuses
 * every read of a plain view, because a view can run code the statement does not name
 * (`READABLE_RELKINDS` of the read admission), so none is offered.
 */
export function isBrowsableKind(kind: string): boolean {
  return kind === 'table' || kind === 'materialized_view'
}
