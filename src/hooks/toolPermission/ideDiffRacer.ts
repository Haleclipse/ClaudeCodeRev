/**
 * The IDE diff racer of the file permission dialog: the diff is shown in the
 * IDE, and saving or rejecting it there answers the request.
 */
import { randomUUID } from 'crypto'
import { basename } from 'path'
import {
  closeTabInIDE,
  computeEditsFromContents,
  showDiffInIDE,
} from 'src/hooks/useDiffInIDE.js'
import {
  logFeatureOk,
  logFeatureSad,
} from '../../services/analytics/featureHealth.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import { sanitizeToolNameForAnalytics } from '../../services/analytics/metadata.js'
import type { MCPServerConnection } from '../../services/mcp/types.js'
import type { Tool, ToolUseContext } from '../../Tool.js'
import { FileEditTool } from '../../tools/FileEditTool/FileEditTool.js'
import type { FileEdit } from '../../tools/FileEditTool/types.js'
import { FileWriteTool } from '../../tools/FileWriteTool/FileWriteTool.js'
import { getGlobalConfig } from '../../utils/config.js'
import { logForDebugging } from '../../utils/debug.js'
import { isENOENT } from '../../utils/errors.js'
import { readFileSync } from '../../utils/fileRead.js'
import {
  getConnectedIdeClient,
  getConnectedIdeName,
  hasAccessToIDEExtensionDiffFeature,
} from '../../utils/ide.js'
import type {
  PermissionAskDecision,
  PermissionDecision,
} from '../../utils/permissions/PermissionResult.js'
import type { PermissionContext } from './PermissionContext.js'

export type IdeDiffEligibility = {
  ideName: string
  ideClient: MCPServerConnection
  filePath: string
  edits: FileEdit[]
}

// The file and edits an Edit or Write would make, as the IDE diff shows them
function getIdeDiffTarget(
  tool: Tool,
  input: Record<string, unknown>,
): { filePath: string; edits: FileEdit[] } | null {
  if (tool === FileEditTool) {
    const parsed = FileEditTool.inputSchema.parse(input)
    return {
      filePath: parsed.file_path,
      edits: [
        {
          old_string: parsed.old_string,
          new_string: parsed.new_string,
          replace_all: parsed.replace_all || false,
        },
      ],
    }
  }
  if (tool === FileWriteTool) {
    const parsed = FileWriteTool.inputSchema.parse(input)
    let oldContent = ''
    try {
      oldContent = readFileSync(parsed.file_path)
    } catch (error) {
      if (!isENOENT(error)) throw error
    }
    return {
      filePath: parsed.file_path,
      edits: [
        {
          old_string: oldContent,
          new_string: parsed.content,
          replace_all: false,
        },
      ],
    }
  }
  return null
}

// Writes the edits made in the IDE back into the tool input
function applyIdeEdits(
  tool: Tool,
  input: Record<string, unknown>,
  edits: FileEdit[],
): Record<string, unknown> {
  const edit = edits[0]
  if (!edit) return input
  if (tool === FileEditTool) {
    return {
      ...input,
      old_string: edit.old_string,
      new_string: edit.new_string,
      replace_all: edit.replace_all || false,
    }
  }
  if (tool === FileWriteTool) {
    return { ...input, content: edit.new_string }
  }
  return input
}

/** Whether the tool use can be answered in the IDE, and with which diff. */
export function getIdeDiffEligibility(
  tool: Tool,
  input: Record<string, unknown>,
  toolUseContext: ToolUseContext,
): IdeDiffEligibility | null {
  if (tool !== FileEditTool && tool !== FileWriteTool) return null
  const mcpClients = toolUseContext.options.mcpClients
  if (!hasAccessToIDEExtensionDiffFeature(mcpClients)) return null
  if (getGlobalConfig().diffTool !== 'auto') return null
  const target = getIdeDiffTarget(tool, input)
  if (target === null) return null
  if (target.filePath.endsWith('.ipynb')) return null
  const ideClient = getConnectedIdeClient(mcpClients)
  if (!ideClient) return null
  return {
    ideName: getConnectedIdeName(mcpClients) ?? 'IDE',
    ideClient,
    filePath: target.filePath,
    edits: target.edits,
  }
}

/**
 * Opens the diff in the IDE and answers the request with the outcome there,
 * unless the request was answered first. Returns how to close the IDE tab.
 */
export function startIdeDiffRace(params: {
  ctx: PermissionContext
  tool: Tool
  input: Record<string, unknown>
  permissionResult: PermissionAskDecision
  permissionPromptStartTimeMs: number
  eligibility: IdeDiffEligibility
  claim: () => boolean
  notifyBridge: (response: {
    behavior: 'allow' | 'deny'
    updatedInput?: Record<string, unknown>
    updatedPermissions?: never[]
    message?: string
  }) => void
  dismissAndTeardown: () => void
  resolveOnce: (decision: PermissionDecision) => void
}): { closeTab: () => void } {
  const {
      ctx,
      tool,
      input,
      permissionResult,
      permissionPromptStartTimeMs,
      eligibility,
      claim,
      notifyBridge,
      dismissAndTeardown,
      resolveOnce,
    } = params,
    { filePath, edits, ideName, ideClient } = eligibility,
    sha = randomUUID().slice(0, 6),
    tabName = `✻ [Claude Code] ${basename(filePath)} (${sha}) ⧉`
  let closed = false

  function closeTab(): void {
    if (closed) return
    closed = true
    closeTabInIDE(tabName, ideClient).catch(error => {
      logForDebugging(`closeTabInIDE failed: ${error}`, { level: 'error' })
    })
  }

  const eventData = {
    ideName:
      ideName as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    toolName: sanitizeToolNameForAnalytics(tool.name),
    editCount: edits.length,
  }

  logEvent('tengu_ext_will_show_diff', {})
  showDiffInIDE(filePath, edits, ctx.toolUseContext, tabName)
    .then(({ oldContent, newContent }) => {
      const newEdits = computeEditsFromContents(
        filePath,
        oldContent,
        newContent,
        'single',
      )
      const isNewFile = oldContent === ''
      const diffEventData = { ...eventData, isNewFile: isNewFile }
      // No changes: the edit was rejected in the IDE
      if (newEdits.length === 0) {
        if (!claim()) return
        closeTab()
        logEvent('tengu_ext_diff_rejected', diffEventData)
        logFeatureOk('ide_diff_view')
        notifyBridge({ behavior: 'deny', message: 'User denied via IDE' })
        dismissAndTeardown()
        ctx.logDecision(
          {
            decision: 'reject',
            source: { type: 'user_reject', hasFeedback: false },
          },
          { permissionPromptStartTimeMs },
        )
        resolveOnce(ctx.cancelAndAbort(undefined))
        return
      }
      if (!claim()) return
      closeTab()
      const updatedInput = applyIdeEdits(tool, input, newEdits)
      logEvent('tengu_ext_diff_accepted', diffEventData)
      logFeatureOk('ide_diff_view')
      notifyBridge({
        behavior: 'allow',
        updatedInput,
        updatedPermissions: [],
      })
      dismissAndTeardown()
      ctx.logDecision(
        { decision: 'accept', source: { type: 'user', permanent: false } },
        { permissionPromptStartTimeMs },
      )
      resolveOnce(
        ctx.handleUserAllow(
          updatedInput,
          [],
          undefined,
          permissionPromptStartTimeMs,
          undefined,
          permissionResult.decisionReason,
        ),
      )
    })
    .catch(error => {
      if (ctx.toolUseContext.abortController.signal.aborted) return
      logForDebugging(
        `IDE diff view failed: ${error instanceof Error ? error.message : String(error)}`,
        { level: 'error' },
      )
      logFeatureSad('ide_diff_view', 'ide_diff_view_failed')
    })
  return { closeTab }
}
