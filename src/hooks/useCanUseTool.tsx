import { feature } from 'bun:bundle'
import { APIUserAbortError } from '@anthropic-ai/sdk'
import * as React from 'react'
import { useCallback } from 'react'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from 'src/services/analytics/index.js'
import { sanitizeToolNameForAnalytics } from 'src/services/analytics/metadata.js'
import {
  type AutoModeDenial,
  useAutoModeDenials,
} from '../context/autoModeDenials.js'
import { useNotifications } from '../context/notifications.js'
import { Text, useClock } from '../ink.js'
import { useSetAppState } from '../state/appStoreContext.js'
import type {
  ToolPermissionContext,
  Tool as ToolType,
  ToolUseContext,
} from '../Tool.js'
import {
  consumeSpeculativeClassifierCheck,
  peekSpeculativeClassifierCheck,
} from '../tools/BashTool/bashPermissions.js'
import { getPermissionContext } from '../utils/contextLayers.js'
import { BASH_TOOL_NAME } from '../tools/BashTool/toolName.js'
import type { AssistantMessage } from '../types/message.js'
import {
  clearClassifierChecking,
  createClassifierApprovalsSetter,
  setClassifierApproval,
  setYoloClassifierApproval,
} from '../utils/classifierApprovals.js'
import { logForDebugging } from '../utils/debug.js'
import { AbortError } from '../utils/errors.js'
import { logError } from '../utils/log.js'
import type { PermissionDecision } from '../utils/permissions/PermissionResult.js'
import { hasPermissionsToUseToolWithSink } from '../utils/permissions/permissions.js'
import { SHELL_TOOL_NAMES } from '../utils/shell/shellToolUtils.js'
import { jsonStringify } from '../utils/slowOperations.js'
import { handleCoordinatorPermission } from './toolPermission/handlers/coordinatorHandler.js'
import { dispatchInteractivePermission } from './toolPermission/handlers/dialogPermissionHandler.js'
import { handleSwarmWorkerPermission } from './toolPermission/handlers/swarmWorkerHandler.js'
import { createPermissionContext } from './toolPermission/PermissionContext.js'
import { logPermissionDecision } from './toolPermission/permissionLogging.js'

export type CanUseToolFn<
  Input extends Record<string, unknown> = Record<string, unknown>,
> = (
  tool: ToolType,
  input: Input,
  toolUseContext: ToolUseContext,
  assistantMessage: AssistantMessage,
  toolUseID: string,
  forceDecision?: PermissionDecision<Input>,
) => Promise<PermissionDecision<Input>>

// Key of a denied call: the command for shell tools, the whole input for other
// tools
function denialInputKey(
  toolName: string,
  input: Record<string, unknown>,
): string {
  return SHELL_TOOL_NAMES.includes(toolName)
    ? jsonStringify({ command: input.command })
    : jsonStringify(input)
}

function useCanUseTool(
  setToolPermissionContext: (context: ToolPermissionContext) => void,
): CanUseToolFn {
  const clock = useClock()
  const { recordDenial, getDenials, removeDenial } = useAutoModeDenials()
  const { addNotification } = useNotifications()
  const setClassifierApprovals = createClassifierApprovalsSetter(
    useSetAppState(),
  )
  return useCallback<CanUseToolFn>(
    async (
      tool,
      input,
      toolUseContext,
      assistantMessage,
      toolUseID,
      forceDecision,
    ) => {
      // A recent auto mode denial of this same call, if there is one
      let priorDenial: AutoModeDenial | undefined
      if (feature('TRANSCRIPT_CLASSIFIER')) {
        const denials = getDenials()
        if (denials.length > 0) {
          const inputKey = denialInputKey(tool.name, input)
          priorDenial = denials.find(
            d => d.toolName === tool.name && d.inputKey === inputKey,
          )
        }
      }
      const decision = new Promise<PermissionDecision>(resolve => {
        const ctx = createPermissionContext(
          tool,
          input,
          toolUseContext,
          assistantMessage,
          toolUseID,
          setToolPermissionContext,
          setClassifierApprovals,
        )

        if (ctx.resolveIfAborted(resolve)) return

        const decisionPromise =
          forceDecision !== undefined
            ? Promise.resolve(forceDecision)
            : hasPermissionsToUseToolWithSink(
                tool,
                input,
                toolUseContext,
                assistantMessage,
                toolUseID,
                addNotification,
                setClassifierApprovals,
              )

        return decisionPromise
          .then(async result => {
            // [ANT-ONLY] Log all tool permission decisions with tool name and args
            if ("external" === 'ant') {
              logEvent('tengu_internal_tool_permission_decision', {
                toolName: sanitizeToolNameForAnalytics(tool.name),
                behavior:
                  result.behavior as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
                // Note: input contains code/filepaths, only log for ants
                input: jsonStringify(
                  input,
                ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
                messageID:
                  ctx.messageId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
                isMcp: tool.isMcp ?? false,
              })
            }

            // Has permissions to use tool, granted in config
            if (result.behavior === 'allow') {
              if (ctx.resolveIfAborted(resolve)) return
              // Track auto mode classifier approvals for UI display
              if (
                feature('TRANSCRIPT_CLASSIFIER') &&
                result.decisionReason?.type === 'classifier' &&
                result.decisionReason.classifier === 'auto-mode'
              ) {
                setYoloClassifierApproval(
                  setClassifierApprovals,
                  toolUseID,
                  result.decisionReason.reason,
                )
              }

              ctx.logDecision({ decision: 'accept', source: 'config' })

              resolve(
                ctx.buildAllow(result.updatedInput ?? input, {
                  decisionReason: result.decisionReason,
                }),
              )
              return
            }

            const appState = toolUseContext.getAppState()
            const toolPermissionContext =
              getPermissionContext(toolUseContext)
            const description = await tool.description(input as never, {
              isNonInteractiveSession:
                toolUseContext.options.isNonInteractiveSession,
              toolPermissionContext,
              tools: toolUseContext.options.tools,
            })

            if (ctx.resolveIfAborted(resolve)) return

            // Does not have permissions to use tool, check the behavior
            switch (result.behavior) {
              case 'deny': {
                logPermissionDecision(
                  {
                    tool,
                    input,
                    toolUseContext,
                    messageId: ctx.messageId,
                    toolUseID,
                  },
                  { decision: 'reject', source: 'config' },
                )
                if (
                  feature('TRANSCRIPT_CLASSIFIER') &&
                  result.decisionReason?.type === 'classifier' &&
                  result.decisionReason.classifier === 'auto-mode'
                ) {
                  recordDenial({
                    toolName: tool.name,
                    display: description,
                    inputKey: denialInputKey(tool.name, input),
                    reason: result.decisionReason.reason ?? '',
                    timestamp: Date.now(),
                  })
                  addNotification({
                    key: 'auto-mode-denied',
                    priority: 'immediate',
                    jsx: (
                      <>
                        <Text color="error">
                          {tool.userFacingName(input).toLowerCase()} denied by
                          auto mode
                        </Text>
                        <Text dimColor> · /permissions</Text>
                      </>
                    ),
                  })
                }
                resolve(result)
                return
              }

              case 'ask': {
                // For coordinator workers, await automated checks before showing dialog.
                // Background workers should only interrupt the user when automated checks can't decide.
                if (
                  toolPermissionContext.awaitAutomatedChecksBeforeDialog
                ) {
                  const coordinatorDecision = await handleCoordinatorPermission(
                    {
                      ctx,
                      ...(feature('BASH_CLASSIFIER')
                        ? {
                            pendingClassifierCheck:
                              result.pendingClassifierCheck,
                          }
                        : {}),
                      updatedInput: result.updatedInput,
                      suggestions: result.suggestions,
                      permissionMode: toolPermissionContext.mode,
                    },
                  )
                  if (coordinatorDecision) {
                    resolve(coordinatorDecision)
                    return
                  }
                  // null means neither automated check resolved -- fall through to dialog below.
                  // Hooks already ran, classifier already consumed.
                }

                // After awaiting automated checks, verify the request wasn't aborted
                // while we were waiting. Without this check, a stale dialog could appear.
                if (ctx.resolveIfAborted(resolve)) return

                // For swarm workers, try classifier auto-approval then
                // forward permission requests to the leader via mailbox.
                const swarmDecision = await handleSwarmWorkerPermission({
                  ctx,
                  description,
                  ...(feature('BASH_CLASSIFIER')
                    ? {
                        pendingClassifierCheck: result.pendingClassifierCheck,
                      }
                    : {}),
                  updatedInput: result.updatedInput,
                  suggestions: result.suggestions,
                })
                if (swarmDecision) {
                  resolve(swarmDecision)
                  return
                }

                // Grace period: wait up to 2s for speculative classifier
                // to resolve before showing the dialog (main agent only)
                if (
                  feature('BASH_CLASSIFIER') &&
                  result.pendingClassifierCheck &&
                  tool.name === BASH_TOOL_NAME &&
                  !toolPermissionContext.awaitAutomatedChecksBeforeDialog
                ) {
                  const speculativePromise = peekSpeculativeClassifierCheck(
                    (input as { command: string }).command,
                  )
                  if (speculativePromise) {
                    const raceResult = await Promise.race([
                      speculativePromise.then(r => ({
                        type: 'result' as const,
                        result: r,
                      })),
                      new Promise<{ type: 'timeout' }>(res =>
                        clock.setTimeout(
                          () => res({ type: 'timeout' as const }),
                          2000,
                        ),
                      ),
                    ])

                    if (ctx.resolveIfAborted(resolve)) return

                    if (
                      raceResult.type === 'result' &&
                      raceResult.result.matches &&
                      raceResult.result.confidence === 'high' &&
                      feature('BASH_CLASSIFIER')
                    ) {
                      // Classifier approved within grace period — skip dialog
                      void consumeSpeculativeClassifierCheck(
                        (input as { command: string }).command,
                      )

                      const matchedRule =
                        raceResult.result.matchedDescription ?? undefined
                      if (matchedRule) {
                        setClassifierApproval(
                          setClassifierApprovals,
                          toolUseID,
                          matchedRule,
                        )
                      }

                      ctx.logDecision({
                        decision: 'accept',
                        source: { type: 'classifier' },
                      })
                      resolve(
                        ctx.buildAllow(
                          result.updatedInput ??
                            (input as Record<string, unknown>),
                          {
                            decisionReason: {
                              type: 'classifier' as const,
                              classifier: 'bash_allow' as const,
                              reason: `Allowed by prompt rule: "${raceResult.result.matchedDescription}"`,
                            },
                          },
                        ),
                      )
                      return
                    }
                    // Timeout or no match — fall through to show dialog
                  }
                }

                // Show dialog and start hooks/classifier in background
                dispatchInteractivePermission(
                  {
                    ctx,
                    description,
                    result,
                    awaitAutomatedChecksBeforeDialog:
                      toolPermissionContext.awaitAutomatedChecksBeforeDialog,
                    bridgeCallbacks: feature('BRIDGE_MODE')
                      ? appState.replBridgePermissionCallbacks
                      : undefined,
                    channelCallbacks:
                      feature('KAIROS') || feature('KAIROS_CHANNELS')
                        ? appState.channelPermissionCallbacks
                        : undefined,
                  },
                  resolve,
                )

                return
              }
            }
          })
          .catch(error => {
            if (
              error instanceof AbortError ||
              error instanceof APIUserAbortError
            ) {
              logForDebugging(
                `Permission check threw ${error.constructor.name} for tool=${tool.name}: ${error.message}`,
              )
              ctx.logCancelled()
              resolve(ctx.cancelAndAbort(undefined, true))
            } else {
              logError(error)
              resolve(ctx.cancelAndAbort(undefined, true))
            }
          })
          .finally(() => {
            clearClassifierChecking(setClassifierApprovals, toolUseID)
          })
      })
      if (priorDenial) {
        const denial = priorDenial
        void decision.then(result => {
          if (result.behavior === 'allow') {
            logEvent('tengu_auto_mode_subsequent_approval', {
              toolName: sanitizeToolNameForAnalytics(tool.name),
              msSinceDeny: Date.now() - denial.timestamp,
              allowReasonType: result.decisionReason
                ?.type as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
            })
            removeDenial(denial)
          }
        })
      }
      return decision
    },
    [
      setToolPermissionContext,
      recordDenial,
      getDenials,
      removeDenial,
      addNotification,
      setClassifierApprovals,
      clock,
    ],
  )
}

export default useCanUseTool
