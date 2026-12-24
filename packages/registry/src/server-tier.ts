/** Of cluster `c` with its tiers `ct`: production by a target or by declaration, or nobody gave it a tier. */
const PRODUCTION = `c.state <> 'retired'
       AND 'prod' IN (coalesce(ct.derived_tier, c.declared_tier, 'prod'), c.declared_tier)`

/** Server `st` holds the data of a production cluster, as its primary or as a member (ADR-0043 §1). */
const HOLDS_PRODUCTION = `EXISTS (
    SELECT 1 FROM registry.server_clusters sc
      JOIN registry.clusters c ON c.cluster_id = sc.cluster_id
      JOIN registry.cluster_tiers ct ON ct.cluster_id = c.cluster_id
     WHERE sc.server_id = st.server_id AND ${PRODUCTION})`

/** Server `st` runs the restore drills of a production cluster and so holds its data (ADR-0044). */
const DRILLS_PRODUCTION = `EXISTS (
    SELECT 1 FROM backups.policies p
      JOIN nodes.nodes n ON n.node_id = p.body ->> 'drillNodeId'
      JOIN registry.clusters c ON c.cluster_id = p.cluster_id
      JOIN registry.cluster_tiers ct ON ct.cluster_id = c.cluster_id
     WHERE p.state = 'active' AND n.server_id = st.server_id AND ${PRODUCTION})`

/**
 * The tier of server `st` (a row of `registry.server_tiers`), for what is
 * shown and for what is allowed. `nodePolicySubject` in `packages/nodes`
 * counts the same clusters for the policy of a node-wide change.
 */
export const SERVER_TIER = `CASE WHEN ${HOLDS_PRODUCTION} OR ${DRILLS_PRODUCTION}
  THEN 'prod' ELSE st.derived_tier END`
