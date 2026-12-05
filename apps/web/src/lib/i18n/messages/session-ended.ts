/**
 * The note on the sign-in page after a session ended in an open page
 * (UXT-4 e): `src/lib/session/session.ts` adds `ended=1` only when the page
 * had a session, and `src/features/sign-in/sign-in-page.tsx` says it.
 */
export const sessionEndedMessages = {
  'signIn.sessionEnded': 'Your session ended. Sign in again to return to the page you were on.',
  'signIn.sessionEndedNoPage': 'Your session ended. Sign in again.',
} as const satisfies Readonly<Record<string, string>>
