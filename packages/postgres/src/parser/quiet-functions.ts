import { isAllowedFunction } from './allowlist.ts'
import type { SupportedMajor } from './majors.ts'

/** Built-in functions beyond the read allowlist that delete and overwrite no rows. */
const QUIET_FUNCTIONS = new Set(
  // sequences: they only count up
  (
    'nextval currval lastval ' +
    // casts in the form of a function
    'bool int2 int4 int8 float4 float8 numeric text varchar bpchar date time timestamp ' +
    'timestamptz interval ' +
    // what PostgreSQL's parser writes for IS NORMALIZED, COLLATION FOR and SYSTEM_USER
    'is_normalized pg_collation_for system_user ' +
    'sin cos tan cot asin acos atan atan2 sinh cosh tanh asinh acosh atanh bit_count parse_ident ' +
    'erf erfc ' +
    'to_tsvector to_tsquery plainto_tsquery phraseto_tsquery websearch_to_tsquery setweight strip ' +
    'xpath xmlexists jsonb_path_exists_tz inet_client_addr xpath_exists txid_current ' +
    'pg_current_xact_id ' +
    'ts_rank ts_rank_cd ts_headline ts_delete ts_filter array_to_tsvector tsvector_to_array ' +
    'json_to_tsvector jsonb_to_tsvector numnode querytree ' +
    'hashtext hashtextextended uuid_send int4send int8send ' +
    'jsonb_populate_recordset json_populate_recordset current_query ts_lexize xmlagg ' +
    'set_masklen inet_merge ' +
    'int4range int8range numrange tsrange tstzrange daterange int4multirange int8multirange ' +
    'nummultirange tsmultirange tstzmultirange datemultirange multirange isempty lower_inc ' +
    'upper_inc lower_inf upper_inf range_merge range_agg range_intersect_agg ' +
    'json_agg_strict jsonb_agg_strict json_object_agg_strict jsonb_object_agg_strict ' +
    'json_object_agg_unique jsonb_object_agg_unique json_object_agg_unique_strict ' +
    'jsonb_object_agg_unique_strict corr covar_pop covar_samp regr_avgx regr_avgy regr_count ' +
    'regr_intercept regr_r2 regr_slope regr_sxx regr_sxy regr_syy ' +
    'point box circle line lseg path polygon area center diameter radius'
  ).split(' '),
)

/** The same, from PostgreSQL 17 on: before, only a function of the database can have the name. */
const QUIET_FROM_17 = new Set(['uuid_extract_timestamp', 'uuid_extract_version'])

/** The same, from PostgreSQL 18 on. */
const QUIET_FROM_18 = new Set(['uuidv4', 'uuidv7'])

/**
 * What a trigger or another function of the database may call besides: it announces a change, waits
 * for its turn, or sets a column of the row that is being added.
 */
const QUIET_IN_STORED_CODE = new Set(
  (
    'pg_notify pg_trigger_depth pg_advisory_xact_lock pg_advisory_xact_lock_shared ' +
    'pg_try_advisory_xact_lock pg_try_advisory_xact_lock_shared ' +
    'tsvector_update_trigger tsvector_update_trigger_column suppress_redundant_updates_trigger'
  ).split(' '),
)

export function isQuietInStoredCode(major: SupportedMajor, name: string): boolean {
  return QUIET_IN_STORED_CODE.has(name) || isQuietBuiltin(major, name)
}

/** Whether a call of the built-in function deletes and overwrites no row; an explicit list. */
export function isQuietBuiltin(major: SupportedMajor, name: string): boolean {
  return (
    (major >= 18 && QUIET_FROM_18.has(name)) ||
    (major >= 17 && QUIET_FROM_17.has(name)) ||
    QUIET_FUNCTIONS.has(name) ||
    isAllowedFunction(major, name)
  )
}
