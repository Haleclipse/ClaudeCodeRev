/**
 * Leader Permission Bridge
 *
 * Module-level bridge that holds the setToolPermissionContext the REPL
 * registers. In-process teammates use it to write permission updates back to the
 * leader. Permission requests from in-process teammates go through the dialog
 * channel.
 */

import type { ToolPermissionContext } from '../../Tool.js'

export type SetToolPermissionContextFn = (
  context: ToolPermissionContext,
  options?: { preserveMode?: boolean },
) => void

let registeredPermissionContextSetter: SetToolPermissionContextFn | null = null

export function registerLeaderSetToolPermissionContext(
  setter: SetToolPermissionContextFn,
): void {
  registeredPermissionContextSetter = setter
}

export function getLeaderSetToolPermissionContext(): SetToolPermissionContextFn | null {
  return registeredPermissionContextSetter
}

export function unregisterLeaderSetToolPermissionContext(): void {
  registeredPermissionContextSetter = null
}
