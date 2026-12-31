/**
 * The dialog and payload of a tool permission request, for the callers that ask
 * through requestDialog on their own: in-process teammates, the inbox poller and
 * the remote session hooks. Bash sed in-place edits get the Bash dialog too.
 */
import { bashPermissionDialog } from '../../dialogs/bashPermissionKind.js'
import type { DialogContract } from '../../dialogs/dialogContract.js'
import { filePermissionDialog } from '../../dialogs/filePermissionKind.js'
import {
  buildFilePermissionDescriptor,
  getPermissionFilePath,
  isFilePermissionTool,
} from '../../dialogs/filePermissionPayload.js'
import { permissionPromptDialog } from '../../dialogs/permissionPromptKind.js'
import {
  buildBashPermissionPayload,
  buildPermissionPromptPayload,
  type PermissionDialogResult,
  type PermissionPromptPayloadParams,
} from '../../dialogs/permissionPromptPayload.js'
import { findToolDialog } from '../../hooks/toolPermission/handlers/dialogPermissionHandler.js'
import type { ToolPermissionContext } from '../../Tool.js'
import { BashTool } from '../../tools/BashTool/BashTool.js'

export function getToolPermissionDialog(
  params: PermissionPromptPayloadParams & {
    toolPermissionContext: ToolPermissionContext
  },
): {
  dialog: DialogContract<any, PermissionDialogResult>
  descriptor: unknown
} {
  const tool = params.tool
  const toolDialog = findToolDialog(tool)
  if (toolDialog !== undefined) {
    return {
      dialog: toolDialog.dialog,
      descriptor: toolDialog.build(params),
    }
  }
  if (isFilePermissionTool(tool)) {
    const filePath = getPermissionFilePath(tool, params.input)
    if (filePath !== null) {
      return {
        dialog: filePermissionDialog,
        descriptor: buildFilePermissionDescriptor({ ...params, filePath }),
      }
    }
  }
  if ((tool as unknown) === BashTool) {
    return {
      dialog: bashPermissionDialog,
      descriptor: buildBashPermissionPayload({
        ...params,
        classifierState: 'none',
        toolPermissionContext: params.toolPermissionContext,
      }),
    }
  }
  return {
    dialog: permissionPromptDialog,
    descriptor: buildPermissionPromptPayload(params),
  }
}
