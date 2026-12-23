import { fileURLToPath } from 'node:url'
import { type AgentPackage, loadAgentPackage } from '@exponetdb/nodes'

/** The agent release of the image, next to the program (`/app/agent-package`; ADR-0042 §3). */
const DIRECTORY = fileURLToPath(new URL('../agent-package/', import.meta.url))

let loaded: Promise<AgentPackage | undefined> | undefined

/**
 * The agent release this image carries, read once per process: the gateway
 * serves it, serve plans with it and the worker checks a plan against it.
 * `undefined` when the image has none; one that cannot be read is an error,
 * and is read again the next time.
 */
export function imageAgentPackage(): Promise<AgentPackage | undefined> {
  loaded ??= loadAgentPackage(DIRECTORY).catch((error: unknown) => {
    loaded = undefined
    throw error
  })
  return loaded
}
