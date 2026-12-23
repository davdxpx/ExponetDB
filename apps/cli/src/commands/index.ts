import type { CommandSpec } from '../cli/spec.ts'
import { accessCommands } from './access.ts'
import { accessChangeCommands } from './access-change.ts'
import { accessDetailCommands } from './access-detail.ts'
import { authCommands } from './auth.ts'
import { backupCommands } from './backup.ts'
import { breakGlassCommands } from './breakglass.ts'
import { bundleCommands } from './bundles.ts'
import { databaseCommands } from './database.ts'
import { devCommands } from './dev.ts'
import { diagnoseCommands } from './diagnose.ts'
import { generalCommands } from './general.ts'
import { installationCommands } from './installation.ts'
import { migrationCommands } from './migration.ts'
import { nodeCommands } from './node.ts'
import { planCommands } from './plan.ts'
import { profileCommands } from './profile.ts'
import { registryCommands } from './registry.ts'
import { settingsCommands } from './settings.ts'
import { toolCommands } from './tools.ts'

/** The command registry: the only list of commands (help, completion and the reference come from it). */
export const COMMANDS: readonly CommandSpec[] = [
  ...generalCommands,
  ...authCommands,
  ...installationCommands,
  ...profileCommands,
  ...toolCommands,
  ...registryCommands,
  ...nodeCommands,
  ...migrationCommands,
  ...bundleCommands,
  ...planCommands,
  ...breakGlassCommands,
  ...diagnoseCommands,
  ...databaseCommands,
  ...backupCommands,
  ...accessCommands,
  ...accessDetailCommands,
  ...accessChangeCommands,
  ...settingsCommands,
  ...devCommands,
]
