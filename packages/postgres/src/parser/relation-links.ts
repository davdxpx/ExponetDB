/** What links two relations, so that a statement on one of them locks the other too. */
export interface RelationLinks {
  readonly foreignKeys: readonly {
    /** The table with the constraint, as `lockName` writes it (like every name here). */
    readonly from: string
    readonly to: string
    readonly name: string
    /** It belongs to the constraint of a partitioned table, on either side. */
    readonly inherited: boolean
    readonly columns: readonly string[]
    readonly referenced: readonly string[]
    /** The constraint or index of the referenced table it relies on. */
    readonly key: string
  }[]
  readonly partitions: readonly {
    readonly parent: string
    readonly partition: string
    readonly isDefault: boolean
  }[]
  /** Tables with INHERITS, which are no partitions. */
  readonly inheritors: readonly { readonly parent: string; readonly child: string }[]
  readonly views: ReadonlySet<string>
}
