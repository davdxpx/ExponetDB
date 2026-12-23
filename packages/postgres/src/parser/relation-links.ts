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
    /** Absent: nothing here says whether another foreign key can take it over. */
    readonly takenOver?: {
      readonly valid: boolean
      /** It references the primary key. */
      readonly primary: boolean
      /** `column=referenced column`. */
      readonly pairs: readonly string[]
      /** Match type, ON UPDATE, ON DELETE, deferrable, initially deferred: `saaff`. */
      readonly rule: string
    }
  }[]
  readonly partitions: readonly {
    readonly parent: string
    readonly partition: string
    readonly isDefault: boolean
  }[]
  /** Tables with INHERITS, which are no partitions. */
  readonly inheritors: readonly { readonly parent: string; readonly child: string }[]
  readonly views: ReadonlySet<string>
  /** Domains with a constraint, also through their base type. */
  readonly checkedDomains: ReadonlySet<string>
  /** Domains made from another domain. */
  readonly derivedDomains: readonly { readonly domain: string; readonly base: string }[]
  /** Columns (`schema.table.column`) of a row type: `CHECK (… IS NOT NULL)` proves nothing there. */
  readonly rowColumns: ReadonlySet<string>
  /** The types of the target outside `pg_catalog`, without arrays and the row types of tables. */
  readonly types: ReadonlyMap<string, 'plain' | 'row' | 'domain'>
  /** Domains with a volatile default. */
  readonly computedDomains: ReadonlySet<string>
}

/** The types of `pg_catalog` a column can have (PostgreSQL 16 to 18): no domain, no row type. */
export const BUILT_IN_TYPES: ReadonlySet<string> = new Set(
  `aclitem bit bool box bpchar bytea char cid cidr circle date datemultirange daterange
  float4 float8 gtsvector inet int2 int2vector int4 int4multirange int4range int8
  int8multirange int8range interval json jsonb jsonpath line lseg macaddr macaddr8 money
  name numeric nummultirange numrange oid oidvector path pg_lsn pg_node_tree pg_snapshot
  point polygon refcursor regclass regcollation regconfig regdictionary regnamespace regoper
  regoperator regproc regprocedure regrole regtype text tid time timestamp timestamptz
  timetz tsmultirange tsquery tsrange tstzmultirange tstzrange tsvector txid_snapshot uuid
  varbit varchar xid xid8 xml`.split(/\s+/),
)
