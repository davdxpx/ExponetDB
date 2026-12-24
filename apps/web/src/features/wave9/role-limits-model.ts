import type { NodeRoleStep } from '@exponetdb/sdk/operations'
import type { ResponseOf } from '../../lib/api/client.ts'

/** The limits per role (performance.md §8): what the form of a role turns into plan steps. */
export type RoleLimits = ResponseOf<'getRoleLimits'>
export type RoleLimit = RoleLimits['roles'][number]

const IDLE = 'idle_in_transaction_session_timeout'
/** `keep` sends nothing, `reset` removes what is stored for the role. */
export const IDLE_CHOICES = ['keep', '1min', '5min', '15min', '1h', 'reset'] as const
export type IdleChoice = (typeof IDLE_CHOICES)[number]

/** The roles capability takes plain lower-case names only (`ManagedNameSchema`). */
const PLANNABLE = /^[a-z_][a-z0-9_$-]{0,62}$/

/** Whether a plan can change the role at all; the server refuses the others. */
export function changeable(role: RoleLimit): boolean {
  return role.verdict !== 'own_role' && role.verdict !== 'superuser'
}
export const plannable = (role: RoleLimit): boolean => changeable(role) && PLANNABLE.test(role.name)

/**
 * A value stored for the role in this very database wins over the one a plan stores for the role:
 * changing that one would change nothing here.
 */
export const idleFixedHere = (role: RoleLimit): boolean =>
  role.timeouts.some((limit) => limit.name === IDLE && limit.setFor === 'role_in_database')

export interface LimitForm {
  readonly limit: string
  readonly idle: IdleChoice
}

export function firstForm(role: RoleLimit): LimitForm {
  return {
    limit: role.connectionLimitProposal?.value ?? String(role.connectionLimit),
    idle: role.idleTransactionProposal === null ? 'keep' : '5min',
  }
}

/** The steps of the form, only for what differs from the role as the form was opened; `invalid` for a limit that is none. */
export function limitSteps(role: RoleLimit, form: LimitForm): readonly NodeRoleStep[] | 'invalid' {
  const text = form.limit.trim()
  const limit = Number(text)
  if (!/^(-1|[0-9]{1,6})$/.test(text) || limit > 100_000) return 'invalid'
  const nothing = {
    role: role.name,
    attributes: null,
    verifier: null,
    member: null,
    admin: null,
    inherit: null,
    set: null,
    database: null,
    setting: null,
    value: null,
  }
  const steps: NodeRoleStep[] = []
  if (limit !== role.connectionLimit) {
    steps.push({
      ...nothing,
      op: 'alter_role',
      attributes: {
        login: null,
        inherit: null,
        createdb: null,
        createrole: null,
        replication: null,
        bypassrls: null,
        connectionLimit: limit,
      },
    })
  }
  if (form.idle === 'reset') steps.push({ ...nothing, op: 'reset_role_setting', setting: IDLE })
  else if (form.idle !== 'keep') {
    steps.push({ ...nothing, op: 'set_role_setting', setting: IDLE, value: form.idle })
  }
  return steps
}
