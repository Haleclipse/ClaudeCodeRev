import type {
  LocalCommandResult,
  LocalJSXCommandContext,
} from '../../types/command.js'
import type { PermissionMode } from '../../types/permissions.js'
import { permissionModeTitle } from '../../utils/permissions/PermissionMode.js'
import { setPermissionModeWithGuards } from '../../utils/permissions/permissionSetup.js'
import { SELECTABLE_MODES } from './modes.js'

const USAGE = `Usage: /mode <${SELECTABLE_MODES.join('|')}>`

export async function call(
  args: string,
  context: LocalJSXCommandContext,
): Promise<LocalCommandResult> {
  const mode = args.trim()
  const toolPermissionContext = context.getAppState().toolPermissionContext
  if (mode === '') {
    return {
      type: 'text',
      value: `Current mode: ${toolPermissionContext.mode} (${permissionModeTitle(toolPermissionContext.mode)})\n${USAGE}`,
    }
  }
  if (mode === 'bypassPermissions') {
    return {
      type: 'text',
      value:
        'bypassPermissions is not available via /mode. Use the local TUI (shift+tab) instead.',
    }
  }
  if (!(SELECTABLE_MODES as readonly string[]).includes(mode)) {
    return { type: 'text', value: `Unknown mode "${mode}". ${USAGE}` }
  }
  const result = setPermissionModeWithGuards(
    mode as PermissionMode,
    toolPermissionContext,
    context.setToolPermissionContext,
  )
  if (!result.ok) {
    return { type: 'text', value: result.error }
  }
  return {
    type: 'text',
    value: `Permission mode set to ${result.mode} (${permissionModeTitle(result.mode)})`,
  }
}
