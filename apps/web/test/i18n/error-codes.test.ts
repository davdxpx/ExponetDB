import { ERRORS } from '@exponetdb/contracts'
import { describe, expect, it } from 'vitest'
import { errorTextKey } from '../../src/features/changes/model.ts'
import { errorCodeMessages } from '../../src/lib/i18n/messages/error-codes.ts'

describe('the error codes the Web App can word (UXT-4 (a))', () => {
  it('has a message for every code of the contracts error catalog, and no other', () => {
    const catalog = Object.keys(ERRORS).sort()
    const known = Object.keys(errorCodeMessages)
      .map((key) => key.replace(/^errorCode\./, ''))
      .sort()
    expect(known).toEqual(catalog)
  })

  it('copies the catalog message of each code exactly', () => {
    for (const [code, definition] of Object.entries(ERRORS)) {
      expect(errorCodeMessages[`errorCode.${code}` as keyof typeof errorCodeMessages], code).toBe(
        definition.message,
      )
    }
  })

  it('words every catalog code on the operation page, TARGET_UNAVAILABLE included', () => {
    for (const code of Object.keys(ERRORS)) expect(errorTextKey(code), code).toBeDefined()
    expect(errorTextKey('TARGET_UNAVAILABLE')).toBeDefined()
    expect(errorTextKey('A_CODE_OF_A_NEWER_SERVER')).toBeUndefined()
  })
})
