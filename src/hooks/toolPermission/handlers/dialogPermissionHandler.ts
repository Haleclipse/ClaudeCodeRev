/**
 * Interactive permission dispatch: the dialog channel for WebFetch and for
 * tools without their own permission UI, the confirm queue otherwise.
 */
import { feature } from 'bun:bundle'
import type { ContentBlockParam } from '@anthropic-ai/sdk/resources/messages.mjs'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from 'src/services/analytics/index.js'
import { sanitizeToolNameForAnalytics } from 'src/services/analytics/metadata.js'
import { logForDebugging } from 'src/utils/debug.js'
import type { DialogContract } from '../../../dialogs/dialogContract.js'
import { permissionPromptDialog } from '../../../dialogs/permissionPromptKind.js'
import {
  buildPermissionPromptPayload,
  buildWebFetchPermissionPayload,
  type PermissionDialogResult,
} from '../../../dialogs/permissionPromptPayload.js'
import { webFetchPermissionDialog } from '../../../dialogs/webFetchPermissionKind.js'
import { getTerminalFocused } from '../../../ink/terminal-focus-state.js'
import { executeAsyncClassifierCheck } from '../../../tools/BashTool/bashPermissions.js'
import { BASH_TOOL_NAME } from '../../../tools/BashTool/toolName.js'
import { WebFetchTool } from '../../../tools/WebFetchTool/WebFetchTool.js'
import {
  clearClassifierChecking,
  setClassifierApproval,
  setClassifierChecking,
  setYoloClassifierApproval,
} from '../../../utils/classifierApprovals.js'
import { env } from '../../../utils/env.js'
import { errorMessage } from '../../../utils/errors.js'
import type {
  PermissionAskDecision,
  PermissionDecision,
} from '../../../utils/permissions/PermissionResult.js'
import type { PermissionUpdate } from '../../../utils/permissions/PermissionUpdateSchema.js'
import { hasPermissionsToUseTool } from '../../../utils/permissions/permissions.js'
import { SandboxManager } from '../../../utils/sandbox/sandbox-adapter.js'
import { logUnaryEvent } from '../../../utils/unaryLogging.js'
import { hasDedicatedPermissionUI } from '../hasDedicatedPermissionUI.js'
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

type DialogRoute<Payload> = {
  dialog: DialogContract<Payload, PermissionDialogResult>
  buildDescriptor: (state: {
    input: Record<string, unknown>
    permissionResult: PermissionAskDecision
  }) => Payload
}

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
 * With a dialog channel (toolUseContext.requestDialog), WebFetch and the tools
 * without their own permission UI are asked through it. Everything else is
 * pushed to the confirm queue with callbacks: onAbort, onAllow, onReject,
 * recheckPermission, onUserInteraction.
 *
 * Runs permission hooks, the remote relays and the bash classifier check
 * asynchronously in the background, racing them against user interaction. Uses
 * a resolve-once guard and `userInteracted` flag to prevent multiple
 * resolutions.
 *
 * This function does NOT return a Promise -- it sets up callbacks that
 * eventually call `resolve()` to resolve the outer promise owned by
 * the caller.
 */
function dispatchInteractivePermission(
  params: DialogPermissionParams,
  resolve: (decision: PermissionDecision) => void,
): void {
  const {
    ctx,
    description,
    result,
    awaitAutomatedChecksBeforeDialog,
    bridgeCallbacks,
    channelCallbacks,
  } = params

  const { resolve: resolveOnce, isResolved, claim } = createResolveOnce(resolve)

  if (ctx.toolUseContext.requestDialog !== undefined) {
    const resolver = { resolve: resolveOnce, isResolved, claim }
    if (ctx.tool === WebFetchTool) {
      handleDialogPermission(params, resolver, {
        dialog: webFetchPermissionDialog,
        buildDescriptor: ({ input, permissionResult }) =>
          buildWebFetchPermissionPayload({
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
    if (!hasDedicatedPermissionUI(ctx.tool)) {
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
  }

  let userInteracted = false
  let checkmarkTransitionTimer: ReturnType<typeof setTimeout> | undefined
  // Hoisted so onDismissCheckmark (Esc during checkmark window) can also
  // remove the abort listener — not just the timer callback.
  let checkmarkAbortHandler: (() => void) | undefined

  const permissionPromptStartTimeMs = Date.now()
  const displayInput = result.updatedInput ?? ctx.input
  const { setClassifierApprovals } = ctx.toolUseContext
  // Replaced when a PermissionRequest hook rewrote the input and an ask rule
  // matched it, keeping the dialog open.
  let decisionReason = result.decisionReason
  let currentInput = displayInput

  function clearClassifierIndicator(): void {
    if (feature('BASH_CLASSIFIER')) {
      ctx.updateQueueItem({ classifierCheckInProgress: false })
    }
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
      ctx.removeFromQueue()
      resolveOnce(decision)
    },
    onReprompt(input, reason) {
      userInteracted = true
      decisionReason = reason
      currentInput = input
    },
  })

  ctx.pushToQueue({
    assistantMessage: ctx.assistantMessage,
    tool: ctx.tool,
    description,
    input: displayInput,
    toolUseContext: ctx.toolUseContext,
    toolUseID: ctx.toolUseID,
    permissionResult: result,
    permissionPromptStartTimeMs,
    ...(feature('BASH_CLASSIFIER')
      ? {
          classifierCheckInProgress:
            !!result.pendingClassifierCheck &&
            !awaitAutomatedChecksBeforeDialog,
        }
      : {}),
    onUserInteraction() {
      // Called when user starts interacting with the permission dialog
      // (e.g., arrow keys, tab, typing feedback)
      // Hide the classifier indicator since auto-approve is no longer possible
      //
      // Grace period: ignore interactions in the first 200ms to prevent
      // accidental keypresses from canceling the classifier prematurely
      const GRACE_PERIOD_MS = 200
      if (Date.now() - permissionPromptStartTimeMs < GRACE_PERIOD_MS) {
        return
      }
      userInteracted = true
      clearClassifierChecking(setClassifierApprovals, ctx.toolUseID)
      clearClassifierIndicator()
    },
    onDismissCheckmark() {
      if (checkmarkTransitionTimer) {
        clearTimeout(checkmarkTransitionTimer)
        checkmarkTransitionTimer = undefined
        if (checkmarkAbortHandler) {
          ctx.toolUseContext.abortController.signal.removeEventListener(
            'abort',
            checkmarkAbortHandler,
          )
          checkmarkAbortHandler = undefined
        }
        ctx.removeFromQueue()
      }
    },
    onAbort() {
      if (!claim()) return
      notifyBridgeAndTeardown({ behavior: 'deny', message: 'User aborted' })
      ctx.logCancelled()
      ctx.logDecision(
        { decision: 'reject', source: { type: 'user_abort' } },
        { permissionPromptStartTimeMs, input: currentInput },
      )
      resolveOnce(ctx.cancelAndAbort(undefined, true))
    },
    onAllow(
      updatedInput,
      permissionUpdates: PermissionUpdate[],
      feedback?: string,
      contentBlocks?: ContentBlockParam[],
    ) {
      if (!claim()) return // atomic check-and-mark

      notifyBridgeAndTeardown({
        behavior: 'allow',
        updatedInput,
        updatedPermissions: permissionUpdates,
      })

      resolveOnce(
        ctx.handleUserAllow(
          updatedInput,
          permissionUpdates,
          feedback,
          permissionPromptStartTimeMs,
          contentBlocks,
          decisionReason,
        ),
      )
    },
    onReject(feedback?: string, contentBlocks?: ContentBlockParam[]) {
      if (!claim()) return

      notifyBridgeAndTeardown({
        behavior: 'deny',
        message: feedback ?? 'User denied permission',
      })

      ctx.logDecision(
        {
          decision: 'reject',
          source: { type: 'user_reject', hasFeedback: !!feedback },
        },
        { permissionPromptStartTimeMs, input: currentInput },
      )
      resolveOnce(ctx.cancelAndAbort(feedback, undefined, contentBlocks))
    },
    async recheckPermission() {
      if (isResolved()) return
      const freshResult = await hasPermissionsToUseTool(
        ctx.tool,
        ctx.input,
        ctx.toolUseContext,
        ctx.assistantMessage,
        ctx.toolUseID,
      )
      if (freshResult.behavior === 'allow') {
        // claim() (atomic check-and-mark), not isResolved() — the async
        // hasPermissionsToUseTool call above opens a window where CCR
        // could have responded in flight. Matches onAllow/onReject/hook
        // paths. cancelRequest tells CCR to dismiss its prompt — without
        // it, the web UI shows a stale prompt for a tool that's already
        // executing (particularly visible when recheck is triggered by
        // a CCR-initiated mode switch, the very case this callback exists
        // for after useReplBridge started calling it).
        if (!claim()) return
        notifyBridgeAndTeardown()
        ctx.removeFromQueue()
        ctx.logDecision({ decision: 'accept', source: 'config' })
        resolveOnce(ctx.buildAllow(freshResult.updatedInput ?? ctx.input))
      }
    },
  })

  // Execute bash classifier check asynchronously (if applicable)
  if (
    feature('BASH_CLASSIFIER') &&
    result.pendingClassifierCheck &&
    ctx.tool.name === BASH_TOOL_NAME &&
    !awaitAutomatedChecksBeforeDialog
  ) {
    // UI indicator for "classifier running" — set here (not in
    // toolExecution.ts) so commands that auto-allow via prefix rules
    // don't flash the indicator for a split second before allow returns.
    setClassifierChecking(setClassifierApprovals, ctx.toolUseID)
    void executeAsyncClassifierCheck(
      result.pendingClassifierCheck,
      ctx.toolUseContext.abortController.signal,
      ctx.toolUseContext.options.isNonInteractiveSession,
      {
        shouldContinue: () => !isResolved() && !userInteracted,
        onComplete: () => {
          clearClassifierChecking(setClassifierApprovals, ctx.toolUseID)
          clearClassifierIndicator()
        },
        onAllow: decisionReason => {
          if (!claim()) return
          notifyBridgeAndTeardown()
          clearClassifierChecking(setClassifierApprovals, ctx.toolUseID)

          const matchedRule =
            decisionReason.type === 'classifier'
              ? (decisionReason.reason.match(
                  /^Allowed by prompt rule: "(.+)"$/,
                )?.[1] ?? decisionReason.reason)
              : undefined

          // Show auto-approved transition with dimmed options
          if (feature('TRANSCRIPT_CLASSIFIER')) {
            ctx.updateQueueItem({
              classifierCheckInProgress: false,
              classifierAutoApproved: true,
              classifierMatchedRule: matchedRule,
            })
          }

          if (
            feature('TRANSCRIPT_CLASSIFIER') &&
            decisionReason.type === 'classifier'
          ) {
            if (decisionReason.classifier === 'auto-mode') {
              setYoloClassifierApproval(
                setClassifierApprovals,
                ctx.toolUseID,
                decisionReason.reason,
              )
            } else if (matchedRule) {
              setClassifierApproval(setClassifierApprovals, ctx.toolUseID, matchedRule)
            }
          }

          ctx.logDecision(
            { decision: 'accept', source: { type: 'classifier' } },
            { permissionPromptStartTimeMs },
          )
          resolveOnce(ctx.buildAllow(ctx.input, { decisionReason }))

          // Keep checkmark visible, then remove dialog.
          // 3s if terminal is focused (user can see it), 1s if not.
          // User can dismiss early with Esc via onDismissCheckmark.
          const signal = ctx.toolUseContext.abortController.signal
          checkmarkAbortHandler = () => {
            if (checkmarkTransitionTimer) {
              clearTimeout(checkmarkTransitionTimer)
              checkmarkTransitionTimer = undefined
              // Sibling Bash error can fire this (StreamingToolExecutor
              // cascades via siblingAbortController) — must drop the
              // cosmetic ✓ dialog or it blocks the next queued item.
              ctx.removeFromQueue()
            }
          }
          const checkmarkMs = getTerminalFocused() ? 3000 : 1000
          checkmarkTransitionTimer = setTimeout(() => {
            checkmarkTransitionTimer = undefined
            if (checkmarkAbortHandler) {
              signal.removeEventListener('abort', checkmarkAbortHandler)
              checkmarkAbortHandler = undefined
            }
            ctx.removeFromQueue()
          }, checkmarkMs)
          signal.addEventListener('abort', checkmarkAbortHandler, {
            once: true,
          })
        },
      },
    ).catch(error => {
      // Log classifier API errors for debugging but don't propagate them as interruptions
      // These errors can be network failures, rate limits, or model issues - not user cancellations
      logForDebugging(`Async classifier check failed: ${errorMessage(error)}`, {
        level: 'error',
      })
    })
  }
}

/**
 * Asks through the dialog channel. Hooks and the remote relays race the dialog:
 * whichever answers first closes it, and a hook that rewrites the input reopens
 * it with the new input.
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
  let requestLogged = false
  const abortSignal = ctx.toolUseContext.abortController.signal

  function logShownOnce(): void {
    if (requestLogged) return
    requestLogged = true
    const permissionMode = ctx.toolUseContext.getToolPermissionContext().mode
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
      completion_type: 'tool_use_single',
      event: 'response',
      metadata: {
        language_name: 'none',
        message_id: ctx.assistantMessage.message.id,
        platform: env.platform,
      },
    })
  }

  function logAnswer(event: 'accept' | 'reject'): void {
    void logUnaryEvent({
      completion_type: 'tool_use_single',
      event,
      metadata: {
        language_name: 'none',
        message_id: ctx.assistantMessage.message.id,
        platform: env.platform,
      },
    })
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
      dialogController?.abort()
      needsInputSignal.emit(null)
      resolve(decision)
    },
    onReprompt(input, reason, reprompted) {
      displayInput = input
      decisionReason = reason
      permissionResult = reprompted
      dialogController?.abort()
      openDialog()
    },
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
      getPendingActionLabel({ tool: ctx.tool, input: displayInput } as never),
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
            undefined,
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
        resolve(ctx.cancelAndAbort(answer.feedback))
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

  openDialog()
}

export { dispatchInteractivePermission }
