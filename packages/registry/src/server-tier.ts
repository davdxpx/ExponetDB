/**
 * The tier of server `st` (a row of `registry.server_tiers`), for what is
 * shown and for what is allowed. A server that runs the restore drills of a
 * production cluster holds its data (ADR-0044); a cluster nobody gave a tier
 * counts as one.
 */
export const SERVER_TIER = `CASE WHEN EXISTS (
    SELECT 1 FROM backups.policies p
      JOIN nodes.nodes n ON n.node_id = p.body ->> 'drillNodeId'
      JOIN registry.clusters c ON c.cluster_id = p.cluster_id AND c.state <> 'retired'
      JOIN registry.cluster_tiers ct ON ct.cluster_id = c.cluster_id
     WHERE p.state = 'active' AND n.server_id = st.server_id
       AND 'prod' IN (coalesce(ct.derived_tier, c.declared_tier, 'prod'), c.declared_tier))
  THEN 'prod' ELSE st.derived_tier END`
