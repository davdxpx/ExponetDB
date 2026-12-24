/**
 * Server `st` (a row of `registry.server_tiers`) runs the restore drills of a production cluster
 * and so holds its data (ADR-0044); a cluster nobody gave a tier counts as production.
 */
export const DRILLS_PRODUCTION = `EXISTS (
    SELECT 1 FROM backups.policies p
      JOIN nodes.nodes n ON n.node_id = p.body ->> 'drillNodeId'
      JOIN registry.clusters c ON c.cluster_id = p.cluster_id AND c.state <> 'retired'
      JOIN registry.cluster_tiers ct ON ct.cluster_id = c.cluster_id
     WHERE p.state = 'active' AND n.server_id = st.server_id
       AND 'prod' IN (coalesce(ct.derived_tier, c.declared_tier, 'prod'), c.declared_tier))`

/** The tier of that server, as it is shown. */
export const SERVER_TIER = `CASE WHEN ${DRILLS_PRODUCTION} THEN 'prod' ELSE st.derived_tier END`
