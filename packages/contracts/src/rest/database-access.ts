import * as z from 'zod'
import {
  ObservationSourceSchema,
  TargetIdSchema,
  TargetPathSchema,
  TargetRefSchema,
  TimestampSchema,
  untrustedText,
} from '../common.ts'

/*
 * Who may do what in a target's database
 * ([database-access.md](../../../../exponetdb-docs/03-database-model/database-access.md)):
 * what PostgreSQL's catalog grants to each role, with the way it gets there.
 * Read live as the observer: no row of a table is read, no other role is
 * taken on, and the text of a policy is never judged. Names are catalog text
 * and untrusted.
 */

const ident = (description: string) => untrustedText(63, description)
const count = z.int().min(0)

const roleNames = z
  .object({ total: count, names: z.array(ident('Role.')) })
  .meta({ description: 'Role names, at most 100 of them; total counts all.' })

/** What an answer of these reads never covers; the same codes in every interface. */
export const DB_ACCESS_LIMITS = [
  'policy_text_not_judged',
  'code_not_read',
  'connection_rules_not_read',
  'indirect_changes_not_followed',
  'indirect_reads_not_named',
  'system_catalogs_not_covered',
  'creating_not_covered',
  'other_rights_not_covered',
  'content_of_copies_not_known',
  'schemas_not_covered',
  'list_incomplete',
] as const

export const DbAccessLimitSchema = z.enum(DB_ACCESS_LIMITS).meta({
  id: 'DbAccessLimit',
  description:
    'policy_text_not_judged: a policy names the rows it lets through, whether that is the right set is not known; code_not_read: what a function, a trigger or a rewrite rule does with the rights of its owner is not known; connection_rules_not_read: whether pg_hba.conf lets the role connect is not known; indirect_changes_not_followed: a change through a view, a parent table, a partition or a table that shares a child, a foreign key that deletes or changes rows of another table, and dropping a table as the owner of its schema or of the database, are not counted as a change of that table, and its row policies may not apply; indirect_reads_not_named: a read of a table through a view, a copy, a parent table or a partition counts for the relation that is named, and the table behind it is named only when it has row level security and none of its policies applies: ask about the table to see every way to it; system_catalogs_not_covered: grants on the tables of PostgreSQL itself (pg_catalog, information_schema) are not part of the answer; creating_not_covered: whether a role may create schemas, tables or databases is not part of the answer; other_rights_not_covered: rights on functions that run with the rights of the caller (those of PostgreSQL itself included), on sequences, large objects, types, foreign servers and server settings, default privileges on anything but tables, whether a role may pass a right on (GRANT OPTION), and what is set on the role itself (ALTER ROLE) are not part of the answer; content_of_copies_not_known: which rows a materialized view still holds, also of tables its query no longer names, is not known; schemas_not_covered: the schemas outside the managed scope are not part of the answer, nor are ways that lead through them; list_incomplete: the catalog holds more than was read, so a role or a way can be missing.',
})

export const RELATION_PRIVILEGES = [
  'SELECT',
  'INSERT',
  'UPDATE',
  'DELETE',
  'TRUNCATE',
  'REFERENCES',
  'TRIGGER',
  'MAINTAIN',
] as const
export const RelationPrivilegeSchema = z
  .enum(RELATION_PRIVILEGES)
  .meta({ id: 'RelationPrivilege', description: 'MAINTAIN exists since PostgreSQL 17.' })

export const DbAccessRelationKindSchema = z.enum([
  'table',
  'partitioned_table',
  'foreign_table',
  'view',
  'materialized_view',
])

const ref = {
  schema: ident('Schema.'),
  name: ident('Relation name.'),
  kind: DbAccessRelationKindSchema,
}

/** How a privilege reaches a role. */
export const DbAccessWaySchema = z
  .object({
    kind: z.enum(['superuser', 'owner', 'grant', 'public', 'predefined_role']).meta({
      description:
        'superuser: no check applies; owner: the privileges of the owning role; grant: granted to the role or to one it is a member of; public: granted to every role (PUBLIC); predefined_role: through pg_read_all_data, pg_write_all_data or pg_maintain.',
    }),
    through: z.array(ident('Role.')).meta({
      description:
        'The memberships from the role to the one that holds the privilege, in order; empty: the role itself.',
    }),
    privileges: z.array(RelationPrivilegeSchema).meta({ description: 'On the whole relation.' }),
    columns: z
      .array(
        z.object({
          privilege: RelationPrivilegeSchema,
          names: z.array(ident('Column.')),
        }),
      )
      .meta({ description: 'Only on these columns.' }),
  })
  .meta({ id: 'DbAccessWay' })

export const DbAccessRowsSchema = z
  .object({
    state: z.enum(['not_applicable', 'off', 'bypassed', 'policies']).meta({
      description:
        'not_applicable: not a table; off: row level security is not enabled, so a privilege covers every row; bypassed: it is enabled and does not hold this role; policies: the policies below decide.',
    }),
    because: z.enum(['superuser', 'bypass_rls', 'owner']).nullable().meta({
      description: 'Why it is bypassed; owner: the table does not force its policies on its owner.',
    }),
    commands: z.array(
      z.object({
        command: z.enum(['SELECT', 'INSERT', 'UPDATE', 'DELETE']),
        policies: z.array(ident('Policy.')).meta({
          description: 'The policies that apply to the role, permissive and restrictive.',
        }),
        noRows: z.boolean().meta({
          description: 'No permissive policy applies, so the command reaches no row.',
        }),
      }),
    ),
    notHeldBack: z.array(RelationPrivilegeSchema).meta({
      description:
        'Privileges the role holds that no policy ever limits: TRUNCATE empties the table, REFERENCES can test which key values exist, TRIGGER can attach code that sees the rows others write.',
    }),
  })
  .meta({ id: 'DbAccessRows' })

/** What one role, acting as itself, may do with one relation. */
export const DbAccessReachSchema = z
  .object({
    schemaUsage: z.boolean().meta({
      description:
        'Whether the role holds USAGE on the schema; without it the privileges below cannot be used by name.',
    }),
    owner: z.boolean().meta({
      description:
        'The role has the rights of the owner: it can change the relation, its privileges and its policies whatever is listed here.',
    }),
    privileges: z.array(RelationPrivilegeSchema).meta({ description: 'On the whole relation.' }),
    columnPrivileges: z
      .array(z.object({ privilege: RelationPrivilegeSchema, names: z.array(ident('Column.')) }))
      .meta({ description: 'Held on some columns only.' }),
    ways: z.array(DbAccessWaySchema),
    rows: DbAccessRowsSchema,
  })
  .meta({ id: 'DbAccessReach' })

export const DbAccessBySwitchSchema = z
  .object({
    role: ident('The role taken on.'),
    reach: DbAccessReachSchema,
  })
  .meta({
    id: 'DbAccessBySwitch',
    description:
      'What the role may do in addition after SET ROLE to a role it is a member of; listed only when it goes beyond what the role may do as itself.',
  })

const reaches = {
  usableByName: z.boolean().meta({
    description:
      'The role holds USAGE on the schema as itself or as a role it can take on; it can combine this with a privilege that another of its roles holds.',
  }),
  asItself: DbAccessReachSchema.nullable().meta({
    description: 'null: nothing as itself.',
  }),
  bySwitching: z
    .object({ total: count, items: z.array(DbAccessBySwitchSchema) })
    .meta({ description: 'At most 20 roles; total counts all.' }),
}

/** The furthest first. */
export const DB_ACCESS_STANDOUTS = [
  'superuser',
  'runs_server_programs',
  'writes_server_files',
  'reads_server_files',
  'replication',
  'bypass_rls',
  'owns_tables_with_policies',
  'writes_all_data',
  'reads_all_data',
  'reads_query_texts',
] as const

export const DbAccessStandoutSchema = z
  .object({
    kind: z.enum(DB_ACCESS_STANDOUTS).meta({
      description:
        'superuser: no check applies; bypass_rls: no row policy applies; replication: can copy the whole cluster; runs_server_programs, writes_server_files, reads_server_files: pg_execute_server_program, pg_write_server_files, pg_read_server_files, which lead past every check in the database; owns_tables_with_policies: has the rights of the owner of tables whose policies are not forced on the owner; writes_all_data, reads_all_data: pg_write_all_data, pg_read_all_data (row policies still apply); reads_query_texts: pg_read_all_stats, which shows the statements of every role. Other predefined roles are not judged.',
    }),
    bySwitchingTo: ident('Role.')
      .nullable()
      .meta({ description: 'null: as itself; else only after SET ROLE to this role.' }),
    through: z.array(ident('Role.')),
    tables: count.nullable().meta({ description: 'owns_tables_with_policies: how many.' }),
  })
  .meta({ id: 'DbAccessStandout' })

export const DbAccessRoleSchema = z
  .object({
    name: ident('Role.'),
    login: z.boolean(),
    usedByExponetdb: z.boolean().meta({
      description:
        'ExponetDB itself logs in with this role: it holds an active credential for it on this cluster. false says only that it does not; another installation may.',
    }),
    connect: z.boolean().meta({
      description: 'The role holds CONNECT on this database, and the database allows connections.',
    }),
    standouts: z.array(DbAccessStandoutSchema).meta({
      description:
        'What reaches past the ordinary checks, the furthest first; empty: none of these kinds, which says nothing about what else the role reaches.',
    }),
    canSwitchTo: roleNames,
    canGrantItself: roleNames.meta({
      description:
        'Roles the role cannot take on today and may make itself a member of (ADMIN option), one step only.',
    }),
    canSetPasswordOf: roleNames.meta({
      description:
        'Roles it cannot take on today and whose password it may set (CREATEROLE with the ADMIN option), so that it can log in as them.',
    }),
    oneStepFromStandingOut: roleNames.meta({
      description:
        'Those of canGrantItself and canSetPasswordOf that stand out themselves, switching included: one statement away.',
    }),
    reads: count.meta({
      description: 'Relations it may read at least one column of, switching included.',
    }),
    changes: count.meta({
      description: 'Relations it may insert into, update, delete from or empty.',
    }),
    readsPastPolicies: count.meta({
      description:
        'Tables with row level security it reads directly without any policy holding it.',
    }),
    readsPastPoliciesElsewhere: count.meta({
      description:
        'Further tables with row level security of which it reads rows that no policy of the table holds back, through a view, a copy, a parent table, a partition or a table that shares a child with it.',
    }),
  })
  .meta({ id: 'DbAccessRole' })

const head = {
  targetId: TargetIdSchema,
  database: ident('Database.'),
  limits: z.array(DbAccessLimitSchema),
  schemasNotCovered: z.array(ident('Schema.')),
  source: ObservationSourceSchema,
  observedAt: TimestampSchema,
}

export const DatabaseAccessSchema = z
  .object({
    ...head,
    relations: count,
    tablesWithRowSecurity: count,
    roles: z.array(DbAccessRoleSchema).meta({
      description:
        'Every role except the ones PostgreSQL defines, those that stand out first; a predefined role shows as the way it gives a member.',
    }),
  })
  .meta({ id: 'DatabaseAccess' })

export const RoleAccessSchema = z
  .object({
    ...head,
    role: DbAccessRoleSchema,
    relations: z
      .object({
        total: count,
        items: z.array(
          z.object({
            ...ref,
            ...reaches,
            leadsPast: z
              .object({
                total: count,
                items: z.array(z.object({ schema: ident('Schema.'), name: ident('Table.') })),
              })
              .meta({
                description:
                  'Other tables with row level security whose rows this relation can show the role without any policy of that table applying; its own policies may still hold rows back. At most 20.',
              }),
          }),
        ),
      })
      .meta({
        description:
          'The relations the role reaches, at most 2000 of them, fewer when the entries are long; total counts all. One it does not reach by its own privileges is not listed.',
      }),
    functions: z
      .object({
        total: count,
        items: z.array(
          z.object({
            schema: ident('Schema.'),
            name: ident('Function.'),
            arguments: untrustedText(1024, 'Argument types.'),
            owner: ident('The role whose rights it runs with.'),
            ownerStandouts: z.array(z.enum(DB_ACCESS_STANDOUTS)),
            trigger: z.boolean().meta({
              description:
                'A trigger function: it cannot be called, but whoever holds EXECUTE can attach it to a table of its own.',
            }),
            schemaUsage: z.boolean().meta({
              description:
                'false: not callable by name; what already refers to it (a view, a default) still runs it.',
            }),
            bySwitchingTo: ident('Role.').nullable(),
          }),
        ),
      })
      .meta({
        description:
          "SECURITY DEFINER functions the role holds EXECUTE on: each runs with its owner's rights. What it does with them is not known.",
      }),
    newTables: z
      .array(
        z.object({
          createdBy: ident('The role that creates the table.'),
          schema: ident('Schema.').nullable().meta({ description: 'null: in any other schema.' }),
          privileges: z.array(RelationPrivilegeSchema),
        }),
      )
      .meta({
        description:
          'Privileges the role gets by itself on tables created from now on (ALTER DEFAULT PRIVILEGES), as itself.',
      }),
  })
  .meta({ id: 'RoleAccess' })

const names = roleNames.meta({
  description:
    'Roles, switching included, at most 100 of them; superusers are left out here because every list would name them.',
})
const relatives = z.object({
  total: count,
  items: z.array(z.object({ ...ref, rowSecurity: z.boolean(), readers: names, writers: names })),
})

export const RelationAccessSchema = z
  .object({
    ...head,
    relation: z.object({
      ...ref,
      owner: ident('Owner.'),
      schemaOwner: ident('The owner of the schema, who may drop the relation.'),
      rowSecurity: z.boolean(),
      forced: z.boolean().meta({ description: 'The policies hold the owner too.' }),
    }),
    roles: z
      .object({
        total: count,
        items: z.array(z.object({ role: ident('Role.'), login: z.boolean(), ...reaches })),
      })
      .meta({
        description:
          'The roles that reach the relation, the furthest first, at most 500 of them, fewer when the entries are long; total counts all.',
      }),
    views: z
      .object({
        total: count,
        items: z.array(
          z.object({
            ...ref,
            on: z.object(ref).meta({
              description:
                'What the view reads: this relation, or a parent, a partition or a table that shares a child with it.',
            }),
            runsAs: z.enum(['owner', 'caller', 'copy']).meta({
              description:
                'Whose rights read it: owner: the owner of the view that names it; caller: the role that queries it (security_invoker); copy: a materialized view, itself or on the way, which holds a copy no policy covers.',
            }),
            rightsOf: ident('Role.').nullable().meta({
              description:
                'The role whose rights apply; for a copy the owner of the materialized view today; null: the caller.',
            }),
            rows: DbAccessRowsSchema.shape.state.nullable().meta({
              description:
                'What row level security does to that role. null: decided by the caller, or a copy: which rows it was filled with is not known.',
            }),
            through: z.array(z.object(ref)).meta({
              description: 'Views between this one and what it reads, nearest to this one first.',
            }),
            readers: names,
            writers: names,
          }),
        ),
      })
      .meta({
        description:
          'Ways through views whose query names this relation, a parent or a partition of it, directly or through other views; a view with several ways is listed once for each. At most 100. Whether a query through one succeeds also depends on what else it names.',
      }),
    parents: relatives.meta({
      description:
        'Tables this one is a partition or an inheritance child of, at most 100: a query of the parent reaches these rows with the privileges and policies of the parent only.',
    }),
    sharesChildren: relatives.meta({
      description:
        'Tables that inherit nothing from this one but have a child in common with it, at most 100: a query of one shows the rows of that child with its own privileges and policies only.',
    }),
    children: relatives.meta({
      description:
        'Partitions and inheritance children, at most 100: a query that names one of them is checked by its own privileges and policies, not by those of this relation.',
    }),
    functions: z
      .object({
        total: count,
        items: z.array(
          z.object({
            schema: ident('Schema.'),
            name: ident('Function.'),
            arguments: untrustedText(1024, 'Argument types.'),
            owner: ident('The role whose rights it runs with.'),
            trigger: z.boolean().meta({
              description:
                'A trigger function: it cannot be called, but whoever holds EXECUTE can attach it to a table of its own.',
            }),
            callers: names.meta({ description: 'Roles that hold EXECUTE, superusers left out.' }),
            everyRole: z.boolean().meta({ description: 'EXECUTE is granted to PUBLIC.' }),
          }),
        ),
      })
      .meta({
        description:
          'SECURITY DEFINER functions whose owner reaches this relation, a parent, a partition or a view on it. Whether they touch it is not known.',
      }),
  })
  .meta({ id: 'RelationAccess' })

/*
 * Two databases side by side. Each is read like the answers above; roles,
 * relations and functions belong together by name, because nothing else is the
 * same in both. The text of a policy is compared, never shown nor judged.
 */

const ROLE_PAIRS_MAX = 50
const side = z.union([TargetIdSchema, TargetPathSchema])

export const DatabaseAccessComparisonRequestSchema = z
  .strictObject({
    left: z.strictObject({ target: side }),
    right: z.strictObject({ target: side }),
    rolePairs: z
      .array(z.strictObject({ left: z.string().min(1).max(63), right: z.string().min(1).max(63) }))
      .max(ROLE_PAIRS_MAX)
      .optional()
      .meta({
        description:
          'Roles that belong together although their names differ, for example app_staging and app_production. Each role stands in one pair at most; every other role belongs to the one of the same name.',
      }),
  })
  .meta({ id: 'DatabaseAccessComparisonRequest' })

const pair = z.object({ left: ident('Role on the left.'), right: ident('Role on the right.') })
const onOneSide = z.object({ onlyLeft: roleNames, onlyRight: roleNames })
const place = { schema: ident('Schema.'), name: ident('Name.') }
const places = z.object({ total: count, items: z.array(z.object(place)) })

export const DbAccessPastStateSchema = z
  .enum(['directly', 'elsewhere', 'held_by_policies', 'not_read'])
  .meta({
    id: 'DbAccessPastState',
    description:
      'What the policies of a table are to a role that reads. directly: it reads the table and no policy holds it; elsewhere: a view, a copy, a parent table, a partition or a table that shares a child shows it rows that no policy of the table holds back; held_by_policies: it reads the table, and the policies decide; not_read: it does not read it.',
  })

/** What a role holds, without the names that differ from table to table. */
export const DbAccessHeldSchema = z
  .object({
    schemaUsage: z.boolean(),
    owner: z.boolean(),
    privileges: z.array(RelationPrivilegeSchema),
    columnPrivileges: DbAccessReachSchema.shape.columnPrivileges,
    rows: z.object({
      state: DbAccessRowsSchema.shape.state,
      noRows: z
        .array(z.enum(['SELECT', 'INSERT', 'UPDATE', 'DELETE']))
        .meta({ description: 'Commands held for which no permissive policy applies.' }),
    }),
  })
  .meta({ id: 'DbAccessHeld' })

export const DbAccessSideSchema = z
  .object({
    usableByName: z.boolean(),
    asItself: DbAccessHeldSchema.nullable().meta({ description: 'null: nothing as itself.' }),
    bySwitching: z
      .object({
        total: count,
        items: z.array(z.object({ role: ident('The role taken on.'), held: DbAccessHeldSchema })),
      })
      .meta({
        description:
          'What it may do in addition after SET ROLE; at most 20 roles, all of them are compared.',
      }),
  })
  .meta({ id: 'DbAccessSide' })

const attributes = z.object({
  login: z.boolean(),
  connect: z.boolean(),
  createsRoles: z.boolean().meta({
    description: 'Has CREATEROLE, or takes on a role that has it.',
  }),
  standouts: z.array(DbAccessStandoutSchema),
})

const comparedDefaults = z.object({
  total: count,
  items: z.array(
    z.object({
      createdBy: ident('The role that creates the table.'),
      schema: ident('Schema.').nullable().meta({
        description: 'null: in every schema except those of `except`.',
      }),
      except: roleNames.meta({
        description: 'For every schema: the names of schemas where it is not so.',
      }),
      privileges: z
        .array(RelationPrivilegeSchema)
        .meta({ description: 'The privileges it gets on this side only.' }),
    }),
  ),
})

const relationSide = z.object({
  kind: DbAccessRelationKindSchema,
  owner: ident('Owner.'),
  schemaOwner: ident('The owner of the schema.'),
  rowSecurity: z.boolean(),
  forced: z.boolean(),
  securityInvoker: z.boolean().meta({
    description: 'A view that reads with the rights of the role that queries it.',
  }),
  parents: places.meta({
    description:
      'Tables it is a partition or an inheritance child of, at most 100: whoever may read one of them reads these rows too. One in a schema that the other side does not cover is left out.',
  }),
})

const functionSide = z.object({
  owner: ident('The role whose rights it runs with.'),
  trigger: z.boolean(),
  everyRole: z.boolean(),
  callers: names,
  withoutUsage: names.meta({
    description: 'Those of the callers without USAGE on the schema: they cannot call it by name.',
  }),
})

const comparedSide = z.object({
  targetId: TargetIdSchema,
  database: ident('Database.'),
  pgMajor: z.int().min(1),
  complete: z.boolean().meta({
    description:
      'false: the catalog holds more than was read, so what is shown as missing or different here can be only unread.',
  }),
  schemasNotCovered: z.array(ident('Schema.')),
  notCompared: count.meta({
    description:
      'Schemas, relations and functions found here only and in no list, because the other side does not cover their schema or was not read to the end.',
  }),
  tablesWithRowSecurity: count,
  observedAt: TimestampSchema,
})

/** What one side does not protect and the other does. */
const weaker = z.object({
  withoutRowSecurity: count.meta({
    description:
      'Tables of both sides with row level security off here and on there: here whoever may read one reads every row.',
  }),
  pastPolicies: count.meta({
    description:
      'Roles of both sides that read past the policies of a table here and not there, counted over tables with row level security on both sides.',
  }),
  pastPoliciesAlone: count.meta({
    description: 'Roles without a counterpart that read past the policies of a table here.',
  }),
})

export const DB_ACCESS_ROLE_DIFFERENCES = [
  'past_policies',
  'standouts',
  'login',
  'connect',
  'creates_roles',
  'can_switch_to',
  'uses_rights_of',
  'uses_rights_after_switching',
  'can_grant',
  'can_set_password_of',
  'new_tables',
] as const

export const DB_ACCESS_RELATION_DIFFERENCES = [
  'row_security',
  'forced',
  'policies',
  'security_invoker',
  'owner',
  'schema_owner',
  'kind',
  'parents',
] as const

export const DB_ACCESS_COMPARISON_LIMITS = [
  ...DB_ACCESS_LIMITS,
  'matched_by_name',
  'ways_not_compared',
  'text_not_compared',
  'policy_texts_not_read',
  'versions_differ',
] as const

export const DatabaseAccessComparisonSchema = z
  .object({
    left: comparedSide,
    right: comparedSide,
    limits: z.array(z.enum(DB_ACCESS_COMPARISON_LIMITS)).meta({
      description:
        'The limits of the two answers (DbAccessLimit), and those of the comparison. matched_by_name: a role, table or function with another name on the other side shows as missing there; ways_not_compared: what a role may do is compared, not through which grant or membership it got there, and for USAGE on a schema and EXECUTE on a function not whether it takes SET ROLE; text_not_compared: whether a view or a function of the same name has the same query, code and settings is not checked, the schema comparison does that; policy_texts_not_read: the condition of a policy that both sides have could not be read, for example because somebody else held a lock on a table it names or because it is very long, so whether it is the same is not known; versions_differ: the PostgreSQL versions differ, so MAINTAIN is left out where one side does not know it, and the text of a policy can differ only in how PostgreSQL writes it.',
    }),
    same: z.boolean().meta({
      description:
        'No difference in what was compared. The limits say what was not; false when a list was cut before it was compared, when notCompared counts anything, or with policy_texts_not_read.',
    }),
    compared: z.object({ roles: count, relations: count }).meta({
      description: 'Roles and relations that both sides have.',
    }),
    weaker: z.object({ left: weaker, right: weaker }).meta({
      description:
        'What weighs most: what one side does not protect and the other does. Zero says nothing about a table without a counterpart.',
    }),
    rolesOnOneSide: z
      .object({
        left: z.object({ total: count, items: z.array(DbAccessRoleSchema) }),
        right: z.object({ total: count, items: z.array(DbAccessRoleSchema) }),
      })
      .meta({
        description:
          'Roles without a counterpart, those that stand out first, at most 200 on each side; left out where the catalog of the other side was cut, because the counterpart can be in the rest.',
      }),
    schemasOnOneSide: z.object({ left: roleNames, right: roleNames }).meta({
      description:
        'Schemas without a counterpart, at most 100 on each side, under the same rules as relationsOnOneSide. Default privileges for one of them are not compared.',
    }),
    relationsOnOneSide: z.object({ left: places, right: places }).meta({
      description:
        'Relations without a counterpart, at most 200 on each side; one in a schema that the other side does not cover, or whose catalog was cut there, is left out.',
    }),
    roles: z
      .object({
        total: count,
        items: z.array(
          z.object({
            role: pair,
            differs: z.array(z.enum(DB_ACCESS_ROLE_DIFFERENCES)),
            left: attributes,
            right: attributes,
            pastPolicies: z
              .object({
                total: count,
                items: z.array(
                  z.object({
                    ...place,
                    left: DbAccessPastStateSchema,
                    right: DbAccessPastStateSchema,
                  }),
                ),
              })
              .meta({
                description:
                  'Tables with row level security on both sides whose rows the role reads past the policies on one side only, at most 100.',
              }),
            canSwitchTo: onOneSide.meta({
              description:
                'Roles it may take on. This and the lists below are empty where the role is a superuser on one side: it can do all of it, which its standouts say.',
            }),
            usesRightsOf: onOneSide.meta({
              description:
                'Roles whose rights it uses as itself on one side only, without SET ROLE, apart from those of canSwitchTo.',
            }),
            usesRightsAfterSwitching: onOneSide.meta({
              description:
                'Roles whose rights it can use on one side only and there only after SET ROLE to a role between them.',
            }),
            canGrant: onOneSide.meta({
              description: 'Roles it may make itself or another role a member of.',
            }),
            canSetPasswordOf: onOneSide,
            newTables: z.object({ onlyLeft: comparedDefaults, onlyRight: comparedDefaults }).meta({
              description:
                'What default privileges give it on tables that a role of both sides creates from now on, in schemas of both sides, beyond what it holds on every table there; at most 100 on each side.',
            }),
          }),
        ),
      })
      .meta({
        description:
          'Roles that differ, whatever they hold on single tables; those that read past policies on one side first, at most 200.',
      }),
    schemas: z
      .object({
        total: count,
        items: z.array(
          z.object({
            name: ident('Schema.'),
            differs: z.array(z.enum(['owner', 'usage'])),
            left: z.object({ owner: ident('Owner.') }),
            right: z.object({ owner: ident('Owner.') }),
            usage: onOneSide.meta({
              description:
                'Roles of both sides that hold USAGE on one side only, switching included.',
            }),
          }),
        ),
      })
      .meta({
        description:
          'Schemas of both sides that differ in their owner or in who holds USAGE, also those without a relation, at most 200.',
      }),
    rights: z
      .object({
        total: count,
        items: z.array(
          z.object({
            roles: z
              .object({ total: count, items: z.array(pair) })
              .meta({ description: 'Every role that differs like this, at most 100 of them.' }),
            left: DbAccessSideSchema,
            right: DbAccessSideSchema,
            onlyPolicies: z.boolean().meta({
              description:
                'The rights are the same on both sides; only the names of the policies that apply to the role differ.',
            }),
            relations: places.meta({ description: 'At most 100.' }),
          }),
        ),
      })
      .meta({
        description:
          'What a role may do on relations that both sides have, one entry for each kind of difference with all roles and relations that show it, so that one grant to PUBLIC is one entry; at most 500. A role that is a superuser on both sides is left out.',
      }),
    relations: z
      .object({
        total: count,
        items: z.array(
          z.object({
            ...place,
            differs: z.array(z.enum(DB_ACCESS_RELATION_DIFFERENCES)),
            left: relationSide,
            right: relationSide,
            policies: z.object({
              onlyLeft: z.array(ident('Policy.')),
              onlyRight: z.array(ident('Policy.')),
              changed: z.array(
                z.object({
                  name: ident('Policy.'),
                  differs: z.array(z.enum(['command', 'permissive', 'roles', 'text'])),
                }),
              ),
            }),
          }),
        ),
      })
      .meta({ description: 'Relations whose own protection differs, at most 500.' }),
    functions: z
      .object({
        total: count,
        items: z.array(
          z.object({
            ...place,
            arguments: untrustedText(1024, 'Argument types.'),
            left: functionSide.nullable(),
            right: functionSide.nullable(),
          }),
        ),
      })
      .meta({
        description:
          'SECURITY DEFINER functions that one side does not have (null: there is none of this name and these argument types that runs with the rights of its owner), or that run with the rights of another role or may be run by others, at most 200.',
      }),
    source: ObservationSourceSchema,
  })
  .meta({ id: 'DatabaseAccessComparison' })

export const RoleAccessParamsSchema = z.strictObject({
  target: TargetRefSchema,
  role: z.string().min(1).max(63),
})
export const RelationAccessParamsSchema = z.strictObject({
  target: TargetRefSchema,
  qualifiedName: z.string().min(3).max(2048),
})

export type DbAccessLimit = z.infer<typeof DbAccessLimitSchema>
export type RelationPrivilege = z.infer<typeof RelationPrivilegeSchema>
export type DbAccessWay = z.infer<typeof DbAccessWaySchema>
export type DbAccessRows = z.infer<typeof DbAccessRowsSchema>
export type DbAccessReach = z.infer<typeof DbAccessReachSchema>
export type DbAccessStandout = z.infer<typeof DbAccessStandoutSchema>
export type DbAccessRole = z.infer<typeof DbAccessRoleSchema>
export type DatabaseAccess = z.infer<typeof DatabaseAccessSchema>
export type RoleAccess = z.infer<typeof RoleAccessSchema>
export type RelationAccess = z.infer<typeof RelationAccessSchema>
export type DbAccessHeld = z.infer<typeof DbAccessHeldSchema>
export type DbAccessSide = z.infer<typeof DbAccessSideSchema>
export type DbAccessPastState = z.infer<typeof DbAccessPastStateSchema>
export type DatabaseAccessComparisonRequest = z.infer<typeof DatabaseAccessComparisonRequestSchema>
export type DatabaseAccessComparison = z.infer<typeof DatabaseAccessComparisonSchema>
