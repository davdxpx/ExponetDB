import type pg from 'pg'

/** How long the server may take to close a connection it was told to end. */
const CLOSE_MS = 2000

/**
 * Ends a connection of our own and never waits for the other side longer than {@link CLOSE_MS}.
 * The driver waits for the server to close the socket. PostgreSQL does; a pooler, a proxy or a
 * broken path may not, and a migration that waits for it keeps the migration lock. Our side is
 * closed in any case, so none stays open.
 */
export async function closeClient(client: pg.Client): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  try {
    await Promise.race([
      client.end().catch(() => undefined),
      new Promise((resolve) => {
        timer = setTimeout(resolve, CLOSE_MS).unref()
      }),
    ])
  } finally {
    clearTimeout(timer)
    const internal = client as pg.Client & { connection?: { stream?: { destroy?: () => void } } }
    internal.connection?.stream?.destroy?.()
  }
}
