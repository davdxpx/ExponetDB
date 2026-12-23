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

/** What an answer of these reads never covers; the same codes in every interface. */
export const DB_ACCESS_LIMITS = [
  'policy_text_not_judged',
  'code_not_read',
  'connection_rules_not_read',
  'schemas_not_covered',
  'list_incomplete',
] as const

export const DbAccessLimitSchema = z.enum(DB_ACCESS_LIMITS).meta({
  id: 'DbAccessLimit',
  description:
    'policy_text_not_judged: a policy names the rows it lets through, whether that is the right set is not known; code_not_read: what a function, a trigger or a rewrite rule does with the rights of its owner is not known; connection_rules_not_read: whether pg_hba.conf lets the role connect is not known; schemas_not_covered: the schemas outside the managed scope are not part of the answer, nor are ways that lead through them; list_incomplete: the catalog holds more than was read, so a role or a way can be missing.',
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
  asItself: DbAccessReachSchema.nullable().meta({
    description: 'null: nothing as itself.',
  }),
  bySwitching: z.array(DbAccessBySwitchSchema),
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
] as const

export const DbAccessStandoutSchema = z
  .object({
    kind: z.enum(DB_ACCESS_STANDOUTS).meta({
      description:
        'superuser: no check applies; bypass_rls: no row policy applies; replication: can copy the whole cluster; runs_server_programs, writes_server_files, reads_server_files: pg_execute_server_program, pg_write_server_files, pg_read_server_files, which lead past every check in the database; owns_tables_with_policies: has the rights of the owner of tables whose policies are not forced on the owner; writes_all_data, reads_all_data: pg_write_all_data, pg_read_all_data (row policies still apply).',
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
      description: 'What reaches past the ordinary checks, the furthest first; empty: nothing.',
    }),
    canSwitchTo: z.array(ident('Role.')),
    canGrantItself: z.array(ident('Role.')).meta({
      description:
        'Roles the role cannot take on today and may make itself a member of (ADMIN option), one step only.',
    }),
    reads: count.meta({
      description: 'Relations it may read at least one column of, switching included.',
    }),
    changes: count.meta({
      description: 'Relations it may insert into, update, delete from or empty.',
    }),
    readsPastPolicies: count.meta({
      description: 'Tables with row level security it reads without any policy holding it.',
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
    relations: z.object({ total: count, items: z.array(z.object({ ...ref, ...reaches })) }).meta({
      description:
        'The relations the role reaches, at most 2000 of them; one it does not reach is not listed.',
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
            bySwitchingTo: ident('Role.').nullable(),
          }),
        ),
      })
      .meta({
        description:
          "SECURITY DEFINER functions the role may call: each runs with its owner's rights. What it does with them is not known.",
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

const names = z.object({ total: count, names: z.array(ident('Role.')) }).meta({
  description:
    'Roles, switching included; superusers are left out here because every list would name them.',
})

export const RelationAccessSchema = z
  .object({
    ...head,
    relation: z.object({
      ...ref,
      owner: ident('Owner.'),
      rowSecurity: z.boolean(),
      forced: z.boolean().meta({ description: 'The policies hold the owner too.' }),
    }),
    roles: z
      .object({
        total: count,
        items: z.array(z.object({ role: ident('Role.'), login: z.boolean(), ...reaches })),
      })
      .meta({
        description: 'The roles that reach the relation, the furthest first, at most 500 of them.',
      }),
    views: z
      .array(
        z.object({
          ...ref,
          runsAs: z.enum(['owner', 'caller', 'copy']).meta({
            description:
              "Whose rights read this relation: owner: the view's owner; caller: the role that queries it (security_invoker); copy: a materialized view, itself or on the way, which holds a copy no policy of this relation covers.",
          }),
          rightsOf: ident('Role.')
            .nullable()
            .meta({ description: 'The role whose rights apply; null: the caller.' }),
          rows: DbAccessRowsSchema.shape.state.nullable().meta({
            description:
              'What row level security of this relation does to that role; null: caller.',
          }),
          through: z.array(z.object(ref)).meta({
            description: 'Views between this one and the relation, nearest to the relation last.',
          }),
          readers: names,
          writers: names,
        }),
      )
      .meta({
        description:
          'Views whose query names this relation, directly or through other views. Whether a query through one succeeds also depends on what else it names.',
      }),
    parents: z
      .array(z.object({ ...ref, rowSecurity: z.boolean(), readers: names, writers: names }))
      .meta({
        description:
          'Tables this one is a partition or an inheritance child of: a query of the parent reaches these rows with the privileges and policies of the parent only.',
      }),
    children: z
      .array(z.object({ ...ref, rowSecurity: z.boolean(), readers: names, writers: names }))
      .meta({
        description:
          'Partitions and inheritance children: a query that names one of them is checked by its own privileges and policies, not by those of this relation.',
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
            callers: names,
            everyRole: z.boolean().meta({ description: 'EXECUTE is granted to PUBLIC.' }),
          }),
        ),
      })
      .meta({
        description:
          'SECURITY DEFINER functions whose owner reaches this relation. Whether they touch it is not known.',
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
