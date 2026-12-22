/**
 * The tier of server `st` (a row of `registry.server_tiers`), for what is
 * shown and for what is allowed. The view knows targets only. A server is
 * production, too, for a cluster that is declared so and for one nobody gave a
 * tier, whether the cluster is on it or has its restore drills there: those
 * bring the cluster's data to it (ADR-0044).
 */
export const SERVER_TIER = `CASE WHEN EXISTS (
    SELECT 1 FROM registry.clusters c
      JOIN registry.cluster_tiers ct ON ct.cluster_id = c.cluster_id
     WHERE c.state <> 'retired'
       AND (c.server_id = st.server_id OR EXISTS (
         SELECT 1 FROM backups.policies p JOIN nodes.nodes n ON n.node_id = p.body ->> 'drillNodeId'
          WHERE p.cluster_id = c.cluster_id AND p.state = 'active' AND n.server_id = st.server_id))
       AND 'prod' IN (coalesce(ct.derived_tier, c.declared_tier, 'prod'), c.declared_tier))
  THEN 'prod' ELSE st.derived_tier END`
