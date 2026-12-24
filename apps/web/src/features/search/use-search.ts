import type { MigrationStream, TargetSummary } from '@exponetdb/sdk/operations'
import { useQueries, useQuery } from '@tanstack/react-query'
import { useEffect, useMemo, useState } from 'react'
import type { ApiClient, ResponseOf } from '../../lib/api/client.ts'
import { useApi } from '../../lib/api/context.tsx'
import { t } from '../../lib/i18n/i18n.ts'
import type { Me } from '../../lib/session/guard.tsx'
import { heldPermissions, holdsAt } from '../../lib/session/holds-at.ts'
import { ACCESS_PAGE_LIMIT } from '../access/keys.ts'
import { identitiesQuery } from '../access/people-keys.ts'
import { useSettled } from '../fleet/settled.ts'
import { clustersQuery, nodesQuery, serversQuery } from '../infrastructure/keys.ts'
import { mayReadRows } from '../schema/browse-gate.ts'
import { splitTargetPath, type TargetRoute } from '../target/params.ts'
import { targetListQuery } from '../targets/keys.ts'
import {
  type IdLink,
  idLink,
  LIST_MIN,
  type MigrationHit,
  migrationHits,
  normalTerm,
  type ObjectHit,
  objectHits,
  rank,
  SCHEMA_MIN,
  schemaPlan,
  scoreOf,
  streamPlan,
} from './match.ts'

/**
 * The reads of the search over everything. Nothing is requested before a person types: lists from
 * two characters on, the tables of databases from a word of three, once the typing rests. Only what
 * the person may read is asked for, and every part says how far it got: "nothing matches" is said
 * only when every part answered in full.
 */

/** How long the typing rests before the search asks. */
const REST_MS = 250
/** How long an answer serves the next letters and the next search. */
const FRESH_MS = 60_000
const FINDING_LIMIT = 200
const OBJECT_LIMIT = 200
const SHOWN = {
  databases: 5,
  projects: 3,
  objects: 8,
  migrations: 5,
  places: 5,
  people: 4,
  apps: 4,
  findings: 4,
}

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
  readonly kind: 'server' | 'cluster' | 'node'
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
export type AppHit = ResponseOf<'listOAuthClients'>['items'][number]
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
  readonly migrations: readonly MigrationHit[]
  readonly places: readonly PlaceHit[]
  readonly people: readonly PersonHit[]
  readonly apps: readonly AppHit[]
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
  readonly suspended: number
  /** Something was not searched because what was typed is too short for it. */
  readonly short: boolean
  /**
   * Of several words, the one that was looked for as the name, when no object was found by it:
   * another of the words may be the name.
   */
  readonly guessed: string | undefined
  /** The person may not read everything that could be searched. */
  readonly limited: boolean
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

function appsQuery(client: ApiClient) {
  return {
    queryKey: ['search', 'apps'] as const,
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      client.operation('listOAuthClients', { query: { limit: ACCESS_PAGE_LIMIT }, signal }),
    staleTime: FRESH_MS,
  }
}

/** The migrations of a project, from ExponetDB's own copy: no database is asked. */
function streamQuery(client: ApiClient, projectId: string, enabled: boolean) {
  return {
    queryKey: ['search', 'migrations', projectId] as const,
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      client.operation('getMigrationStream', { params: { projectId }, signal }),
    enabled,
    staleTime: FRESH_MS,
    retry: false,
  }
}

/** Whether a stream leaves migrations out: more than one answer lists, or some it only counts. */
function partial(stream: MigrationStream): boolean {
  return (
    stream.truncated ||
    stream.environments.some(
      // The baseline itself is one row outside the stream; it is no migration.
      ({ mirror }) =>
        mirror !== null && mirror.entriesOutsideStream > (mirror.baselineId === null ? 0 : 1),
    )
  )
}

function findingsQuery(client: ApiClient) {
  return {
    queryKey: ['search', 'findings'] as const,
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      client.operation('listFindings', { query: { state: 'open', limit: FINDING_LIMIT }, signal }),
    staleTime: FRESH_MS,
  }
}

/**
 * The objects of a database whose name contains `q`. The search asks for the first letters only
 * and picks from the answer, so going on typing asks nothing new; only an answer that was cut is
 * asked again with the whole word.
 */
function objectsQuery(client: ApiClient, target: string, q: string, enabled: boolean) {
  return {
    queryKey: ['search', 'objects', target, q] as const,
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      client.operation('listSchemaObjects', {
        params: { target },
        query: { q, limit: OBJECT_LIMIT },
        signal,
      }),
    enabled,
    staleTime: FRESH_MS,
    // A database that does not answer is said to be unsearched at once; the person may try again.
    retry: false,
  }
}

interface Part {
  readonly what: string
  /** The person may read it. */
  readonly may: boolean
  readonly read: { readonly data: unknown; readonly isError: boolean }
  readonly cut: boolean
}

export function useSearch(typed: string, me: Me, first: readonly string[]): SearchResult {
  const { client } = useApi()
  const term = normalTerm(typed)
  const restedTerm = useRested(term)
  const id = idLink(term)
  // An id leads to one page: nothing else is asked for.
  const lists = id === undefined && term.length >= LIST_MIN
  const held = useMemo(() => heldPermissions(me), [me])
  // Servers, clusters and people belong to the installation: a narrower binding does not read them.
  const mayInfra = holdsAt(me, 'nodes.read', {})
  const mayPeople = holdsAt(me, 'access.read', {})
  const mayFindings = held.has('diagnostics.read')

  const targets = useQuery({ ...targetListQuery(client), ...once, enabled: lists })
  const servers = useQuery({ ...serversQuery(client), ...once, enabled: lists && mayInfra })
  const clusters = useQuery({ ...clustersQuery(client), ...once, enabled: lists && mayInfra })
  const nodes = useQuery({ ...nodesQuery(client), ...once, enabled: lists && mayInfra })
  const people = useQuery({ ...identitiesQuery(client), ...once, enabled: lists && mayPeople })
  const apps = useQuery({ ...appsQuery(client), enabled: lists && mayPeople })
  const findings = useQuery({ ...findingsQuery(client), enabled: lists && mayFindings })

  // A decommissioned database has no page any more.
  const known = useMemo(
    () => (targets.data?.items ?? []).filter((target) => target.state !== 'decommissioned'),
    [targets.data],
  )
  const readable = useMemo(
    () =>
      known.filter((target) =>
        holdsAt(me, 'schema.read', {
          productId: target.productId,
          projectId: target.projectId,
          environmentId: target.environmentId,
          targetId: target.id,
        }),
      ),
    [known, me],
  )
  const plan = useMemo(() => schemaPlan(term, readable, first), [term, readable, first])
  const main = lists ? plan.words?.name : undefined
  const searched = main === undefined ? [] : plan.databases
  const start = startOf(main)
  // Asked once the typing rested on a word that begins so, and not again while it goes on.
  const restedStart = useMemo(
    () => startOf(schemaPlan(restedTerm, readable, first).words?.name),
    [restedTerm, readable, first],
  )
  const starts = useQueries({
    queries: searched.map(({ route }) =>
      objectsQuery(client, route.path, start, start === restedStart),
    ),
  })
  const cutAt = (index: number): boolean => main !== start && hasNext(starts[index]?.data)
  const wholes = useQueries({
    queries: searched.map(({ route }, index) =>
      objectsQuery(client, route.path, main ?? '', term === restedTerm && cutAt(index)),
    ),
  })
  const objectReads = searched.map(({ route }, index) => ({
    route,
    read: cutAt(index) ? wholes[index] : starts[index],
  }))

  // The server decides about the migrations of a project as a whole.
  const withStream = useMemo(
    () =>
      known.filter(({ productId, projectId }) =>
        holdsAt(me, 'migrations.read', { productId, projectId }),
      ),
    [known, me],
  )
  const streams = useMemo(() => streamPlan(term, withStream, first), [term, withStream, first])
  const searchedStreams = lists && term.length >= SCHEMA_MIN ? streams.projects : []
  const streamReads = useQueries({
    queries: searchedStreams.map(({ id: projectId }) =>
      streamQuery(client, projectId, term === restedTerm),
    ),
  })

  const parts: readonly Part[] = [
    {
      what: t('search.what.databases'),
      may: true,
      read: useSettled(targets),
      cut: targets.data?.more === true,
    },
    {
      what: t('search.what.servers'),
      may: mayInfra,
      read: useSettled(servers),
      cut: hasNext(servers.data),
    },
    {
      what: t('search.what.clusters'),
      may: mayInfra,
      read: useSettled(clusters),
      cut: hasNext(clusters.data),
    },
    {
      what: t('search.what.nodes'),
      may: mayInfra,
      read: useSettled(nodes),
      cut: hasNext(nodes.data),
    },
    {
      what: t('search.what.people'),
      may: mayPeople,
      read: useSettled(people),
      // This list ends without a cursor, also when it was cut at the most one read asks for.
      cut: (people.data?.items.length ?? 0) >= ACCESS_PAGE_LIMIT || hasNext(people.data),
    },
    {
      what: t('search.what.apps'),
      may: mayPeople,
      read: useSettled(apps),
      cut: hasNext(apps.data),
    },
    {
      what: t('search.what.findings'),
      may: mayFindings,
      read: useSettled(findings),
      cut: hasNext(findings.data),
    },
    ...(searchedStreams.length === 0
      ? []
      : [
          {
            what: t('search.what.migrations'),
            may: true,
            read: {
              data: streamReads.every((read) => read.data !== undefined) ? streamReads : undefined,
              isError: streamReads.some((read) => read.isError),
            },
            cut:
              streams.skipped > 0 ||
              streamReads.some(({ data }) => data !== undefined && partial(data)),
          },
        ]),
    ...objectReads.map(({ route, read }) => ({
      what: t('search.what.objects', { database: route.path }),
      may: true,
      read: { data: read?.data, isError: read?.isError === true },
      // Part of the schema could not be read, or more names match than one answer holds.
      cut: read?.data !== undefined && (!read.data.complete || hasNext(read.data)),
    })),
  ]
  const asked = lists ? parts.filter((part) => part.may) : []
  const names = (list: readonly Part[]) => list.map((part) => part.what)

  const databases = lists ? databaseHits(known) : []
  const ranked = {
    databases: rank(
      databases,
      (hit) => scoreOf(term, hit.route.environment, [hit.route.path]),
      SHOWN.databases,
    ),
    projects: rank(
      projectHits(databases),
      (hit) => scoreOf(term, hit.project, [hit.product]),
      SHOWN.projects,
    ),
    objects: rank(
      objectReads.flatMap(({ route, read }) =>
        objectHits(
          route,
          read?.data?.items ?? [],
          plan.words,
          mayReadRows(
            me,
            known.find((target) => target.path === route.path),
          ),
        ),
      ),
      (hit) => hit.score,
      SHOWN.objects,
    ),
    migrations: rank(
      searchedStreams.flatMap((project, index) => {
        const stream = streamReads[index]?.data
        return stream === undefined ? [] : migrationHits(term, project, stream)
      }),
      (hit) => hit.score,
      SHOWN.migrations,
    ),
    places: rank(
      lists && mayInfra
        ? [
            ...(servers.data?.items ?? []).map((server) => placeHit('server', server)),
            ...(clusters.data?.items ?? []).map((cluster) => placeHit('cluster', cluster)),
            // An agent has no name of its own: it is found by the server it runs on.
            ...(nodes.data?.items ?? []).flatMap((node): readonly PlaceHit[] => {
              const server = servers.data?.items.find(({ id }) => id === node.serverId)
              return server === undefined
                ? []
                : [
                    {
                      id: node.id,
                      kind: 'node',
                      name: server.displayName,
                      retired: node.state === 'revoked' || node.state === 'decommissioned',
                    },
                  ]
            }),
          ]
        : [],
      (hit) => scoreOf(term, hit.name),
      SHOWN.places,
    ),
    people: rank(
      lists && mayPeople ? (people.data?.items ?? []).map(personHit) : [],
      (hit) => scoreOf(term, hit.name, [hit.email]),
      SHOWN.people,
    ),
    apps: rank(
      lists && mayPeople ? (apps.data?.items ?? []) : [],
      (hit) => scoreOf(term, hit.name, [hit.clientId]),
      SHOWN.apps,
    ),
    findings: rank(
      lists && mayFindings ? findingHits(findings.data?.items ?? []) : [],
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
  const limited =
    !mayInfra ||
    !mayPeople ||
    !holdsAt(me, 'diagnostics.read', {}) ||
    !holdsAt(me, 'targets.read', {}) ||
    readable.length < known.length ||
    withStream.length < known.length
  return {
    searching: lists || id !== undefined,
    id,
    databases: ranked.databases.shown,
    projects: ranked.projects.shown,
    objects: ranked.objects.shown,
    migrations: ranked.migrations.shown,
    places: ranked.places.shown,
    people: ranked.people.shown,
    apps: ranked.apps.shown,
    findings: ranked.findings.shown,
    count: groups.reduce((sum, group) => sum + group.shown.length, 0) + (id === undefined ? 0 : 1),
    more: groups.some((group) => group.hidden > 0),
    loading: names(asked.filter(({ read }) => !read.isError && read.data === undefined)),
    failed: names(asked.filter(({ read }) => read.isError)),
    cut: names(asked.filter(({ read, cut }) => !read.isError && cut)),
    skipped: main === undefined ? 0 : plan.skipped,
    suspended: main === undefined ? 0 : plan.suspended,
    short:
      id === undefined &&
      term !== '' &&
      (!lists ||
        (main === undefined && readable.length > 0) ||
        (term.length < SCHEMA_MIN && withStream.length > 0)),
    guessed:
      main !== undefined &&
      searched.length > 0 &&
      ranked.objects.shown.length === 0 &&
      (plan.words?.all.length ?? 0) > 1
        ? main
        : undefined,
    limited: id === undefined && limited,
    retry: () => {
      for (const read of [
        targets,
        servers,
        clusters,
        nodes,
        people,
        apps,
        findings,
        ...streamReads,
        ...starts,
        ...wholes,
      ]) {
        if (read.isError) void read.refetch()
      }
    },
  }
}

/** The first letters of a word, whole characters. */
const startOf = (word: string | undefined): string =>
  Array.from(word ?? '')
    .slice(0, SCHEMA_MIN)
    .join('')

const hasNext = (page: { readonly nextCursor: string | null } | undefined): boolean =>
  page !== undefined && page.nextCursor !== null

function databaseHits(targets: readonly TargetSummary[]): readonly DatabaseHit[] {
  return targets.flatMap((target) => {
    const route = splitTargetPath(target.path)
    return route === undefined ? [] : [{ route, tier: target.tier }]
  })
}

function projectHits(databases: readonly DatabaseHit[]): readonly ProjectHit[] {
  const projects = new Map<string, ProjectHit>()
  for (const { route } of databases) {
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
