import type { Cluster, DatabaseView } from '@exponetdb/sdk/operations'
import { isClusterId } from '../credentials/keys.ts'

/**
 * What the registration page infers for display only. The server decides
 * what a registration needs (OD-22: production authority when the database's
 * cluster is declared `prod` or not declared, whatever the environment);
 * this only chooses the cue the page shows, and it fails closed: anything
 * that is not known to be non-production shows the production cue.
 */
export type Tier = 'prod' | 'nonprod'

/** The tier of the cluster's declaration: `undeclared` for none (or a value the page does not know). */
export function declaredTierOf(
  cluster: Pick<Cluster, 'declaredTier'> | undefined,
): Tier | 'undeclared' {
  const declared = cluster?.declaredTier
  return declared === 'prod' || declared === 'nonprod' ? declared : 'undeclared'
}

/** The tier cue of a registration: production unless both the environment and the cluster are non-production. */
export function registrationTier(
  environment: Tier | undefined,
  cluster: Pick<Cluster, 'declaredTier'> | undefined,
): Tier {
  return environment === 'nonprod' && declaredTierOf(cluster) === 'nonprod' ? 'nonprod' : 'prod'
}

/**
 * A database whose target registration was started but not finished (UXT-2 round 2 F-N1): it is
 * placed for a target that is still `registered`, not active. Planning its registration again with
 * the same path resumes that target; it is not a real target yet.
 */
export function unfinishedRegistration(database: DatabaseView): boolean {
  return database.placement !== null && database.placement.targetState === 'registered'
}

/**
 * The databases of a cluster that can be chosen: registered in the cluster and placed nowhere, or
 * placed for a registration that is not finished (to resume it).
 */
export function freeDatabases(databases: readonly DatabaseView[]): DatabaseView[] {
  return databases.filter(
    (database) =>
      database.state === 'registered' &&
      (database.placement === null || unfinishedRegistration(database)),
  )
}

/** A section of a cluster's page (`#cluster-tier`, `#cluster-placements`), only for a cluster id. */
export function clusterSectionPath(
  clusterId: string,
  section: 'tier' | 'placements',
): string | undefined {
  return isClusterId(clusterId)
    ? `/infrastructure/clusters/${clusterId}#cluster-${section}`
    : undefined
}

/**
 * Why the registration's tier differs from the environment's (UXT-2 F12): a non-production
 * environment on a cluster declared production, or not declared, is registered with production
 * authority. `undefined` when the two agree or nothing is chosen yet.
 */
export function tierReason(
  environment: Tier | undefined,
  cluster: Pick<Cluster, 'declaredTier'> | undefined,
): 'cluster_undeclared' | 'cluster_prod' | undefined {
  if (environment !== 'nonprod' || cluster === undefined) return undefined
  const declared = declaredTierOf(cluster)
  return declared === 'undeclared'
    ? 'cluster_undeclared'
    : declared === 'prod'
      ? 'cluster_prod'
      : undefined
}

/** The credentials hand-off page for a cluster, only for a cluster id (the page reads it from the fragment). */
export function credentialsPath(clusterId: string): string | undefined {
  return isClusterId(clusterId) ? `/credentials#cluster=${clusterId}` : undefined
}
