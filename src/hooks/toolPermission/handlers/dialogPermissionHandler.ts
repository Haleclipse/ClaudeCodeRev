/**
 * Interactive permission dispatch: every tool is asked through the dialog
 * channel.
 */
import { feature } from 'bun:bundle'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from 'src/services/analytics/index.js'
import { sanitizeToolNameForAnalytics } from 'src/services/analytics/metadata.js'
import { logForDebugging } from 'src/utils/debug.js'
import { askUserQuestionPermissionDialog } from '../../../dialogs/askUserQuestionPermissionKind.js'
import { bashPermissionDialog } from '../../../dialogs/bashPermissionKind.js'
import type { DialogContract } from '../../../dialogs/dialogContract.js'
import { enterPlanModePermissionDialog } from '../../../dialogs/enterPlanModePermissionKind.js'
import { exitPlanModePermissionDialog } from '../../../dialogs/exitPlanModePermissionKind.js'
import { filePermissionDialog } from '../../../dialogs/filePermissionKind.js'
import {
  buildFilePermissionDescriptor,
  buildSedEditPermissionDescriptor,
  type FileUnaryEvent,
  getFileToolUnaryEvent,
  getPermissionFilePath,
  getSedEditUnaryEvent,
  isFilePermissionTool,
} from '../../../dialogs/filePermissionPayload.js'
import { monitorPermissionDialog } from '../../../dialogs/monitorPermissionKind.js'
import { permissionPromptDialog } from '../../../dialogs/permissionPromptKind.js'
import {
  buildAskUserQuestionPermissionPayload,
  buildBashPermissionPayload,
  buildExitPlanModePermissionPayload,
  buildMonitorPermissionPayload,
  buildPermissionPromptPayload,
  buildPowerShellPermissionPayload,
  buildReviewArtifactPermissionPayload,
  buildSkillPermissionPayload,
  buildWebFetchPermissionPayload,
  buildWorkflowPermissionPayload,
  type PermissionDialogResult,
  type PermissionPromptPayloadParams,
} from '../../../dialogs/permissionPromptPayload.js'
import { powerShellPermissionDialog } from '../../../dialogs/powerShellPermissionKind.js'
import { skillPermissionDialog } from '../../../dialogs/skillPermissionKind.js'
import { webFetchPermissionDialog } from '../../../dialogs/webFetchPermissionKind.js'
import type { Tool } from '../../../Tool.js'
import { AskUserQuestionTool } from '../../../tools/AskUserQuestionTool/AskUserQuestionTool.js'
import { BashTool } from '../../../tools/BashTool/BashTool.js'
// Side-effect import; no visible usage.
import '../../../tools/BashTool/bashPermissions.js'
import { parseSedEditCommand } from '../../../tools/BashTool/sedEditParser.js'
import { EnterPlanModeTool } from '../../../tools/EnterPlanModeTool/EnterPlanModeTool.js'
import { ExitPlanModeV2Tool } from '../../../tools/ExitPlanModeTool/ExitPlanModeV2Tool.js'
import { PowerShellTool } from '../../../tools/PowerShellTool/PowerShellTool.js'
import { SkillTool } from '../../../tools/SkillTool/SkillTool.js'
import { WebFetchTool } from '../../../tools/WebFetchTool/WebFetchTool.js'
import { getPermissionContext } from '../../../utils/contextLayers.js'
import { env } from '../../../utils/env.js'
import { errorMessage } from '../../../utils/errors.js'
import type {
  PermissionAskDecision,
  PermissionDecision,
} from '../../../utils/permissions/PermissionResult.js'
import { hasPermissionsToUseTool } from '../../../utils/permissions/permissions.js'
import { SandboxManager } from '../../../utils/sandbox/sandbox-adapter.js'
import { logUnaryEvent } from '../../../utils/unaryLogging.js'
import {
  getIdeDiffEligibility,
  startIdeDiffRace,
} from '../ideDiffRacer.js'
import {
  createResolveOnce,
  getPendingActionLabel,
  type ResolveOnce,
} from '../PermissionContext.js'
import { needsInputSignal } from '../permissionQueueSignal.js'
import {
  handleInteractivePermission,
  type InteractivePermissionParams,
} from './interactiveHandler.js'
import { permissionModeChangedSignal } from './permissionModeSignal.js'

type DialogRoute<Payload> = {
  dialog: DialogContract<Payload, PermissionDialogResult>
  buildDescriptor: (state: {
    input: Record<string, unknown>
    permissionResult: PermissionAskDecision
  }) => Payload
  /** The unary event of the prompt, when not the default tool use one */
  unaryEvent?: FileUnaryEvent
  /** Hands racers answering elsewhere (the IDE) the ways to close the dialog */
  onRacersReady?: (racers: DialogRacers) => void
}

type DialogRacers = {
  dismissAndTeardown: () => void
  notifyBridge: ReturnType<
    typeof handleInteractivePermission
  >['notifyBridgeAndTeardown']
  isReprompted: () => boolean
  addTeardown: (teardown: () => void) => void
}

// The dialog and payload of the tools that have their own dialog
type ToolDialogEntry<Payload = any> = {
  matches: (tool: Tool) => boolean
  dialog: DialogContract<Payload, PermissionDialogResult>
  build: (params: PermissionPromptPayloadParams) => Payload
}

// Always null, so the last two TOOL_DIALOGS entries are never added
const reviewArtifactTool = null as Tool | null
const reviewArtifactDialog = null as DialogContract<
  unknown,
  PermissionDialogResult
> | null
const workflowTool = null as Tool | null
const workflowDialog = null as DialogContract<
  unknown,
  PermissionDialogResult
> | null

/* eslint-disable @typescript-eslint/no-require-imports */
const MonitorTool = feature('MONITOR_TOOL')
  ? (
      require('../../../tools/MonitorTool/MonitorTool.js') as typeof import('../../../tools/MonitorTool/MonitorTool.js')
    ).MonitorTool
  : null
/* eslint-enable @typescript-eslint/no-require-imports */

function toolDialogEntry<Payload>(
  entry: ToolDialogEntry<Payload>,
): ToolDialogEntry<Payload> {
  return entry
}

export function findToolDialog(tool: Tool): ToolDialogEntry | undefined {
  return TOOL_DIALOGS.find(entry => entry.matches(tool))
}

const TOOL_DIALOGS: ToolDialogEntry[] = [
  toolDialogEntry({
    matches: tool => tool === WebFetchTool,
    dialog: webFetchPermissionDialog,
    build: buildWebFetchPermissionPayload,
  }),
  toolDialogEntry({
    matches: tool => (tool as unknown) === AskUserQuestionTool,
    dialog: askUserQuestionPermissionDialog,
    build: buildAskUserQuestionPermissionPayload,
  }),
  toolDialogEntry({
    matches: tool => (tool as unknown) === EnterPlanModeTool,
    dialog: enterPlanModePermissionDialog,
    build: buildPermissionPromptPayload,
  }),
  toolDialogEntry({
    matches: tool => tool === ExitPlanModeV2Tool,
    dialog: exitPlanModePermissionDialog,
    build: buildExitPlanModePermissionPayload,
  }),
  toolDialogEntry({
    matches: tool => (tool as unknown) === SkillTool,
    dialog: skillPermissionDialog,
    build: buildSkillPermissionPayload,
  }),
  ...[], // Gated; contents not visible.
  toolDialogEntry({
    matches: tool => (tool as unknown) === PowerShellTool,
    dialog: powerShellPermissionDialog,
    build: buildPowerShellPermissionPayload,
  }),
  toolDialogEntry({
    matches: tool => tool === MonitorTool,
    dialog: monitorPermissionDialog,
    build: buildMonitorPermissionPayload,
  }),
  ...(reviewArtifactTool !== null && reviewArtifactDialog !== null
    ? [
        toolDialogEntry({
          matches: tool => tool === reviewArtifactTool,
          dialog: reviewArtifactDialog,
          build: buildReviewArtifactPermissionPayload,
        }),
      ]
    : []),
  ...(workflowTool !== null && workflowDialog !== null
    ? [
        toolDialogEntry({
          matches: tool => tool === workflowTool,
          dialog: workflowDialog,
          build: buildWorkflowPermissionPayload,
        }),
      ]
    : []),
]

type DialogPermissionParams = Omit<
  InteractivePermissionParams,
  | 'displayInput'
  | 'permissionPromptStartTimeMs'
  | 'claim'
  | 'isResolved'
  | 'onWin'
  | 'onReprompt'
>

/**
 * Handles the interactive (main-agent) permission flow.
 *
 * Every tool is asked through the dialog channel (toolUseContext.requestDialog),
 * each with the dialog for its kind; without the channel nothing is asked. The
 * tools that have no dialog of their own get the generic prompt.
 *
 * Runs permission hooks and the remote relays asynchronously in the
 * background, racing them against user interaction. Uses a resolve-once guard
 * to prevent multiple resolutions.
 *
 * This function does NOT return a Promise -- it sets up callbacks that
 * eventually call `resolve()` to resolve the outer promise owned by
 * the caller.
 */
function dispatchInteractivePermission(
  params: DialogPermissionParams,
  resolve: (decision: PermissionDecision) => void,
): void {
  const { ctx, description, result, awaitAutomatedChecksBeforeDialog } = params

  const { resolve: resolveOnce, isResolved, claim } = createResolveOnce(resolve)
  const resolver = { resolve: resolveOnce, isResolved, claim }
  const toolDialog = findToolDialog(ctx.tool)
  if (toolDialog !== undefined) {
    handleDialogPermission(params, resolver, {
      dialog: toolDialog.dialog,
      buildDescriptor: ({ input, permissionResult }) =>
        toolDialog.build({
          tool: ctx.tool,
          input,
          description,
          toolUseID: ctx.toolUseID,
          permissionResult,
          assistantMessage: ctx.assistantMessage,
          theme: 'dark',
        }),
    })
    return
  }
  if (isFilePermissionTool(ctx.tool)) {
    const toolInput = result.updatedInput ?? ctx.input
    const filePath = getPermissionFilePath(ctx.tool, toolInput)
    if (filePath !== null) {
      const eligibility = getIdeDiffEligibility(
        ctx.tool,
        toolInput,
        ctx.toolUseContext,
      )
      const permissionPromptStartTimeMs = Date.now()
      let racers: DialogRacers | undefined
      handleDialogPermission(params, resolver, {
        dialog: filePermissionDialog,
        buildDescriptor: ({ input, permissionResult }) => {
          const path = getPermissionFilePath(ctx.tool, input) ?? filePath
          const payload = buildFilePermissionDescriptor({
            tool: ctx.tool,
            input,
            description,
            toolUseID: ctx.toolUseID,
            permissionResult,
            assistantMessage: ctx.assistantMessage,
            theme: 'dark',
            filePath: path,
          })
          // After a hook rewrote the input, the IDE diff is out of date
          if (eligibility !== null && racers?.isReprompted() !== true) {
            return {
              ...payload,
              showingDiffInIDE: true,
              ideName: eligibility.ideName,
            }
          }
          return payload
        },
        unaryEvent: getFileToolUnaryEvent(ctx.tool, toolInput, filePath),
        onRacersReady: ready => {
          racers = ready
          if (eligibility === null) return
          const { closeTab } = startIdeDiffRace({
            ctx,
            tool: ctx.tool,
            input: toolInput,
            permissionResult: result,
            permissionPromptStartTimeMs,
            eligibility,
            claim: resolver.claim,
            notifyBridge: ready.notifyBridge,
            dismissAndTeardown: ready.dismissAndTeardown,
            resolveOnce: resolver.resolve,
          })
          ready.addTeardown(closeTab)
        },
      })
      return
    }
    handleDialogPermission(params, resolver, {
      dialog: permissionPromptDialog,
      buildDescriptor: ({ input, permissionResult }) =>
        buildPermissionPromptPayload({
          tool: ctx.tool,
          input,
          description,
          toolUseID: ctx.toolUseID,
          permissionResult,
          assistantMessage: ctx.assistantMessage,
          theme: 'dark',
        }),
    })
    return
  }
  if ((ctx.tool as unknown) === BashTool) {
    const toolInput = result.updatedInput ?? ctx.input
    const command =
      typeof toolInput.command === 'string' ? toolInput.command : ''
    const sedInfo = parseSedEditCommand(command)
    if (sedInfo !== null) {
      handleDialogPermission(params, resolver, {
        dialog: filePermissionDialog,
        buildDescriptor: ({ input, permissionResult }) => {
          const inputCommand =
            typeof input.command === 'string' ? input.command : ''
          const inputSedInfo = parseSedEditCommand(inputCommand) ?? sedInfo
          return buildSedEditPermissionDescriptor({
            tool: ctx.tool,
            input,
            description,
            toolUseID: ctx.toolUseID,
            permissionResult,
            assistantMessage: ctx.assistantMessage,
            theme: 'dark',
            sedInfo: inputSedInfo,
          })
        },
        unaryEvent: getSedEditUnaryEvent(sedInfo.filePath),
      })
      return
    }
    const toolPermissionContext = getPermissionContext(ctx.toolUseContext)
    handleDialogPermission(params, resolver, {
      dialog: bashPermissionDialog,
      buildDescriptor: ({ input, permissionResult }) =>
        buildBashPermissionPayload({
          tool: ctx.tool,
          input,
          description,
          toolUseID: ctx.toolUseID,
          permissionResult,
          assistantMessage: ctx.assistantMessage,
          theme: 'dark',
          classifierState: 'none',
          toolPermissionContext,
        }),
    })
    return
  }
  handleDialogPermission(params, resolver, {
    dialog: permissionPromptDialog,
    buildDescriptor: ({ input, permissionResult }) =>
      buildPermissionPromptPayload({
        tool: ctx.tool,
        input,
        description,
        toolUseID: ctx.toolUseID,
        permissionResult,
        assistantMessage: ctx.assistantMessage,
        theme: 'dark',
      }),
  })
}

/**
 * Asks through the dialog channel. Hooks and the remote relays race the dialog:
 * whichever answers first closes it, and a hook that rewrites the input reopens
 * it with the new input. While it is open, a permission mode or rule change
 * that now allows the tool closes it.
 */
function handleDialogPermission<Payload>(
  params: DialogPermissionParams,
  resolver: ResolveOnce<PermissionDecision>,
  route: DialogRoute<Payload>,
): void {
  const {
      ctx,
      description,
      result,
      awaitAutomatedChecksBeforeDialog,
      bridgeCallbacks,
      channelCallbacks,
    } = params,
    { resolve, isResolved, claim } = resolver
  const dialogRequest = ctx.toolUseContext.requestDialog
  if (dialogRequest === undefined) return
  const requestDialog = dialogRequest

  const permissionPromptStartTimeMs = Date.now()
  let displayInput = result.updatedInput ?? ctx.input
  let decisionReason = result.decisionReason
  let permissionResult: PermissionAskDecision = result
  // Counts the dialogs opened: only the latest one's answer is taken
  let generation = 0
  let dialogController: AbortController | undefined
  let teardowns: (() => void)[] = []

  function runTeardowns(): void {
    if (teardowns.length === 0) return
    const pendingTeardowns = teardowns.splice(0, teardowns.length)
    for (const teardown of pendingTeardowns) {
      try {
        teardown()
      } catch (error) {
        logForDebugging(`Dialog teardown failed: ${errorMessage(error)}`, {
          level: 'error',
        })
      }
    }
  }

  let requestLogged = false
  const unaryEvent = route.unaryEvent ?? {
    completion_type: 'tool_use_single' as const,
    language_name: 'none',
  }
  const abortSignal = ctx.toolUseContext.abortController.signal

  function logShownOnce(): void {
    if (requestLogged) return
    requestLogged = true
    const permissionMode = getPermissionContext(ctx.toolUseContext).mode
    ctx.toolUseContext.applyAttributionOp({
      kind: 'incrementPermissionPrompt',
    })
    logEvent('tengu_tool_use_show_permission_request', {
      messageID:
        ctx.messageId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      toolName: sanitizeToolNameForAnalytics(ctx.tool.name),
      isMcp: ctx.tool.isMcp ?? false,
      decisionReasonType: permissionResult.decisionReason
        ?.type as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      sandboxEnabled: SandboxManager.isSandboxingEnabled(),
      permissionMode:
        permissionMode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    void logUnaryEvent({
      completion_type: unaryEvent.completion_type,
      event: 'response',
      metadata: {
        language_name: unaryEvent.language_name,
        message_id: ctx.assistantMessage.message.id,
        platform: env.platform,
      },
    })
  }

  function logAnswer(event: 'accept' | 'reject'): void {
    void logUnaryEvent({
      completion_type: unaryEvent.completion_type,
      event,
      metadata: {
        language_name: unaryEvent.language_name,
        message_id: ctx.assistantMessage.message.id,
        platform: env.platform,
      },
    })
  }

  function dismissAndTeardown(): void {
    dialogController?.abort()
    needsInputSignal.emit(null)
    unsubscribeModeChanges()
    runTeardowns()
  }

  const { notifyBridgeAndTeardown } = handleInteractivePermission({
    ctx,
    description,
    result,
    displayInput,
    permissionPromptStartTimeMs,
    awaitAutomatedChecksBeforeDialog,
    bridgeCallbacks,
    channelCallbacks,
    claim,
    isResolved,
    onWin(decision) {
      dismissAndTeardown()
      resolve(decision)
    },
    onReprompt(input, reason, reprompted) {
      displayInput = input
      decisionReason = reason
      permissionResult = reprompted
      dialogController?.abort()
      runTeardowns()
      openDialog()
    },
  })
  const unsubscribeModeChanges = permissionModeChangedSignal.subscribe(() => {
    if (isResolved()) return
    void hasPermissionsToUseTool(
      ctx.tool,
      ctx.input,
      ctx.toolUseContext,
      ctx.assistantMessage,
      ctx.toolUseID,
    ).then(freshResult => {
      if (freshResult.behavior !== 'allow') return
      if (!claim()) return
      unsubscribeModeChanges()
      notifyBridgeAndTeardown()
      dialogController?.abort()
      needsInputSignal.emit(null)
      runTeardowns()
      ctx.logDecision({ decision: 'accept', source: 'config' })
      resolve(ctx.buildAllow(freshResult.updatedInput ?? ctx.input))
    })
  })

  function openDialog(): void {
    const current = ++generation
    const controller = new AbortController()
    dialogController = controller
    const onAbort = (): void => controller.abort()
    abortSignal.addEventListener('abort', onAbort, { once: true })
    const payload = route.buildDescriptor({
      input: displayInput,
      permissionResult,
    })
    logShownOnce()
    needsInputSignal.emit(
      getPendingActionLabel({ tool: ctx.tool, input: displayInput }),
    )
    void requestDialog(route.dialog, payload, {
      signal: controller.signal,
    }).then(answer => {
      abortSignal.removeEventListener('abort', onAbort)
      if (current !== generation) return
      if (!claim()) return
      settle(answer)
    })
  }

  function settle(answer: PermissionDialogResult): void {
    needsInputSignal.emit(null)
    unsubscribeModeChanges()
    runTeardowns()
    switch (answer.behavior) {
      case 'allow': {
        notifyBridgeAndTeardown({
          behavior: 'allow',
          updatedInput: answer.updatedInput,
          updatedPermissions: answer.permissionUpdates ?? [],
        })
        logAnswer('accept')
        resolve(
          ctx.handleUserAllow(
            answer.updatedInput,
            answer.permissionUpdates ?? [],
            answer.feedback,
            permissionPromptStartTimeMs,
            answer.contentBlocks,
            decisionReason,
          ),
        )
        return
      }
      case 'deny': {
        notifyBridgeAndTeardown({
          behavior: 'deny',
          message: answer.feedback ?? 'User denied permission',
        })
        logAnswer('reject')
        ctx.logDecision(
          {
            decision: 'reject',
            source: { type: 'user_reject', hasFeedback: !!answer.feedback },
          },
          { permissionPromptStartTimeMs, input: displayInput },
        )
        resolve(
          ctx.cancelAndAbort(answer.feedback, undefined, answer.contentBlocks),
        )
        return
      }
      case 'cancelled': {
        notifyBridgeAndTeardown({ behavior: 'deny', message: 'User aborted' })
        logAnswer('reject')
        ctx.logCancelled()
        ctx.logDecision(
          { decision: 'reject', source: { type: 'user_abort' } },
          { permissionPromptStartTimeMs, input: displayInput },
        )
        resolve(ctx.cancelAndAbort(undefined, true))
        return
      }
    }
  }

  route.onRacersReady?.({
    dismissAndTeardown,
    notifyBridge: notifyBridgeAndTeardown,
    isReprompted: () => generation > 1,
    addTeardown: teardown => {
      teardowns.push(teardown)
    },
  })
  openDialog()
}

export { dispatchInteractivePermission }
