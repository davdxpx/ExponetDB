import { randomUUID } from 'node:crypto'
import type { Operations, Result } from '@exponetdb/sdk'
import { checkedBody } from '../cli/planning.ts'
import { arg, flag, listCommand } from '../cli/reads.ts'
import { must } from '../cli/remote.ts'
import { stepUpHeader } from '../cli/stepup.ts'
import type { CommandInput, CommandSpec, FlagSpec, Remote, RunContext } from '../cli/types.ts'
import { UsageError } from '../cli/usage.ts'
import { CliError } from '../errors.ts'
import { header } from '../output/format.ts'
import { type Column, result } from '../output/model.ts'
import { scopeHint, scopeList } from '../presets.ts'

/**
 * Break-glass v2 from the CLI (maturation BG-UI; discovery report
 * break-glass.md §8.9 "CLI"; decisions D-1, D-2, D-6). Activation is a
 * person's act: it needs the `breakglass.activate` scope (never in a
 * preset, explicit consent), and the server asks for a step-up that the
 * person confirms in a signed-in browser with a fresh passkey or
 * authenticator proof (ADR-0026); `--yes` never replaces it and
 * `--no-input` ends with exit 3. Revoking your own grant needs no proof
 * (reducing privilege is never blocked). Listing every grant, showing one
 * and revoking any grant need `policy.manage` (owners and admins). The
 * reason is never printed by `list`; `show` prints it as the data it is.
 * A plan under a grant is `migration plan|rollback|resume --break-glass`.
 */
const ACTIVATE = ['breakglass.activate']
const MANAGE = ['policy.manage']

type Grant = Operations['listBreakGlassGrants']['response']['items'][number]

const GRANT_COLUMNS: readonly Column[] = [
  { title: 'GRANT' },
  { title: 'TARGET' },
  { title: 'STATE' },
  { title: 'USES' },
  { title: 'UNTIL' },
  { title: 'BY' },
  { title: 'REVIEW' },
  { title: 'RULES', flexible: true },
]

/** The audit's pseudonym of a person ("human #1"); exactly that shape, else the identity id. */
const PERSON_LABEL = /^(human|service) #[0-9]{1,12}$/

/**
 * A person as the audit and the Web App name them (UXT-4 N6): the server's label, and only when
 * it sent none the raw identity id.
 */
export function personOf(
  person: { readonly identityId: string; readonly label?: string | null } | null | undefined,
): string {
  if (person === null || person === undefined) return 'system'
  return typeof person.label === 'string' && PERSON_LABEL.test(person.label)
    ? person.label
    : person.identityId
}

/** The wait of a grant in its objection window (OD-75 (b)): not usable before `opensAt`. */
function waitsUntil(g: Pick<Grant, 'objectionWindow'>): string | undefined {
  return g.objectionWindow?.waiting === true ? g.objectionWindow.opensAt : undefined
}

function grantRow(g: Grant): readonly string[] {
  return [
    g.grantId,
    `${g.target.path} (${g.target.tier})`,
    waitsUntil(g) === undefined ? g.state : `${g.state} (waiting until ${waitsUntil(g)})`,
    g.maxUses === null ? `${g.uses}` : `${g.uses}/${g.maxUses}`,
    g.expiresAt,
    personOf(g.activatedBy),
    g.reviewState ?? (g.review === null ? 'open' : 'done'),
    g.rules.join(','),
  ]
}

/**
 * `revoke --admin|--all` call actions that need `policy.manage`, while the command declares the
 * own revocation's scope: a scope refusal that names no scope is told which one it is, so the
 * sign-in hint is right.
 */
export function needsManage<T>(r: Result<T>): Result<T> {
  if (r.ok || r.error.code !== 'INSUFFICIENT_SCOPE') return r
  const details = (r.error.details ?? {}) as Record<string, unknown>
  if (typeof details['requiredScope'] === 'string') return r
  return { ...r, error: { ...r.error, details: { ...details, requiredScope: 'policy.manage' } } }
}

const APPLY_PROD: string = 'migrations.apply:prod'
const APPLY_NONPROD: string = 'migrations.apply:nonprod'

/**
 * The apply scopes the activated targets need (REV-BGUI R4-2): `:nonprod` for a target whose
 * tier is exactly `nonprod`, `:prod` for every other tier (fail closed). Tiers not known (the
 * read failed) need both.
 */
export function applyScopesFor(tiers: readonly string[] | undefined): string[] {
  if (tiers === undefined || tiers.length === 0) return [APPLY_PROD, APPLY_NONPROD]
  const needed = new Set(tiers.map((tier) => (tier === 'nonprod' ? APPLY_NONPROD : APPLY_PROD)))
  return [APPLY_PROD, APPLY_NONPROD].filter((scope) => needed.has(scope))
}

/**
 * What `activate` says about the apply (UXT-4 N8): the activation grants no scope, and applying
 * needs the apply scope of each activated target's tier (`needed`, R4-2). When the stored
 * sign-in lacks one, the sign-in hint asks for it together with every scope already granted
 * (REV-BGUI R3-3): `login --scope` replaces the set, and a responder must not lose
 * `breakglass.activate` (their own revoke needs it) or `targets.read` and `migrations.plan`.
 */
export function applyScopeLines(
  granted: readonly string[] | undefined,
  on: string,
  needed: readonly string[] = [APPLY_PROD],
): string[] {
  const sentence = `Applying the plan needs ${needed.join(' and ')}.`
  const missing = needed.filter((scope) => granted?.includes(scope) !== true)
  if (granted !== undefined && missing.length === 0) return [sentence]
  // Without the stored grant (another sign-in method) the set to keep is not known here.
  if (granted === undefined) return [`${sentence} Check your scopes with: exponetdb auth scopes`]
  const login = scopeHint(granted, missing, on).at(-1)
  return login === undefined
    ? [sentence]
    : [`${sentence} Your sign-in lacks it; sign in again, keeping your scopes, with: ${login}`]
}

/** The tiers of the activated grants, from the person's own active grants; undefined if unread. */
async function activatedTiers(
  remote: Remote,
  grantIds: readonly string[],
): Promise<string[] | undefined> {
  const read = await remote.sdk
    .call('listMyBreakGlassGrants', { query: { state: 'active' } as never })
    .catch(() => undefined)
  if (read === undefined || !read.ok) return undefined
  const tiers = grantIds.map(
    (id) => read.value.items.find((g: Grant) => g.grantId === id)?.target.tier,
  )
  return tiers.every((tier) => tier !== undefined) ? (tiers as string[]) : undefined
}

async function applyScopeHint(
  ctx: RunContext,
  remote: Remote,
  grantIds: readonly string[],
): Promise<string[]> {
  const needed = applyScopesFor(await activatedTiers(remote, grantIds))
  if ((remote.profile?.auth.method ?? 'oauth') !== 'oauth') {
    return applyScopeLines(undefined, '', needed)
  }
  const stored = await ctx.tokens.read(remote.server).catch(() => undefined)
  return applyScopeLines(
    stored === undefined ? undefined : scopeList(stored.scope),
    ` --server ${remote.server}`,
    needed,
  )
}

const STATE_FLAG: FlagSpec = {
  name: 'state',
  type: 'enum',
  values: ['active', 'expired', 'revoked', 'used_up'],
  description: 'Only grants in this state.',
}

const allGrants = listCommand({
  path: ['break-glass', 'list'],
  summary: 'Break-glass grants, newest first (owners and admins; --mine for your own).',
  group: 'breakglass',
  flags: [
    STATE_FLAG,
    {
      name: 'review',
      type: 'enum',
      values: ['pending', 'due', 'overdue', 'done'],
      description: 'Only grants with this review state.',
    },
    { name: 'target', type: 'string', placeholder: 'target', description: 'Only this target.' },
    {
      name: 'mine',
      type: 'boolean',
      description: 'Only your own grants (GET /me/break-glass-grants).',
    },
  ],
  action: 'breakglass.list',
  scopes: MANAGE,
  output: 'BreakGlassGrantList',
  title: 'break-glass grants',
  operation: 'listBreakGlassGrants',
  noun: 'grant',
  query: (i) => ({
    ...(i.flags['state'] === undefined ? {} : { state: i.flags['state'] }),
    ...(i.flags['review'] === undefined ? {} : { reviewState: i.flags['review'] }),
    ...(flag(i, 'target') === undefined ? {} : { target: flag(i, 'target') }),
  }),
  columns: GRANT_COLUMNS,
  row: grantRow,
  empty: 'No break-glass grants match.',
})

const myGrants = listCommand({
  path: ['break-glass', 'list'],
  summary: 'Your own break-glass grants.',
  group: 'breakglass',
  action: 'me.breakglass.list',
  scopes: ACTIVATE,
  output: 'BreakGlassGrantList',
  title: 'your break-glass grants',
  operation: 'listMyBreakGlassGrants',
  noun: 'grant',
  query: (i) => (i.flags['state'] === undefined ? {} : { state: i.flags['state'] }),
  columns: GRANT_COLUMNS,
  row: grantRow,
  empty: 'You hold no break-glass grants.',
})

function targets(input: CommandInput): string[] {
  const value = input.flags['target']
  const list = Array.isArray(value) ? value.map(String) : typeof value === 'string' ? [value] : []
  if (list.length === 0) throw new UsageError('Name at least one --target.')
  if (list.length > 5) throw new UsageError('Name at most 5 targets (one grant each).')
  return list
}

export const breakGlassCommands: readonly CommandSpec[] = [
  {
    path: ['break-glass', 'availability'],
    summary:
      'Whether you could activate break-glass now on a target or for a denied plan of yours, and why not.',
    group: 'breakglass',
    flags: [
      {
        name: 'target',
        type: 'string',
        placeholder: 'target',
        description: 'A target id or path.',
      },
      {
        name: 'plan',
        type: 'string',
        placeholder: 'pln_…',
        description: 'A denied plan of yours.',
      },
    ],
    locality: 'remote',
    effect: 'read',
    action: 'me.breakglass.availability',
    scopes: ['targets.read'],
    output: 'BreakGlassAvailability',
    async run(ctx, input) {
      const target = flag(input, 'target')
      const plan = flag(input, 'plan')
      if ((target === undefined) === (plan === undefined)) {
        throw new UsageError('Name either --target or --plan.')
      }
      const remote = await ctx.remote()
      const a = must(
        await remote.sdk.call('getMyBreakGlassAvailability', {
          query: plan === undefined ? { target: target as string } : { plan },
        }),
      )
      const usable = a.usableGrant
      const waiting = a.waitingGrant ?? null
      const possible = a.modes.external.possible || a.modes.degraded.possible
      const applicable = a.rules.filter((r) => r.overridable && r.applicable).map((r) => r.id)
      const refusals = (
        a.notification.enabledChannels > 0 ? a.modes.external.refusals : a.modes.degraded.refusals
      ).map((r) => `${r.code}${r.remediation === undefined ? '' : `: ${r.remediation}`}`)
      return result({
        command: 'break-glass availability',
        data: a,
        blocks: [
          header(`break-glass availability · ${a.target.path}`, remote.context),
          {
            kind: 'fields',
            rows: [
              ['Target', `${a.target.path} (${a.target.tier})`],
              ['Permitted', a.permitted ? 'yes' : 'no (only an owner activates)'],
              [
                'Rules',
                a.rules
                  .map(
                    (r) =>
                      `${r.id} (${r.riskTier ?? 'not overridable'}${r.applicable ? '' : ', not applicable'})`,
                  )
                  .join(', '),
              ],
              [
                'Notification',
                a.notification.enabledChannels > 0
                  ? `${a.notification.enabledChannels} external channel(s)`
                  : `none: degraded mode ${a.notification.degradedAllowed ? 'allowed (--acknowledge-degraded)' : 'not allowed'}`,
              ],
              [
                'Caps',
                a.caps === null
                  ? null
                  : `${a.caps.maxMinutes} min / ${a.caps.maxUses} uses; degraded ${a.caps.degradedMaxMinutes} min / ${a.caps.degradedMaxUses} uses`,
              ],
              [
                'Now',
                usable !== null
                  ? `use grant ${usable.grantId} (until ${usable.expiresAt})`
                  : waiting !== null
                    ? `wait: grant ${waiting.grantId} is usable from ${waiting.opensAt}, or once another owner releases it`
                    : possible
                      ? a.modes.external.possible
                        ? 'can activate'
                        : 'can activate in degraded mode'
                      : 'not available',
              ],
              ...(a.objectionWindow === null || a.objectionWindow === undefined
                ? []
                : ([
                    [
                      'Wait',
                      `${a.objectionWindow.minutes} min with a ${a.objectionWindow.riskTiers.join(' or ')} rule; leave it out if not needed`,
                    ],
                  ] as const)),
              ...(refusals.length === 0 || possible || usable !== null || waiting !== null
                ? []
                : ([['Why not', refusals.join('; ')]] as const)),
            ],
          },
        ],
        next:
          usable !== null
            ? [
                `exponetdb migration plan --target ${a.target.targetId} --stored <migration…> --break-glass ${usable.grantId}`,
              ]
            : waiting !== null
              ? []
              : possible
                ? [
                    `exponetdb break-glass activate --target ${a.target.targetId} --rule ${applicable.join(',')} --reason '<why, at least 20 characters>'${a.modes.external.possible ? '' : ' --acknowledge-degraded'}`,
                  ]
                : [],
      })
    },
  },
  {
    path: ['break-glass', 'activate'],
    summary:
      'Activate break-glass on 1 to 5 targets: override named rules for you, for a short time; every owner is told; confirmed in the browser.',
    description:
      'The reason is stored with the grant and read by every owner and the reviewer: no personal data or secrets. Without an enabled external notification channel the activation needs --acknowledge-degraded and is capped at the degraded limits the server states (see `break-glass availability`). A grant with a critical rule waits 10 minutes while there is another owner (or was one in the last 24 hours), who can object (revoke it) or release it in the Web App. A plan under the grant is `migration plan|rollback|resume --break-glass <grant>`. Sign in with `exponetdb login --preset admin --scope breakglass.activate` (the scope is never in a preset).',
    group: 'breakglass',
    flags: [
      {
        name: 'target',
        type: 'repeat',
        placeholder: 'target',
        description: 'A target id or path; repeat for up to 5 targets.',
        required: true,
      },
      {
        name: 'rule',
        type: 'list',
        placeholder: 'rule,…',
        description: 'The rules to override (e.g. migration.staging-evidence).',
        required: true,
      },
      {
        name: 'reason',
        type: 'string',
        placeholder: 'text',
        description: 'Why, at least 20 characters (no personal data).',
        required: true,
      },
      {
        name: 'duration',
        type: 'number',
        placeholder: 'minutes',
        description: 'Default 30; capped by the risk tier.',
      },
      {
        name: 'uses',
        type: 'number',
        placeholder: 'n',
        description: 'Plans that may be accepted; default 1.',
      },
      {
        name: 'incident',
        type: 'string',
        placeholder: 'ref',
        description: 'An incident or ticket reference.',
      },
      {
        name: 'plan',
        type: 'string',
        placeholder: 'pln_…',
        description: 'The denied plan this is for.',
      },
      {
        name: 'acknowledge-degraded',
        type: 'boolean',
        description:
          'Acknowledge that no external channel is enabled and only the in-product notification tells the owners.',
      },
    ],
    examples: [
      "exponetdb break-glass activate --target shop/app/production --rule migration.staging-evidence --reason 'Staging is down; the checkout hotfix cannot wait.' --incident INC-4711 --acknowledge-degraded",
    ],
    locality: 'remote',
    effect: 'mutation',
    action: 'breakglass.activate',
    scopes: ACTIVATE,
    output: 'BreakGlassActivation',
    async run(ctx, input) {
      const rules = (input.flags['rule'] as readonly string[] | undefined) ?? []
      const body = checkedBody('activateBreakGlassOnTargets', {
        targets: targets(input),
        rules,
        reason: String(input.flags['reason'] ?? ''),
        ...(input.flags['duration'] === undefined
          ? {}
          : { durationMinutes: Number(input.flags['duration']) }),
        ...(input.flags['uses'] === undefined ? {} : { maxUses: Number(input.flags['uses']) }),
        ...(flag(input, 'incident') === undefined ? {} : { incidentRef: flag(input, 'incident') }),
        ...(flag(input, 'plan') === undefined ? {} : { basedOnPlanId: flag(input, 'plan') }),
        ...(input.flags['acknowledge-degraded'] === true
          ? { acknowledgeDegradedNotification: true }
          : {}),
      })
      const remote = await ctx.remote()
      const key = randomUUID()
      let answer = await remote.sdk.call('activateBreakGlassOnTargets', {
        body: body as never,
        idempotencyKey: key,
      })
      if (!answer.ok && answer.error.code === 'REAUTH_REQUIRED') {
        const { targets: named, ...request } = body as { targets: string[] } & Record<
          string,
          unknown
        >
        const stepUp = await stepUpHeader(ctx, remote, {
          action: 'breakglass.activate',
          activation: { targets: named, request },
        })
        answer = await remote.sdk.call('activateBreakGlassOnTargets', {
          body: body as never,
          idempotencyKey: key,
          stepUp,
        })
      }
      if (
        !answer.ok &&
        answer.error.code === 'BREAK_GLASS_NOTIFICATION_DEGRADED' &&
        input.flags['acknowledge-degraded'] !== true
      ) {
        const details = answer.error.details as { degradedAllowed?: boolean } | undefined
        if (details?.degradedAllowed !== false) {
          throw new CliError(
            'BREAK_GLASS_NOTIFICATION_DEGRADED',
            'No external notification channel is enabled. Run again with --acknowledge-degraded to activate in degraded mode (only the in-product notification tells the owners; the degraded limits are shown by `exponetdb break-glass availability`).',
          )
        }
      }
      const a = must(answer)
      // One activation has one window, so its grants wait together.
      const opensAt = a.grants.map(waitsUntil).find((at) => at !== undefined)
      const applyHint = await applyScopeHint(
        ctx,
        remote,
        a.grants.map((g) => g.grantId),
      )
      return result({
        command: 'break-glass activate',
        data: a,
        blocks: [
          header(
            `break-glass ${opensAt === undefined ? 'active' : 'waiting'} · ${a.activationId}`,
            remote.context,
          ),
          {
            kind: 'fields',
            rows: [
              ['Risk tier', a.riskTier],
              ...(opensAt === undefined ? [] : ([['Usable from', opensAt]] as const)),
              [
                'Notification',
                a.notificationMode === 'external'
                  ? 'external channels and in-product'
                  : 'in-product only (degraded mode was accepted)',
              ],
              ['Incident', a.incidentRef],
              [
                'Owners told',
                `${a.notifications.inProduct} in-product, ${a.notifications.deliveriesQueued} external queued`,
              ],
            ],
          },
          {
            kind: 'table',
            columns: [
              { title: 'GRANT' },
              { title: 'TARGET' },
              { title: 'UNTIL' },
              { title: 'USES' },
            ],
            rows: a.grants.map((g) => [
              g.grantId,
              g.targetId,
              g.expiresAt,
              g.maxUses === null ? 'no limit' : String(g.maxUses),
            ]),
          },
          {
            kind: 'text',
            tone: 'warn',
            lines: [
              ...(opensAt === undefined
                ? []
                : [
                    `The grant cannot be used before ${opensAt}: until then another owner or an admin can object by revoking it, and an owner of long standing can release it in the Web App. You cannot release it yourself.`,
                  ]),
              'Plan the change under the grant, review the plan and apply it. Revoke the grant as soon as the emergency is over.',
              // UXT-4 N8: the apply needs its own scope, which the activation does not grant.
              ...applyHint,
            ],
          },
        ],
        next: a.grants.flatMap((g) => [
          // While the grant waits, a plan under it is refused.
          ...(waitsUntil(g) === undefined
            ? [
                `exponetdb migration plan --target ${g.targetId} --stored <migration…> --break-glass ${g.grantId}`,
              ]
            : []),
          `exponetdb break-glass revoke ${g.grantId}`,
        ]),
      })
    },
  },
  {
    ...allGrants,
    async run(ctx, input) {
      if (input.flags['mine'] === true) {
        if (input.flags['review'] !== undefined || input.flags['target'] !== undefined) {
          throw new UsageError('--mine takes only --state.')
        }
        return (myGrants.run as NonNullable<CommandSpec['run']>)(ctx, input)
      }
      return (allGrants.run as NonNullable<CommandSpec['run']>)(ctx, input)
    },
  },
  {
    path: ['break-glass', 'show'],
    summary: 'One grant with its activation, revocation, review and timeline (owners and admins).',
    group: 'breakglass',
    args: [{ name: 'grant', description: 'The grant id (bgl_…).', required: true }],
    locality: 'remote',
    effect: 'read',
    action: 'breakglass.read',
    scopes: MANAGE,
    output: 'BreakGlassGrantDetail',
    async run(ctx, input) {
      const remote = await ctx.remote()
      const d = must(
        await remote.sdk.call('getBreakGlassGrant', { params: { grant: arg(input, 'grant') } }),
      )
      const g = d.grant
      return result({
        command: 'break-glass show',
        data: d,
        blocks: [
          header(`break-glass ${g.grantId}`, remote.context),
          {
            kind: 'fields',
            rows: [
              ['Target', `${g.target.path} (${g.target.tier})`],
              ['State', g.state],
              ['Activated by', `${personOf(g.activatedBy)} (${g.activatedBy.identityId})`],
              ['From', g.createdAt],
              ...(g.objectionWindow === null || g.objectionWindow === undefined
                ? []
                : ([
                    [
                      'Objection window',
                      g.objectionWindow.release !== null
                        ? `released by ${personOf(g.objectionWindow.release.releasedBy)} at ${g.objectionWindow.release.releasedAt}`
                        : g.objectionWindow.waiting
                          ? `not usable before ${g.objectionWindow.opensAt}`
                          : `until ${g.objectionWindow.opensAt}`,
                    ],
                  ] as const)),
              ['Until', g.expiresAt],
              ['Uses', g.maxUses === null ? `${g.uses}` : `${g.uses} of ${g.maxUses}`],
              ['Rules', g.rules.join(', ')],
              ['Risk tier', g.activation?.riskTier ?? null],
              ['Notification', g.activation?.notificationMode ?? null],
              ['Incident', g.activation?.incidentRef ?? null],
              [
                'Revoked',
                // A grant that was not revoked says so; "unknown" only when the server sent nothing
                // although the grant is revoked (UXT-4 N12).
                g.revocation === null || g.revocation === undefined
                  ? g.state === 'revoked'
                    ? null
                    : 'no'
                  : `${g.revocation.recordedAt} (${g.revocation.kind}, ${g.revocation.cause}${
                      g.revocation.revokedBy === null
                        ? ''
                        : `, by ${personOf(g.revocation.revokedBy)}`
                    })`,
              ],
              ['Review', g.reviewState ?? (g.review === null ? 'open' : 'done')],
              [
                'Reviewed by',
                g.review === null
                  ? 'not yet'
                  : `${personOf(g.review.reviewedBy)} at ${g.review.reviewedAt}`,
              ],
              ['Independent review', g.independentReviewRequired === true ? 'required' : 'no'],
              ['Reason (data)', g.reason],
            ],
          },
          {
            kind: 'table',
            columns: [
              { title: 'TIME' },
              { title: 'EVENT' },
              { title: 'ACTOR' },
              { title: 'PLAN/OPERATION', flexible: true },
            ],
            rows: d.timeline.map((e) => [
              e.at,
              e.kind,
              personOf(e.actor),
              [e.planId, e.operationId].filter((x) => x !== null).join(' ') || '-',
            ]),
            empty: 'No events.',
          },
        ],
        // Another owner or an admin objects to a waiting grant by revoking it.
        next:
          waitsUntil(g) === undefined ? [] : [`exponetdb break-glass revoke ${g.grantId} --admin`],
      })
    },
  },
  {
    path: ['break-glass', 'revoke'],
    summary:
      'Revoke a grant now (yours, or any with --admin), or every active grant with --all (emergency stop).',
    description:
      'Revocation ends the grant: its plans that are not applied become invalid and its operations that have not started are canceled. Revoking a grant that still waits is how another owner objects to it. It never needs a re-authentication.',
    group: 'breakglass',
    args: [{ name: 'grant', description: 'The grant id (bgl_…); not with --all.' }],
    flags: [
      {
        name: 'reason',
        type: 'string',
        placeholder: 'text',
        description: 'Why (kept with the revocation; no personal data).',
      },
      {
        name: 'admin',
        type: 'boolean',
        description: 'Revoke another person’s grant as an owner or admin.',
      },
      {
        name: 'all',
        type: 'boolean',
        description: 'Revoke every active grant (needs --reason; owners and admins).',
      },
      {
        name: 'target',
        type: 'string',
        placeholder: 'target',
        description: 'With --all: only this target.',
      },
    ],
    locality: 'remote',
    effect: 'mutation',
    action: 'breakglass.revoke_own',
    scopes: ACTIVATE,
    output: 'BreakGlassGrantRecord',
    async run(ctx, input) {
      const grant = input.args['grant'] === undefined ? undefined : arg(input, 'grant')
      const reason = flag(input, 'reason')
      const remote = await ctx.remote()
      if (input.flags['all'] === true) {
        if (grant !== undefined) throw new UsageError('--all takes no grant id.')
        if (reason === undefined) throw new UsageError('--all needs --reason.')
        const r = must(
          needsManage(
            await remote.sdk.call('revokeAllBreakGlassGrants', {
              idempotencyKey: randomUUID(),
              body: checkedBody('revokeAllBreakGlassGrants', {
                reason,
                ...(flag(input, 'target') === undefined ? {} : { target: flag(input, 'target') }),
              }) as never,
            }),
          ),
        )
        return result({
          command: 'break-glass revoke',
          data: r,
          blocks: [
            header('break-glass emergency stop', remote.context),
            {
              kind: 'fields',
              rows: [
                ['Revoked', r.revoked.length === 0 ? 'none were active' : r.revoked.join(', ')],
                ['Plans invalidated', String(r.plansInvalidated)],
                ['Operations stopped', String(r.operationsStopped)],
              ],
            },
          ],
        })
      }
      if (grant === undefined) throw new UsageError('Name the grant to revoke, or --all.')
      const body = checkedBody(
        'revokeMyBreakGlassGrant',
        reason === undefined ? {} : { reason },
      ) as never
      const g = must(
        input.flags['admin'] === true
          ? needsManage(
              await remote.sdk.call('revokeBreakGlassGrant', {
                params: { grant },
                body,
                idempotencyKey: randomUUID(),
              }),
            )
          : await remote.sdk.call('revokeMyBreakGlassGrant', {
              params: { grant },
              body,
              idempotencyKey: randomUUID(),
            }),
      )
      return result({
        command: 'break-glass revoke',
        data: g,
        blocks: [
          header(`break-glass ${g.grantId} revoked`, remote.context),
          {
            kind: 'fields',
            rows: [
              ['Target', `${g.target.path} (${g.target.tier})`],
              ['State', g.state],
              ['Uses', g.maxUses === null ? `${g.uses}` : `${g.uses} of ${g.maxUses}`],
            ],
          },
        ],
      })
    },
  },
]
