import { BUILT_IN_ROLE_IDS } from '@exponetdb/contracts'
import type { OperationId, Operations, PlanView } from '@exponetdb/sdk'
import { checkedBody, pairs, planCommand } from '../cli/planning.ts'
import { arg, flag } from '../cli/reads.ts'
import { must } from '../cli/remote.ts'
import type { ArgSpec, CommandInput, CommandSpec, Remote, RunContext } from '../cli/types.ts'
import { UsageError } from '../cli/usage.ts'
import { header } from '../output/format.ts'
import { result } from '../output/model.ts'
import { revealCell } from '../output/text.ts'
import { oauthClient } from './access-detail.ts'
import { environmentRef, productRef, projectRef } from './registry.ts'

/**
 * Changes to who may do what, to the rules and to the notification channels, as the Web App makes
 * them: a command plans, prints what the plan changes and stops. None of them offers `--apply`: the
 * plan is read first and then applied with `plan apply`, which asks for the fresh proof in the
 * browser and waits for the approvals the server requires.
 */
const ACCESS = ['access.read', 'access.manage']
const POLICY = ['policy.manage']
const CHANNEL = ['targets.read', 'policy.manage']

const IDENTITY: ArgSpec = {
  name: 'identity',
  description: 'The identity id (idn_…), see `access identities`.',
  required: true,
}

/** Says whom an id names, before the plan: an id alone does not show a mix-up. */
async function sayWho(ctx: RunContext, remote: Remote, identityId: string): Promise<void> {
  const i = must(await remote.sdk.call('getIdentity', { params: { identityId } }))
  ctx.hint(
    `${i.id} ${i.displayName === null ? 'has no name' : `is ${revealCell(i.displayName)}`} (${i.label}, ${i.state}).`,
  )
}

const SCOPE_FLAGS = ['everywhere', 'product', 'project', 'environment', 'target'] as const

async function bindingScope(i: CommandInput, remote: Remote): Promise<Record<string, string>> {
  const given = SCOPE_FLAGS.filter((f) => i.flags[f] !== undefined && i.flags[f] !== false)
  const [kind] = given
  if (kind === undefined || given.length > 1)
    throw new UsageError(
      'Say where the role applies with exactly one of --everywhere, --product, --project, --environment or --target.',
    )
  const ref = String(i.flags[kind])
  switch (kind) {
    case 'everywhere':
      return { kind: 'global' }
    case 'product':
      return { kind, productId: await productRef(remote, ref) }
    case 'project':
      return { kind, projectId: await projectRef(remote, ref) }
    case 'environment': {
      const [product, slug, ...rest] = ref.split('/')
      if (product === undefined || slug === undefined) return { kind, environmentId: ref }
      if (rest.length > 0) throw new UsageError('--environment takes env_… or product/environment.')
      return {
        kind,
        environmentId: await environmentRef(remote, await productRef(remote, product), slug),
      }
    }
    case 'target':
      return { kind, targetId: await targetId(remote, ref) }
  }
}

async function targetId(remote: Remote, ref: string): Promise<string> {
  if (!ref.includes('/')) return ref
  return must(await remote.sdk.call('getTarget', { params: { target: ref } })).id
}

const MINUTES = { m: 1, h: 60, d: 24 * 60 } as const

/** `30m`, `4h` or `30d` as minutes. */
function minutes(value: string): number {
  const m = /^(\d{1,6})([mhd])$/.exec(value)
  if (m === null) throw new UsageError('--ends-in takes minutes, hours or days: 30m, 4h or 30d.')
  return Number(m[1]) * MINUTES[m[2] as keyof typeof MINUTES]
}

/** A parameter as JSON; a bare word is a text, so `mode=humans_only` needs no quotes. */
function parameter(value: string): unknown {
  try {
    return JSON.parse(value)
  } catch {
    if (/^[A-Za-z][A-Za-z0-9_.-]*$/.test(value)) return value
    throw new UsageError(
      `${value} is no JSON value. Quote it for your shell: 'sensitiveColumns=["public.customers.email"]'.`,
    )
  }
}

/**
 * The address and the signing secret of a webhook. Neither may stand on the command line, where the
 * shell history and the process list show it: the path of the address may hold a token.
 */
async function endpoint(ctx: RunContext, i: CommandInput) {
  if (i.flags['stdin'] === true) {
    const lines = (await ctx.io.readStdin(2048)).replace(/\r?\n$/, '').split(/\r?\n/)
    const [webhookEndpoint, secret, ...rest] = lines
    if (webhookEndpoint === undefined || secret === undefined || rest.length > 0)
      throw new UsageError('--stdin takes two lines: the endpoint, then the signing secret.')
    return { webhookEndpoint, secret }
  }
  if (ctx.global.noInput || !ctx.io.tty.stdin)
    throw new UsageError('Type the endpoint and the signing secret on a terminal, or pass --stdin.')
  const webhookEndpoint = await ctx.io.readSecret('Endpoint (https URL, not shown): ')
  const secret = await ctx.io.readSecret('Signing secret (32 to 256 characters, not shown): ')
  if ((await ctx.io.readSecret('Signing secret again: ')) !== secret)
    throw new UsageError('The two entries of the signing secret differ.')
  return { webhookEndpoint, secret }
}

/** The plan as the server stored it, with the channel's name, host and state. */
const readPlan = async (_ctx: RunContext, remote: Remote, plan: PlanView): Promise<PlanView> =>
  must(await remote.sdk.call('getPlan', { params: { planId: plan.id } }))

const STDIN_FLAG = {
  name: 'stdin',
  type: 'boolean',
  description: 'Read the endpoint and the signing secret from stdin, one line each.',
} as const

type ClientOperation = {
  [K in OperationId]: Operations[K]['response'] extends Operations['getOAuthClient']['response']
    ? K
    : never
}[OperationId]

/** A client the server fetched just now, shown whole with what comes next. */
async function fetched<Id extends ClientOperation>(
  ctx: RunContext,
  command: string,
  operation: Id,
  request: Pick<Operations[Id], 'params' | 'body'>,
) {
  const remote = await ctx.remote()
  const c = must(
    await remote.sdk.call(operation, request as never),
  ) as Operations['getOAuthClient']['response']
  return result({
    command,
    data: c,
    blocks: [
      header('oauth client', remote.context),
      ...oauthClient(c),
      ...(c.state === 'pending'
        ? [
            {
              kind: 'text',
              tone: 'warn',
              lines: ['It waits for review. A person approves it in the Web App.'],
            } as const,
          ]
        : []),
    ],
  })
}

export const accessChangeCommands: readonly CommandSpec[] = [
  planCommand({
    path: ['access', 'bind-role'],
    summary:
      'Plan to give a person or service account a role, for all databases or a part of them.',
    description:
      'Prints the roles before and after and whether production is covered. Nothing changes until `plan apply`, which asks for a confirmation in the browser.',
    group: 'access',
    args: [IDENTITY],
    flags: [
      {
        name: 'role',
        type: 'enum',
        values: BUILT_IN_ROLE_IDS,
        description: 'The role, see `access roles`.',
        required: true,
      },
      {
        name: 'everywhere',
        type: 'boolean',
        description: 'Applies to everything, production included.',
      },
      {
        name: 'product',
        type: 'string',
        placeholder: 'product',
        description: 'Applies to one product (id or slug).',
      },
      {
        name: 'project',
        type: 'string',
        placeholder: 'project',
        description: 'Applies to one project (id or product/project).',
      },
      {
        name: 'environment',
        type: 'string',
        placeholder: 'env',
        description: 'Applies to one environment (id or product/environment).',
      },
      {
        name: 'target',
        type: 'string',
        placeholder: 'target',
        description: 'Applies to one database (id or path).',
      },
      {
        name: 'ends-in',
        type: 'string',
        placeholder: 'time',
        description:
          'Access ends this long after planning: 30m, 4h or 30d (30 minutes to 365 days). Without it the role stays until removed; the owner role never ends.',
      },
      {
        name: 'incident',
        type: 'boolean',
        description:
          'Incident access: one target, viewer, operator or developer, at most 24 hours, with --reason.',
      },
      {
        name: 'reason',
        type: 'string',
        placeholder: 'text',
        description: 'Why, kept in the plan and the audit log. No personal data, no secret.',
      },
    ],
    examples: [
      'exponetdb access bind-role idn_… --role viewer --project shop/app --ends-in 30d',
      'exponetdb access bind-role idn_… --role operator --target shop/app/production --incident --ends-in 4h --reason "Slow checkout"',
    ],
    action: 'access.role_binding.create.plan',
    scopes: ACCESS,
    operation: 'planRoleBinding',
    file: false,
    apply: false,
    params: () => ({}),
    lookupBody: async (i, remote, ctx) => {
      const endsIn = flag(i, 'ends-in')
      const body = {
        identityId: arg(i, 'identity'),
        roleId: String(i.flags['role']),
        ...(endsIn === undefined ? {} : { validForMinutes: minutes(endsIn) }),
        ...(i.flags['incident'] === true ? { purpose: 'incident' } : {}),
        ...(flag(i, 'reason') === undefined ? {} : { reason: flag(i, 'reason') }),
      }
      const scope = await bindingScope(i, remote)
      await sayWho(ctx, remote, body.identityId)
      return { ...body, scope }
    },
  }),
  planCommand({
    path: ['access', 'remove-role'],
    summary: 'Plan to remove a role binding.',
    group: 'access',
    args: [
      {
        name: 'binding',
        description: 'The binding id (rlb_…), see `access bindings`.',
        required: true,
      },
    ],
    action: 'access.role_binding.delete.plan',
    scopes: ACCESS,
    operation: 'planRoleBindingRemoval',
    file: false,
    apply: false,
    params: (i) => ({ bindingId: arg(i, 'binding') }),
    afterPlan: async (ctx, remote, plan) => {
      const content = plan.change?.content
      const who =
        typeof content === 'object' && content !== null && 'identityId' in content
          ? content['identityId']
          : undefined
      if (typeof who === 'string') await sayWho(ctx, remote, who)
      return plan
    },
  }),
  planCommand({
    path: ['access', 'enable-identity'],
    summary: 'Plan to enable a disabled person or service account again.',
    group: 'access',
    args: [IDENTITY],
    action: 'access.identity.enable.plan',
    scopes: ACCESS,
    operation: 'planIdentityEnable',
    file: false,
    apply: false,
    params: (i) => ({ identityId: arg(i, 'identity') }),
    lookupBody: async (i, remote, ctx) => {
      const identity = arg(i, 'identity')
      await sayWho(ctx, remote, identity)
      const held = must(
        await remote.sdk.call('listRoleBindings', { query: { identity, state: 'active' } }),
      )
      const roles = held.items.map((b) => revealCell(b.roleId)).join(', ')
      ctx.hint(
        held.items.length === 0
          ? 'It holds no role.'
          : `Roles that count again: ${roles}${held.nextCursor === null ? '' : ' and more'}. See \`access bindings --identity ${identity}\`.`,
      )
      return {}
    },
  }),
  planCommand({
    path: ['access', 'erase-identity'],
    summary: 'Plan to erase a person or service account for good (critical: needs an approval).',
    description:
      'Name, e-mail address, sign-in factors and roles go for good; the audit log keeps the ID and a pseudonym. Look first with `access identity`, `access bindings --identity` and `access grants --identity`.',
    group: 'access',
    args: [IDENTITY],
    action: 'access.identity.erase.plan',
    scopes: ACCESS,
    operation: 'planIdentityErasure',
    file: false,
    apply: false,
    params: (i) => ({ identityId: arg(i, 'identity') }),
    lookupBody: async (i, remote, ctx) => {
      await sayWho(ctx, remote, arg(i, 'identity'))
      return {}
    },
  }),
  {
    path: ['access', 'add-oauth-client'],
    summary: 'Add a client by its metadata document: the server fetches it for review.',
    description:
      'ExponetDB fetches the Client ID Metadata Document from this exact address and records the client. Nothing else on that host is trusted.',
    group: 'access',
    args: [
      {
        name: 'url',
        description: 'The exact https address of the document, which is also the client_id.',
        required: true,
      },
    ],
    locality: 'remote',
    effect: 'mutation',
    action: 'oauth.client.register_cimd',
    scopes: ['access.manage'],
    output: 'OAuthClient',
    run: (ctx, i) =>
      fetched(ctx, 'access add-oauth-client', 'registerCimdClient', {
        params: {},
        body: checkedBody('registerCimdClient', {
          clientId: arg(i, 'url'),
        }) as Operations['registerCimdClient']['body'],
      }),
  },
  {
    path: ['access', 'refresh-oauth-client'],
    summary: 'Fetch the metadata of a client again; a changed one goes back to review.',
    group: 'access',
    args: [
      {
        name: 'client',
        description: 'The client id (cli_…), see `access oauth-clients`.',
        required: true,
      },
    ],
    locality: 'remote',
    effect: 'mutation',
    action: 'oauth.client.refresh_metadata',
    scopes: ['access.manage'],
    output: 'OAuthClient',
    run: (ctx, i) =>
      fetched(ctx, 'access refresh-oauth-client', 'refreshOAuthClientMetadata', {
        params: { oauthClientId: arg(i, 'client') },
        body: {},
      }),
  },
  planCommand({
    path: ['policy', 'change'],
    summary: 'Plan to change the setting of a rule, for the installation or one target.',
    description:
      'Only the parameters you name change; the others stay. The plan shows each value now and after. Loosening a rule needs an owner.',
    group: 'access',
    args: [{ name: 'rule', description: 'The rule id, see `policy list`.', required: true }],
    flags: [
      {
        name: 'set',
        type: 'repeat',
        placeholder: 'name=value',
        description:
          'A parameter and its new value as JSON (a bare word is a text); give it again for the next one.',
        required: true,
      },
      {
        name: 'target',
        type: 'string',
        placeholder: 'target',
        description: 'Only for this target (id or path); its own setting wins there.',
      },
    ],
    examples: [
      'exponetdb policy change data.read --set mode=humans_only',
      `exponetdb policy change data.read --target shop/app/production --set 'sensitiveColumns=["public.customers.email"]'`,
    ],
    action: 'access.policy_settings.update.plan',
    scopes: POLICY,
    operation: 'planPolicySettings',
    file: false,
    apply: false,
    params: () => ({}),
    lookupBody: async (i, remote) => {
      const given = pairs(i.flags['set'] as readonly string[] | undefined, 'set')
      const params = Object.fromEntries(given.map(([n, v]) => [n, parameter(v)]))
      if (Object.keys(params).length < given.length)
        throw new UsageError('--set names one parameter twice.')
      const target = flag(i, 'target')
      return {
        ruleId: arg(i, 'rule'),
        ...(target === undefined
          ? { scopeKind: 'installation', scopeId: 'installation' }
          : { scopeKind: 'target', scopeId: await targetId(remote, target) }),
        params,
      }
    },
  }),
  planCommand({
    path: ['notification', 'add-channel'],
    summary: 'Plan a webhook channel that tells the owners about break-glass.',
    description:
      'Asks for the endpoint and the signing secret, or reads them with --stdin: they are never taken from the command line. The server seals both; nobody can read them again.',
    group: 'access',
    args: [{ name: 'name', description: 'The name of the channel.', required: true }],
    flags: [STDIN_FLAG],
    action: 'notify.channel.create.plan',
    scopes: CHANNEL,
    operation: 'planNotificationChannel',
    file: false,
    apply: false,
    params: () => ({}),
    lookupBody: async (i, _remote, ctx) => ({
      kind: 'webhook',
      name: arg(i, 'name'),
      ...(await endpoint(ctx, i)),
    }),
    afterPlan: readPlan,
  }),
  planCommand({
    path: ['notification', 'change-channel'],
    summary: 'Plan to enable or disable a channel, or to give it a new endpoint and secret.',
    group: 'access',
    args: [
      {
        name: 'channel',
        description: 'The channel id (nch_…), see `notification channels`.',
        required: true,
      },
    ],
    flags: [
      {
        name: 'state',
        type: 'enum',
        values: ['enabled', 'disabled'],
        description: 'Whether it sends.',
      },
      {
        name: 'new-endpoint',
        type: 'boolean',
        description: 'Replace the endpoint and the signing secret (both; asked for, or --stdin).',
      },
      STDIN_FLAG,
    ],
    action: 'notify.channel.change.plan',
    scopes: CHANNEL,
    operation: 'planNotificationChannelChange',
    file: false,
    apply: false,
    params: (i) => ({ channel: arg(i, 'channel') }),
    lookupBody: async (i, remote, ctx) => {
      const state = flag(i, 'state')
      const replace = i.flags['new-endpoint'] === true
      if (state === undefined && !replace)
        throw new UsageError(
          'Say what changes: --state enabled, --state disabled or --new-endpoint.',
        )
      if (i.flags['stdin'] === true && !replace)
        throw new UsageError('--stdin goes with --new-endpoint.')
      const id = arg(i, 'channel')
      const channels = must(await remote.sdk.call('listNotificationChannels', {})).items
      const c = channels.find((one) => one.channelId === id)
      if (c !== undefined) ctx.hint(`${c.channelId} is ${revealCell(c.name)} (${c.state}).`)
      return {
        ...(state === undefined ? {} : { state }),
        ...(replace ? await endpoint(ctx, i) : {}),
      }
    },
    afterPlan: readPlan,
  }),
]
