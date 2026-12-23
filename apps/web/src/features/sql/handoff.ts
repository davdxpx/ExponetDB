/**
 * Text one page hands to the SQL page without an address. A `?sql=` link is
 * for text without values (a table name, a definition); the row browser's
 * statement holds the filter values a person typed, which can be values of
 * rows, and an address stays in the browser's history and in copied links.
 *
 * One text waits at a time, in memory only. It is bound to the person and the
 * target it was offered for, and the next SQL page that opens takes it away
 * whether it fits or not, so it can neither appear later nor for anybody else.
 * From then on it is the text of a tab, kept in this browser like that of every
 * SQL tab until the tab is closed or the person signs out.
 */
export interface OfferedSql {
  readonly identityId: string
  /** `<product>/<project>/<environment>`. */
  readonly path: string
  readonly sql: string
}

let waiting: OfferedSql | undefined

export function offerSqlText(offer: OfferedSql): void {
  waiting = offer
}

/** The text offered to this person for this target, once; anything else that waits is dropped. */
export function takeSqlText(identityId: string, path: string): string | undefined {
  const offer = waiting
  waiting = undefined
  return offer?.identityId === identityId && offer.path === path ? offer.sql : undefined
}
