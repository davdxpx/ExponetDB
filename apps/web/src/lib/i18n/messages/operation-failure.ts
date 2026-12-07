/**
 * Messages of an operation's failure on its page (`src/features/changes/operation-page.tsx`,
 * UXT-4 round 2 N4): the server's own message for a code this Web App has no words for, and the
 * next step the server names (`nextAction`), shown for every code.
 */
export const operationFailureMessages = {
  'operationFailure.serverSays': 'The server says:',
  'operationFailure.next': 'Next step:',
} as const satisfies Readonly<Record<string, string>>
