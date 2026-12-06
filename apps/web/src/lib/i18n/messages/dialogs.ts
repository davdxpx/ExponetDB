/**
 * Messages of the shared form dialog (`src/features/wave9/form-dialog.tsx`), which pages of
 * several areas open (backups, settings, break-glass): in the shell's `app` chunk so every
 * signed-in page that renders it has its words. The key keeps its original name.
 */
export const dialogMessages = {
  'wave9.dialog.cancel': 'Cancel',
} as const satisfies Readonly<Record<string, string>>
