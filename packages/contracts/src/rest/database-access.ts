import * as z from 'zod'
import {
  ObservationSourceSchema,
  TargetIdSchema,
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
