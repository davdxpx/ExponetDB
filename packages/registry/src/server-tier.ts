/**
 * The tier of server `st` (a row of `registry.server_tiers`), for what is
 * shown and for what is allowed: production when any cluster whose data it
 * holds is, as its primary or as a member (ADR-0043 §1). A cluster declared
 * production counts like one with a production target, and so does a cluster
 * nobody gave a tier.
 */
export const SERVER_TIER = `CASE WHEN EXISTS (
    SELECT 1 FROM registry.server_clusters sc
      JOIN registry.clusters c ON c.cluster_id = sc.cluster_id AND c.state <> 'retired'
      JOIN registry.cluster_tiers ct ON ct.cluster_id = c.cluster_id
     WHERE sc.server_id = st.server_id
       AND 'prod' IN (coalesce(ct.derived_tier, c.declared_tier, 'prod'), c.declared_tier))
  THEN 'prod' ELSE st.derived_tier END`
