import type {
  Notification,
  NotificationChannelList,
  PolicyRule,
  PolicySettings,
} from '@exponetdb/sdk'
import { EXIT } from '../cli/exit.ts'
import { arg, fieldListCommand, flag, showCommand } from '../cli/reads.ts'
import { must } from '../cli/remote.ts'
import type { CommandSpec } from '../cli/types.ts'
import { ago, header, seconds, wholeFacts } from '../output/format.ts'
import { type Block, result, type Tone } from '../output/model.ts'
import { reveal, revealCell } from '../output/text.ts'

/**
 * The rules ExponetDB applies to changes and the notifications it sends, as the Web App's Settings
 * pages Policies and Notifications show them.
 */
const text = (tone: Tone, ...lines: string[]): Block => ({ kind: 'text', tone, lines })

const EFFECT: Readonly<Record<PolicyRule['severity'], string>> = {
  deny: 'refuses',
  require: 'requires',
  warn: 'warns',
}

type Setting = PolicyRule['settings'][number]
type Params = PolicyRule['defaults']

/** The latest revision of every scope, the installation first. */
function latest(rule: PolicyRule): Setting[] {
  const found = new Map<string, Setting>()
  for (const s of rule.settings) {
    const key = `${s.scopeKind}:${s.scopeId}`
    if (s.revision > (found.get(key)?.revision ?? 0)) found.set(key, s)
  }
  const place = (s: Setting) =>
    s.scopeKind === 'installation' ? '' : `${s.scopeKind}:${s.scopeId}`
  return [...found.values()].sort((a, b) => (place(a) < place(b) ? -1 : 1))
}

const ofInstallation = (rule: PolicyRule): Setting | undefined =>
  latest(rule).find((s) => s.scopeKind === 'installation')

/** One line for each parameter, whole: a list of masked columns must not be cut. */
function parameters(params: Params, none: string): string[] {
  const names = Object.keys(params).sort()
  if (names.length === 0) return [`  ${none}`]
  return names.map((n) => `  ${n}: ${reveal(JSON.stringify(params[n])).lines.join(' ')}`)
}

function approvals(a: NonNullable<PolicySettings['approvals']>): Block[] {
  const self = a.selfApproval
  const source = (s: 'default' | 'setting', revision: number | null) =>
    s === 'default' ? 'default' : `set${revision === null ? '' : `, revision ${revision}`}`
  // The server names every rule that requires something, also a backup or a fresh proof.
  const asking = a.requirements.filter((r) => r.approvals > 0 || r.targetOverrides > 0)
  return [
    text('info', 'Approvals'),
    wholeFacts([
      [
        'Who may approve',
        `people with one of the roles ${a.approvers.roles.join(', ')}; agents and service accounts never`,
      ],
      [
        'Approving your own plan',
        `${
          self.allowed
            ? `allowed, with an explicit acknowledgement; a critical plan then waits ${seconds(self.criticalCoolingSeconds)} and needs a fresh confirmation at apply`
            : 'not allowed: another person must approve'
        } (${source(self.source, self.revision)})`,
      ],
      ...(asking.length === 0
        ? [['Changes that need one', 'no rule asks for an approval at the installation'] as const]
        : asking.map(
            (r) =>
              [
                r.approvals === 0 ? 'Needs none' : `Needs ${r.approvals}`,
                `${r.ruleId}: ${r.description} (${source(r.source, null)}${r.targetOverrides === 0 ? '' : `; ${targets(r.targetOverrides)}`})`,
              ] as const,
          )),
      [
        'Who may change this',
        `holders of ${a.changeBy.tighten} may make it stricter, only an owner may loosen it`,
      ],
    ]),
  ]
}

const targets = (n: number): string => `${n} target${n === 1 ? '' : 's'} with an own setting`

function policies(p: PolicySettings): Block[] {
  return [
    {
      kind: 'table',
      columns: [{ title: 'RULE' }, { title: 'EFFECT' }, { title: 'SETTING' }],
      rows: p.rules.map((r) => {
        const changed = latest(r)
        const others = changed.filter((s) => s.scopeKind !== 'installation').length
        const here = changed.length > others ? 'changed' : 'default'
        return [
          r.id,
          EFFECT[r.severity],
          others === 0 ? here : `${here}, ${others} narrower setting${others === 1 ? '' : 's'}`,
        ]
      }),
      empty: 'The server listed no rules.',
    },
    ...(p.approvals === undefined ? [] : approvals(p.approvals)),
  ]
}

const EVERYBODY = 'people and agents'
/** Who reads rows under each mode of `data.read`: on production, then elsewhere. */
const READERS: Readonly<Record<string, readonly [prod: string, nonprod: string]>> = {
  by_tier: ['people only', EVERYBODY],
  enabled: [EVERYBODY, EVERYBODY],
  agents_restricted: ['people; agents only granted columns', 'people; agents only granted columns'],
  humans_only: ['people only', 'people only'],
  disabled: ['nobody', 'nobody'],
}

function readers(mode: unknown): string[] {
  const who = typeof mode === 'string' && Object.hasOwn(READERS, mode) ? READERS[mode] : undefined
  return who === undefined
    ? []
    : [`  Who reads rows on production: ${who[0]}; on non-production: ${who[1]}.`]
}

function policy(r: PolicyRule): Block[] {
  const installation = ofInstallation(r)
  const effective: Params = { ...r.defaults, ...installation?.params }
  const own = latest(r).filter((s) => s !== installation)
  return [
    {
      kind: 'status',
      word: EFFECT[r.severity],
      tone: 'info',
      text: `${r.id}, version ${r.version}`,
    },
    text('info', r.description, `Applies to: ${r.appliesTo.join(', ')}`),
    text(
      'info',
      installation === undefined
        ? 'In effect for the installation (the defaults):'
        : `In effect for the installation (revision ${installation.revision} of ${installation.createdAt}):`,
      ...parameters(effective, 'no parameters'),
      ...(r.id === 'data.read' ? readers(effective['mode']) : []),
    ),
    ...(installation === undefined
      ? []
      : [text('muted', 'Defaults:', ...parameters(r.defaults, 'no parameters'))]),
    ...own.map((s) =>
      text(
        'info',
        `Set for ${s.scopeKind} ${s.scopeId} (revision ${s.revision} of ${s.createdAt}); what is not named comes from the next wider setting:`,
        ...parameters(s.params, 'nothing'),
        ...(r.id === 'data.read' ? readers(s.params['mode']) : []),
      ),
    ),
    ...(own.length === 0
      ? []
      : [
          text(
            'muted',
            'Rules about people and access are decided without a database: they use the setting',
            'of the installation only.',
          ),
        ]),
  ]
}

/** What a notification says, in the words of the Web App. */
function sentence(n: Notification): string {
  const s = n.subject
  const target = s.targetPath ?? s.targetId ?? 'an unnamed target'
  switch (n.kind) {
    case 'breakglass.activated': {
      const by =
        s.activatedBy === null ? 'not named' : (s.activatedBy.label ?? s.activatedBy.identityId)
      return `Break-glass was activated on ${target}${s.expiresAt === null ? '' : ` until ${s.expiresAt}`}. Activated by: ${revealCell(by)}.${s.riskTier === null ? '' : ` Risk tier: ${s.riskTier}.`}`
    }
    case 'breakglass.escalated':
      return `Nobody acknowledged the break-glass activation on ${target} yet. It was escalated to every owner and admin.`
    case 'breakglass.revoked':
      return `A break-glass grant on ${target} was revoked.`
    case 'breakglass.review_due':
      return `A break-glass grant on ${target} ended and waits for its review.`
    case 'breakglass.review_overdue':
      return `The review of a break-glass grant on ${target} is overdue.`
    case 'notification.delivery_abandoned':
      return 'An external break-glass notification could not be delivered for 72 hours and was given up.'
  }
}

function notification(n: Notification, now: number): Block[] {
  const open = n.acknowledgedAt === null
  return [
    {
      kind: 'status',
      word: open ? 'not acknowledged' : 'acknowledged',
      tone: open ? 'warn' : 'ok',
      text: `${n.notificationId}, ${ago(n.createdAt, now)}`,
    },
    text(
      'info',
      `  ${sentence(n)}`,
      ...(n.subject.grantId === null ? [] : [`  Grant: ${n.subject.grantId}`]),
    ),
  ]
}

function channels(l: NotificationChannelList, now: number): Block[] {
  const elsewhere = l.enabledExternal - l.items.filter((c) => c.state === 'enabled').length
  return [
    ...l.items.flatMap((c): Block[] => [
      {
        kind: 'status',
        word: c.state,
        tone: c.state === 'enabled' ? 'ok' : 'muted',
        text: `${revealCell(c.name)} (${c.kind})`,
      },
      wholeFacts([
        ['Host', c.endpointHost],
        [
          'Last delivery',
          c.lastDelivery === null
            ? 'none yet'
            : `${c.lastDelivery.status}${c.lastDelivery.errorCode === null ? '' : ` (${c.lastDelivery.errorCode})`}, ${ago(c.lastDelivery.at, now)}`,
        ],
        ['Channel', `${c.channelId}, revision ${c.revision}`],
      ]),
    ]),
    l.enabledExternal === 0
      ? text(
          'warn',
          'No external channel is enabled. Break-glass is then refused or, where the rule',
          'breakglass.notification-minimum allows it and the person acknowledges it, runs in',
          'degraded mode: only the notification inside ExponetDB tells the owners, with',
          'shorter limits.',
        )
      : text(
          'info',
          `${l.enabledExternal} enabled${elsewhere > 0 ? `, ${elsewhere} of them set in the configuration of the server and not listed here` : ''}`,
        ),
  ]
}

const MANAGE = ['policy.manage']
const READ = ['access.read']

export const settingsCommands: readonly CommandSpec[] = [
  showCommand({
    path: ['policy', 'list'],
    summary: 'The rules for changes: what each refuses, requires or warns about, and who approves.',
    group: 'access',
    action: 'policy_settings.get',
    scopes: READ,
    output: 'PolicySettings',
    title: 'policies',
    operation: 'getPolicySettings',
    params: () => ({}),
    view: policies,
    next: () => ['exponetdb policy show <rule>'],
  }),
  {
    path: ['policy', 'show'],
    summary: 'One rule: its defaults, what is in effect and which targets have their own setting.',
    group: 'access',
    args: [{ name: 'rule', description: 'The rule id, e.g. data.read.', required: true }],
    locality: 'remote',
    effect: 'read',
    action: 'policy_settings.get',
    scopes: READ,
    output: 'PolicyRule',
    async run(ctx, input) {
      const remote = await ctx.remote()
      const id = arg(input, 'rule')
      const settings = must(await remote.sdk.call('getPolicySettings', {}))
      const rule = settings.rules.find((r) => r.id === id)
      if (rule === undefined) {
        return result({
          command: 'policy show',
          status: 'error',
          exitCode: EXIT.failure,
          error: { code: 'NOT_FOUND', message: `The server has no rule ${id}.` },
          next: ['exponetdb policy list'],
        })
      }
      return result({
        command: 'policy show',
        data: rule,
        blocks: [header('policy', remote.context), ...policy(rule)],
      })
    },
  },
  fieldListCommand({
    path: ['notification', 'list'],
    summary: 'Your notifications inside ExponetDB about break-glass, by default the open ones.',
    group: 'access',
    flags: [
      {
        name: 'state',
        type: 'enum',
        values: ['unacknowledged', 'all'],
        description: 'unacknowledged (the default), or all.',
      },
    ],
    action: 'me.notifications.list',
    scopes: MANAGE,
    output: 'NotificationList',
    title: 'notifications',
    operation: 'listMyNotifications',
    field: 'items',
    noun: 'notification',
    query: (i) => (flag(i, 'state') === undefined ? {} : { state: flag(i, 'state') }),
    facts: (first) => [
      text(first.unacknowledged > 0 ? 'warn' : 'muted', `${first.unacknowledged} not acknowledged`),
    ],
    detail: notification,
    empty: 'No notifications match.',
  }),
  {
    path: ['notification', 'acknowledge'],
    summary: 'Acknowledge one of your notifications: its banner ends for you.',
    description:
      'For a break-glass activation of another person it also stops the escalation to every owner and admin.',
    group: 'access',
    args: [{ name: 'notification', description: 'The notification id.', required: true }],
    locality: 'remote',
    effect: 'mutation',
    action: 'me.notifications.acknowledge',
    scopes: MANAGE,
    output: 'Notification',
    async run(ctx, input) {
      const remote = await ctx.remote()
      const done = must(
        await remote.sdk.call('acknowledgeMyNotification', {
          params: { notification: arg(input, 'notification') },
        }),
      )
      return result({
        command: 'notification acknowledge',
        data: done,
        blocks: [header('notification', remote.context), ...notification(done, ctx.io.now())],
      })
    },
  },
  showCommand({
    path: ['notification', 'channels'],
    summary: 'The channels outside ExponetDB that tell the owners about break-glass.',
    group: 'access',
    action: 'notify.channel.list',
    scopes: MANAGE,
    output: 'NotificationChannelList',
    title: 'notification channels',
    operation: 'listNotificationChannels',
    params: () => ({}),
    view: channels,
  }),
]
