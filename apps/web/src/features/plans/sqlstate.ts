import type { MessageKey } from '../../lib/i18n/i18n.ts'

/**
 * What a SQLSTATE means, in words a person can act on: the PostgreSQL error
 * class (the first two characters, PostgreSQL documentation appendix A) and,
 * for the codes a failing migration hits most, the condition itself. The
 * code is server data; only a code of the grammar is looked up, and an
 * unknown one has no words (the page still shows the code). Unit-tested.
 */
const SQLSTATE = /^[0-9A-Z]{5}$/

const CODES: Readonly<Record<string, MessageKey>> = {
  '42P01': 'sqlstate.code.42P01',
  '42703': 'sqlstate.code.42703',
  '42P07': 'sqlstate.code.42P07',
  '42701': 'sqlstate.code.42701',
  '42710': 'sqlstate.code.42710',
  '42883': 'sqlstate.code.42883',
  '42601': 'sqlstate.code.42601',
  '42501': 'sqlstate.code.42501',
  '42704': 'sqlstate.code.42704',
  '23505': 'sqlstate.code.23505',
  '23502': 'sqlstate.code.23502',
  '23503': 'sqlstate.code.23503',
  '23514': 'sqlstate.code.23514',
  '55P03': 'sqlstate.code.55P03',
  '57014': 'sqlstate.code.57014',
  '40P01': 'sqlstate.code.40P01',
  '25001': 'sqlstate.code.25001',
  '22P02': 'sqlstate.code.22P02',
}

const CLASSES: Readonly<Record<string, MessageKey>> = {
  '08': 'sqlstate.class.08',
  '0A': 'sqlstate.class.0A',
  '22': 'sqlstate.class.22',
  '23': 'sqlstate.class.23',
  '25': 'sqlstate.class.25',
  '28': 'sqlstate.class.28',
  '40': 'sqlstate.class.40',
  '42': 'sqlstate.class.42',
  '53': 'sqlstate.class.53',
  '54': 'sqlstate.class.54',
  '55': 'sqlstate.class.55',
  '57': 'sqlstate.class.57',
  '58': 'sqlstate.class.58',
  XX: 'sqlstate.class.XX',
}

/** The message key of a SQLSTATE's meaning: the exact condition when known, else its class. */
export function sqlstateMeaning(code: string): MessageKey | undefined {
  if (!SQLSTATE.test(code)) return undefined
  return CODES[code] ?? CLASSES[code.slice(0, 2)]
}
