import type { TargetSummary } from '@exponetdb/sdk/operations'
import { useQueries, useQuery } from '@tanstack/react-query'
import { useEffect, useMemo, useState } from 'react'
import type { ApiClient, ResponseOf } from '../../lib/api/client.ts'
import { useApi } from '../../lib/api/context.tsx'
import { type MessageKey, t } from '../../lib/i18n/i18n.ts'
import type { Me } from '../../lib/session/guard.tsx'
import { heldPermissions, holdsAt } from '../../lib/session/holds-at.ts'
import { identitiesQuery } from '../access/people-keys.ts'
import { useSettled } from '../fleet/settled.ts'
import { clustersQuery, serversQuery } from '../infrastructure/keys.ts'
import { splitTargetPath, type TargetRoute } from '../target/params.ts'
import { targetListQuery } from '../targets/keys.ts'
import {
  type IdLink,
  idLink,
  LIST_MIN,
  normalTerm,
  type ObjectHit,
  objectHits,
  objectScore,
  rank,
  SCHEMA_MIN,
  schemaPlan,
  scoreOf,
} from './match.ts'

/**
 * The reads of the search over everything. Nothing is requested before a person types: lists from
 * two characters on, the tables of databases from three, once the typing rests. Only what the
 * person may read is asked for, and every part says how far it got: "nothing matches" is said
 * only when every part answered in full.
 */

/** How long the typing rests before the search asks. */
const REST_MS = 250
/** How long an answer serves the next letters and the next search. */
const FRESH_MS = 60_000
const FINDING_LIMIT = 200
const OBJECT_LIMIT = 200
const SHOWN = { databases: 5, projects: 3, objects: 8, places: 4, people: 4, findings: 4 }

export interface DatabaseHit {
  readonly route: TargetRoute
  readonly tier: TargetSummary['tier']
}
export interface ProjectHit {
  readonly product: string
  readonly project: string
}
export interface PlaceHit {
  readonly id: string
  readonly kind: 'server' | 'cluster'
  readonly name: string
  readonly retired: boolean
}
type Identity = ResponseOf<'listIdentities'>['items'][number]
export interface PersonHit {
  readonly id: string
  readonly kind: Identity['kind']
  readonly name: string
  readonly email: string | null
}
type Finding = ResponseOf<'listFindings'>['items'][number]
export interface FindingHit {
  readonly finding: Finding
  readonly route: TargetRoute
}

export interface SearchResult {
  /** The search asks for something: the term is long enough, or is an id. */
  readonly searching: boolean
  readonly id: IdLink | undefined
  readonly databases: readonly DatabaseHit[]
  readonly projects: readonly ProjectHit[]
  readonly objects: readonly ObjectHit[]
  readonly places: readonly PlaceHit[]
  readonly people: readonly PersonHit[]
  readonly findings: readonly FindingHit[]
  /** Results in all groups. */
  readonly count: number
  /** More matches exist than are shown. */
  readonly more: boolean
  /** What has not answered yet, what failed and which lists were cut, in words. */
  readonly loading: readonly string[]
  readonly failed: readonly string[]
  readonly cut: readonly string[]
  readonly skipped: number
  readonly inactive: number
  /** The term is long enough for the lists, but not yet for tables. */
  readonly short: boolean
  readonly retry: () => void
}

/** `value` once it has not changed for a moment. */
function useRested(value: string): string {
  const [rested, setRested] = useState(value)
  useEffect(() => {
    const timer = window.setTimeout(() => setRested(value), REST_MS)
    return () => window.clearTimeout(timer)
  }, [value])
  return rested
}

const once = { refetchInterval: false, staleTime: FRESH_MS } as const

function findingsQuery(client: ApiClient) {
  return {
    queryKey: ['search', 'findings'] as const,
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      client.operation('listFindings', { query: { state: 'open', limit: FINDING_LIMIT }, signal }),
    staleTime: FRESH_MS,
  }
}

function objectsQuery(client: ApiClient, target: string, q: string) {
  return {
    queryKey: ['search', 'objects', target, q.toLowerCase()] as const,
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      client.operation('searchSchema', {
        params: { target },
        query: { q, limit: OBJECT_LIMIT },
        signal,
      }),
    staleTime: FRESH_MS,
    // A database that does not answer is said to be unsearched at once; the person may try again.
    retry: false,
  }
}

export function useSearch(typed: string, me: Me, first: readonly string[]): SearchResult {
  const { client } = useApi()
  const term = normalTerm(typed)
  const rested = useRested(term)
  const id = idLink(term)
  // An id leads to one page: nothing else is asked for.
  const lists = id === undefined && term.length >= LIST_MIN
  const held = useMemo(() => heldPermissions(me), [me])
  const mayInfra = held.has('nodes.read')

  const targets = useQuery({ ...targetListQuery(client), ...once, enabled: lists })
  const servers = useQuery({ ...serversQuery(client), ...once, enabled: lists && mayInfra })
  const clusters = useQuery({ ...clustersQuery(client), ...once, enabled: lists && mayInfra })
  const people = useQuery({
    ...identitiesQuery(client),
    ...once,
    enabled: lists && held.has('access.read'),
  })
  const findings = useQuery({
    ...findingsQuery(client),
    enabled: lists && held.has('diagnostics.read'),
  })

  const deep = lists && rested.length >= SCHEMA_MIN
  const plan = useMemo(() => {
    const readable = (targets.data?.items ?? []).filter((target) =>
      holdsAt(me, 'schema.read', {
        productId: target.productId,
        projectId: target.projectId,
        environmentId: target.environmentId,
        targetId: target.id,
      }),
    )
    return schemaPlan(rested, deep ? readable : [], first)
  }, [targets.data, me, rested, deep, first])
  const { q } = plan
  const schemas = useQueries({
    queries:
      q === undefined
        ? []
        : plan.databases.map((database) => objectsQuery(client, database.route.path, q)),
  })

  const settled = {
    databases: useSettled(targets),
    servers: useSettled(servers),
    clusters: useSettled(clusters),
    people: useSettled(people),
    findings: useSettled(findings),
  }
  const asked: readonly {
    readonly what: MessageKey
    readonly on: boolean
    readonly read: { readonly data: unknown; readonly isError: boolean }
    readonly cut: boolean
  }[] = [
    {
      what: 'search.what.databases',
      on: true,
      read: settled.databases,
      cut: targets.data?.more === true,
    },
    {
      what: 'search.what.servers',
      on: mayInfra,
      read: settled.servers,
      cut: hasNext(servers.data),
    },
    {
      what: 'search.what.clusters',
      on: mayInfra,
      read: settled.clusters,
      cut: hasNext(clusters.data),
    },
    {
      what: 'search.what.people',
      on: held.has('access.read'),
      read: settled.people,
      cut: hasNext(people.data),
    },
    {
      what: 'search.what.findings',
      on: held.has('diagnostics.read'),
      read: settled.findings,
      cut: hasNext(findings.data),
    },
  ]
  const loading: string[] = []
  const failed: string[] = []
  const cut: string[] = []
  if (lists) {
    for (const part of asked) {
      if (!part.on) continue
      if (part.read.isError) failed.push(t(part.what))
      else if (part.read.data === undefined) loading.push(t(part.what))
      else if (part.cut) cut.push(t(part.what))
    }
    schemas.forEach((read, index) => {
      const database = plan.databases[index]?.route.path ?? ''
      const what = t('search.what.objects', { database })
      if (read.isError) failed.push(what)
      else if (read.data === undefined) loading.push(what)
    })
  }

  const ranked = {
    databases: rank(
      lists ? databaseHits(targets.data?.items ?? []) : [],
      (hit) => scoreOf(term, hit.route.environment, [hit.route.path]),
      SHOWN.databases,
    ),
    projects: rank(
      lists ? projectHits(targets.data?.items ?? []) : [],
      (hit) => scoreOf(term, hit.project, [hit.product]),
      SHOWN.projects,
    ),
    objects: rank(
      q === undefined
        ? []
        : schemas.flatMap((read, index) => {
            const database = plan.databases[index]
            return database === undefined || read.data === undefined
              ? []
              : objectHits(database.route, read.data.items, plan.schema)
          }),
      (hit) => objectScore(q ?? '', hit),
      SHOWN.objects,
    ),
    places: rank(
      lists
        ? [
            ...(servers.data?.items ?? []).map((server) => placeHit('server', server)),
            ...(clusters.data?.items ?? []).map((cluster) => placeHit('cluster', cluster)),
          ]
        : [],
      (hit) => scoreOf(term, hit.name),
      SHOWN.places,
    ),
    people: rank(
      lists ? (people.data?.items ?? []).map(personHit) : [],
      (hit) => scoreOf(term, hit.name, [hit.email]),
      SHOWN.people,
    ),
    findings: rank(
      lists ? findingHits(findings.data?.items ?? []) : [],
      (hit) =>
        scoreOf(term, hit.finding.summary, [
          hit.finding.object,
          hit.finding.code,
          hit.finding.targetPath,
        ]),
      SHOWN.findings,
    ),
  }
  const groups = Object.values(ranked)
  return {
    searching: lists || id !== undefined,
    id,
    databases: ranked.databases.shown,
    projects: ranked.projects.shown,
    objects: ranked.objects.shown,
    places: ranked.places.shown,
    people: ranked.people.shown,
    findings: ranked.findings.shown,
    count: groups.reduce((sum, group) => sum + group.shown.length, 0) + (id === undefined ? 0 : 1),
    more: groups.some((group) => group.hidden > 0) || schemas.some((read) => hasNext(read.data)),
    loading,
    failed,
    cut,
    skipped: q === undefined ? 0 : plan.skipped,
    inactive: q === undefined ? 0 : plan.inactive,
    short: lists && term.length < SCHEMA_MIN && held.has('schema.read'),
    retry: () => {
      for (const read of [targets, servers, clusters, people, findings, ...schemas]) {
        if (read.isError) void read.refetch()
      }
    },
  }
}

const hasNext = (page: { readonly nextCursor: string | null } | undefined): boolean =>
  page !== undefined && page.nextCursor !== null

function databaseHits(targets: readonly TargetSummary[]): readonly DatabaseHit[] {
  return targets.flatMap((target) => {
    const route = splitTargetPath(target.path)
    return route === undefined ? [] : [{ route, tier: target.tier }]
  })
}

function projectHits(targets: readonly TargetSummary[]): readonly ProjectHit[] {
  const projects = new Map<string, ProjectHit>()
  for (const { route } of databaseHits(targets)) {
    projects.set(`${route.product}/${route.project}`, {
      product: route.product,
      project: route.project,
    })
  }
  return [...projects.values()]
}

function placeHit(
  kind: PlaceHit['kind'],
  place: { readonly id: string; readonly displayName: string; readonly state: string },
): PlaceHit {
  return { id: place.id, kind, name: place.displayName, retired: place.state === 'retired' }
}

function personHit(identity: Identity): PersonHit {
  const own = identity.profileDisplayName
  return {
    id: identity.id,
    kind: identity.kind,
    name:
      (typeof own === 'string' ? own : undefined) ??
      identity.displayName ??
      identity.email ??
      identity.label,
    email: identity.email,
  }
}

function findingHits(findings: readonly Finding[]): readonly FindingHit[] {
  return findings.flatMap((finding) => {
    const route = splitTargetPath(finding.targetPath)
    return route === undefined ? [] : [{ finding, route }]
  })
}
