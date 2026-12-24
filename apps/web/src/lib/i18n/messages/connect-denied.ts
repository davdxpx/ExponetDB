/**
 * Messages of the connection details for a person without `registry.manage`
 * (`src/features/configuration/connect-section.tsx`, MIG F-04 / OD-41): who can
 * see the addresses, and the driver settings that need no address.
 */
export const connectDeniedMessages = {
  'connectDenied.roles':
    'The roles owner and admin hold it when they are given for the whole installation: ask one of these people for the address. Whether other people may see addresses of nonprod targets is an open decision (OD-41).',
  'connectDenied.settings.title': 'Settings that need no address',
  'connectDenied.settings.tls':
    'TLS with the server verified: sslmode=verify-full, with the cluster’s CA certificate as sslrootcert.',
  'connectDenied.settings.login':
    'The login role your team was given. ExponetDB never hands out a password.',
  'connectDenied.settings.direct':
    'Applications connect to PostgreSQL directly, never through ExponetDB.',
} as const satisfies Readonly<Record<string, string>>
