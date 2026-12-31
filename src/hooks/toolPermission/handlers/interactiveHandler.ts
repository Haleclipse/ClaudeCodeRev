import { feature } from 'bun:bundle'
import { randomUUID } from 'crypto'
import { getAllowedChannels } from '../../../bootstrap/state.js'
import type {
  BridgePermissionCallbacks,
  BridgePermissionResponse,
} from '../../../bridge/bridgePermissionCallbacks.js'
import {
  logFeatureBad,
  logFeatureOk,
} from '../../../services/analytics/featureHealth.js'
import {
  CHANNEL_PERMISSION_REQUEST_METHOD,
  type ChannelPermissionRequestParams,
  findChannelEntry,
} from '../../../services/mcp/channelNotification.js'
import type { ChannelPermissionCallbacks } from '../../../services/mcp/channelPermissions.js'
import {
  filterPermissionRelayClients,
  shortRequestId,
  truncateForPreview,
} from '../../../services/mcp/channelPermissions.js'
import { clearClassifierChecking } from '../../../utils/classifierApprovals.js'
import { logForDebugging } from '../../../utils/debug.js'
import { errorMessage } from '../../../utils/errors.js'
import type {
  PermissionAskDecision,
  PermissionDecision,
} from '../../../utils/permissions/PermissionResult.js'
import type { PermissionContext } from '../PermissionContext.js'

type InteractivePermissionParams = {
  ctx: PermissionContext
  description: string
  result: PermissionDecision & { behavior: 'ask' }
  /** The input shown in the local prompt and sent to the remotes. */
  displayInput: Record<string, unknown>
  permissionPromptStartTimeMs: number
  awaitAutomatedChecksBeforeDialog: boolean | undefined
  bridgeCallbacks?: BridgePermissionCallbacks
  channelCallbacks?: ChannelPermissionCallbacks
  claim: () => boolean
  isResolved: () => boolean
  /** A remote or hook answered first: close the local prompt and resolve. */
  onWin: (decision: PermissionDecision) => void
  /** A hook rewrote the input and an ask rule matched it: keep asking. */
  onReprompt: (
    input: Record<string, unknown>,
    decisionReason: PermissionAskDecision['decisionReason'],
    reprompted: PermissionAskDecision,
  ) => void
}

/**
 * The part of the interactive permission flow that races the local prompt: the
 * bridge (claude.ai) and channel relays, and the PermissionRequest hooks. The
 * local prompt is in the caller (confirm queue or dialog channel).
 *
 * Every answer goes through claim(), so whichever side comes first wins.
 *
 * Returns notifyBridgeAndTeardown, which the local prompt calls when it answers:
 * it sends the answer (if any) to the bridge, cancels the remote request and
 * drops the subscriptions.
 */
function handleInteractivePermission(
  params: InteractivePermissionParams,
): {
  notifyBridgeAndTeardown: (response?: BridgePermissionResponse) => void
} {
  const {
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
    onWin,
    onReprompt,
  } = params

  const { setClassifierApprovals } = ctx.toolUseContext
  let bridgeRequestId = bridgeCallbacks ? randomUUID() : undefined
  // Hoisted so the local, hook and channel settle paths (not only abort) can
  // drop the bridge response subscription.
  let bridgeUnsubscribe: (() => void) | undefined
  // Hoisted so local/hook/classifier wins can remove the pending channel
  // entry. No "tell remote to dismiss" equivalent — the text sits in your
  // phone, and a stale "yes abc123" after local-resolve falls through
  // tryConsumeReply (entry gone) and gets enqueued as normal chat.
  let channelUnsubscribe: (() => void) | undefined

  function notifyBridgeAndTeardown(response?: BridgePermissionResponse): void {
    if (bridgeCallbacks && bridgeRequestId) {
      if (response) {
        bridgeCallbacks.sendResponse(bridgeRequestId, response)
      }
      bridgeCallbacks.cancelRequest(bridgeRequestId)
    }
    bridgeUnsubscribe?.()
    channelUnsubscribe?.()
  }

  // Race 4: Bridge permission response from CCR (claude.ai)
  // When the bridge is connected, send the permission request to CCR and
  // subscribe for a response. Whichever side (CLI or CCR) responds first
  // wins via claim().
  //
  // All tools are forwarded — CCR's generic allow/deny modal handles any
  // tool, and can return `updatedInput` when it has a dedicated renderer
  // (e.g. plan edit). Tools whose local dialog injects fields (ReviewArtifact
  // `selected`, AskUserQuestion `answers`) tolerate the field being missing
  // so generic remote approval degrades gracefully instead of throwing.
  if (bridgeCallbacks && bridgeRequestId) {
    bridgeCallbacks.sendRequest(
      bridgeRequestId,
      ctx.tool.name,
      displayInput,
      ctx.toolUseID,
      description,
      result.suggestions,
      result.blockedPath,
    )

    const signal = ctx.toolUseContext.abortController.signal
    bridgeUnsubscribe = bridgeCallbacks.onResponse(
      bridgeRequestId,
      response => {
        if (!claim()) return // Local user/hook/classifier already responded
        logFeatureOk('permission_bridge_relay')
        if (bridgeUnsubscribe) {
          signal.removeEventListener('abort', bridgeUnsubscribe)
        }
        clearClassifierChecking(setClassifierApprovals, ctx.toolUseID)
        if (feature('BASH_CLASSIFIER')) {
          ctx.updateQueueItem({ classifierCheckInProgress: false })
        }
        channelUnsubscribe?.()

        if (response.behavior === 'allow') {
          if (response.updatedPermissions?.length) {
            void ctx.persistPermissions(response.updatedPermissions)
          }
          ctx.logDecision(
            {
              decision: 'accept',
              source: {
                type: 'user',
                permanent: !!response.updatedPermissions?.length,
              },
            },
            { permissionPromptStartTimeMs },
          )
          onWin(ctx.buildAllow(response.updatedInput ?? displayInput))
        } else {
          ctx.logDecision(
            {
              decision: 'reject',
              source: {
                type: 'user_reject',
                hasFeedback: !!response.message,
              },
            },
            { permissionPromptStartTimeMs },
          )
          onWin(ctx.cancelAndAbort(response.message))
        }
      },
    )

    signal.addEventListener('abort', bridgeUnsubscribe, { once: true })
  }

  // Channel permission relay — races alongside the bridge block above. Send a
  // permission prompt to every active channel (Telegram, iMessage, etc.) via
  // its MCP send_message tool, then race the reply against local/bridge/hook/
  // classifier. The inbound "yes abc123" is intercepted in the notification
  // handler (useManageMCPConnections.ts) BEFORE enqueue, so it never reaches
  // Claude as a conversation turn.
  //
  // Unlike the bridge block, this still guards on `requiresUserInteraction` —
  // channel replies are pure yes/no with no `updatedInput` path, so the
  // `requiresUserInteraction` tools (ExitPlanMode, AskUserQuestion,
  // ReviewArtifact) are not relayed: their dialogs only appear in the
  // terminal.
  //
  // Fire-and-forget send: if callTool fails (channel down, tool missing),
  // the subscription never fires and another racer wins. Graceful degradation
  // — the local dialog is always there as the floor.
  if (
    (feature('KAIROS') || feature('KAIROS_CHANNELS')) &&
    channelCallbacks &&
    !ctx.tool.requiresUserInteraction?.()
  ) {
    const channelRequestId = shortRequestId(ctx.toolUseID)
    const allowedChannels = getAllowedChannels()
    const channelClients = filterPermissionRelayClients(
      ctx.toolUseContext.getMcp().clients,
      name => findChannelEntry(name, allowedChannels) !== undefined,
    )

    if (channelClients.length > 0) {
      // Outbound is structured too (Kenneth's symmetry ask) — server owns
      // message formatting for its platform (Telegram markdown, iMessage
      // rich text, Discord embed). CC sends the RAW parts; server composes.
      // The old callTool('send_message', {text,content,message}) triple-key
      // hack is gone — no more guessing which arg name each plugin takes.
      const params: ChannelPermissionRequestParams = {
        request_id: channelRequestId,
        tool_name: ctx.tool.name,
        description,
        input_preview: truncateForPreview(displayInput),
      }

      for (const client of channelClients) {
        if (client.type !== 'connected') continue // refine for TS
        void client.client
          .notification({
            method: CHANNEL_PERMISSION_REQUEST_METHOD,
            params,
          })
          .catch(e => {
            logFeatureBad(
              'permission_channel_relay',
              'permission_channel_relay_send_failed',
            )
            logForDebugging(
              `Channel permission_request failed for ${client.name}: ${errorMessage(e)}`,
              { level: 'error' },
            )
          })
      }

      const channelSignal = ctx.toolUseContext.abortController.signal
      // Wrap so BOTH the map delete AND the abort-listener teardown happen
      // at every call site. The 6 channelUnsubscribe?.() sites after local/
      // hook/classifier wins previously only deleted the map entry — the
      // dead closure stayed registered on the session-scoped abort signal
      // until the session ended. Not a functional bug (Map.delete is
      // idempotent), but it held the closure alive.
      const mapUnsub = channelCallbacks.onResponse(
        channelRequestId,
        response => {
          if (!claim()) return // Another racer won
          logFeatureOk('permission_channel_relay')
          channelUnsubscribe?.() // both: map delete + listener remove
          clearClassifierChecking(setClassifierApprovals, ctx.toolUseID)
          if (feature('BASH_CLASSIFIER')) {
            ctx.updateQueueItem({ classifierCheckInProgress: false })
          }
          // Bridge is the other remote — tell it we're done.
          if (bridgeCallbacks && bridgeRequestId) {
            bridgeCallbacks.cancelRequest(bridgeRequestId)
          }
          bridgeUnsubscribe?.()

          if (response.behavior === 'allow') {
            ctx.logDecision(
              {
                decision: 'accept',
                source: { type: 'user', permanent: false },
              },
              { permissionPromptStartTimeMs },
            )
            onWin(ctx.buildAllow(displayInput))
          } else {
            ctx.logDecision(
              {
                decision: 'reject',
                source: { type: 'user_reject', hasFeedback: false },
              },
              { permissionPromptStartTimeMs },
            )
            onWin(
              ctx.cancelAndAbort(`Denied via channel ${response.fromServer}`),
            )
          }
        },
      )
      channelUnsubscribe = () => {
        mapUnsub()
        channelSignal.removeEventListener('abort', channelUnsubscribe!)
      }

      channelSignal.addEventListener('abort', channelUnsubscribe, {
        once: true,
      })
    }
  }

  // Skip hooks if they were already awaited in the coordinator branch above
  if (!awaitAutomatedChecksBeforeDialog) {
    // Execute PermissionRequest hooks asynchronously
    // If hook returns a decision before user responds, apply it
    void (async () => {
      if (isResolved()) return
      const currentAppState = ctx.toolUseContext.getAppState()
      const hookDecision = await ctx.runHooks(
        currentAppState.toolPermissionContext.mode,
        result.suggestions,
        result.updatedInput,
        permissionPromptStartTimeMs,
      )
      if (hookDecision && 'reprompted' in hookDecision) {
        if (isResolved()) return
        clearClassifierChecking(setClassifierApprovals, ctx.toolUseID)
        if (feature('BASH_CLASSIFIER')) {
          ctx.updateQueueItem({ classifierCheckInProgress: false })
        }
        if (bridgeCallbacks && bridgeRequestId) {
          bridgeCallbacks.cancelRequest(bridgeRequestId)
          bridgeRequestId = undefined
        }
        bridgeUnsubscribe?.()
        channelUnsubscribe?.()
        onReprompt(
          hookDecision.finalInput,
          hookDecision.reprompted.decisionReason,
          hookDecision.reprompted,
        )
        return
      }
      if (!hookDecision || !claim()) return
      if (bridgeCallbacks && bridgeRequestId) {
        bridgeCallbacks.cancelRequest(bridgeRequestId)
      }
      bridgeUnsubscribe?.()
      channelUnsubscribe?.()
      onWin(hookDecision as PermissionDecision)
    })()
  }

  return { notifyBridgeAndTeardown }
}

// --

export { handleInteractivePermission }
export type { InteractivePermissionParams }
