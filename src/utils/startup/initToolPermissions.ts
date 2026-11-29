/**
 * Startup tool-permission context: initializeToolPermissionContext from the
 * CLI flags, then auto-mode stripping of dangerous permissions. Extracted
 * from main.tsx's action handler.
 */
import { feature } from 'bun:bundle'
import { logForDebugging } from '../debug.js'
import type { PermissionMode } from '../permissions/PermissionMode.js'
import {
  initializeToolPermissionContext,
  removeDangerousPermissions,
  stripDangerousPermissionsForAutoMode,
} from '../permissions/permissionSetup.js'

export async function initStartupToolPermissionContext(opts: {
  allowedTools: string[]
  disallowedTools: string[]
  baseTools: string[]
  permissionMode: PermissionMode
  allowDangerouslySkipPermissions: boolean
  addDirs: string[]
}) {
  // This await replaces blocking existsSync/statSync calls that were already in
  // the startup path. Wall-clock time is unchanged; we just yield to the event
  // loop during the fs I/O instead of blocking it. See #19661.
  const initResult = await initializeToolPermissionContext({
    allowedToolsCli: opts.allowedTools,
    disallowedToolsCli: opts.disallowedTools,
    baseToolsCli: opts.baseTools,
    permissionMode: opts.permissionMode,
    allowDangerouslySkipPermissions: opts.allowDangerouslySkipPermissions,
    addDirs: opts.addDirs,
  })
  let toolPermissionContext = initResult.toolPermissionContext
  const { warnings, dangerousPermissions, overlyBroadBashPermissions } =
    initResult

  // Handle overly broad shell allow rules for ant users (Bash(*), PowerShell(*))
  if (
    "external" === 'ant' &&
    overlyBroadBashPermissions.length > 0
  ) {
    for (const permission of overlyBroadBashPermissions) {
      logForDebugging(
        `Ignoring overly broad shell permission ${permission.ruleDisplay} from ${permission.sourceDisplay}`,
      )
    }
    toolPermissionContext = removeDangerousPermissions(
      toolPermissionContext,
      overlyBroadBashPermissions,
    )
  }

  if (feature('TRANSCRIPT_CLASSIFIER') && dangerousPermissions.length > 0) {
    toolPermissionContext = stripDangerousPermissionsForAutoMode(
      toolPermissionContext,
    )
  }

  return {
    toolPermissionContext,
    warnings,
    dangerousPermissions,
    overlyBroadBashPermissions,
  }
}
