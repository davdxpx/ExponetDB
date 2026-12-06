/**
 * The Web App's copy of `meaningfulText` from `packages/contracts/src/common.ts`
 * (the Web App takes no runtime from the contracts: boundary rule
 * `web-contracts-types-only`). A test keeps both equal on the same inputs, so
 * the form and the server refuse the same reasons (REV-ACC R-5).
 */
export function meaningfulText(text: string | undefined): string | undefined {
  if (text === undefined) return undefined
  const cleaned = text.replace(/[\p{Cf}\u115F\u1160\u3164\uFFA0]/gu, '').trim()
  return /[\p{L}\p{N}]/u.test(cleaned) ? cleaned : undefined
}
