import { feature } from 'bun:bundle'
import type { UUID } from 'crypto'
import React, { useCallback, useEffect, useRef } from 'react'
import {
  getIsRemoteMode,
  getSessionId,
  setMainLoopModelOverride,
} from '../bootstrap/state.js'
import {
  isPersistentRemoteSessionEnabled,
  isRemoteControlInternalEventsEnabled,
} from '../bridge/bridgeEnabled.js'
import {
  type BridgePermissionCallbacks,
  type BridgePermissionResponse,
  formatToolDisplayName,
  isBridgePermissionResponse,
} from '../bridge/bridgePermissionCallbacks.js'
import { extractInboundMessageFields } from '../bridge/inboundMessages.js'
import type { BridgeState, ReplBridgeHandle } from '../bridge/replBridge.js'
import { setReplBridgeHandle } from '../bridge/replBridgeHandle.js'
import type { Command } from '../commands.js'
import {
  findCommand,
  getBridgeLocalCommand,
  getCommandName,
  getSlashCommandToolSkills,
  isBridgeExecutableCommand,
  isBridgeSafeCommand,
} from '../commands.js'
import { isCommandImmediate } from '../types/command.js'
import { getRemoteSessionUrl } from '../constants/product.js'
import {
  CCR_MIRROR_TAG,
  REMOTE_CONTROL_AUTO_TAG,
  REMOTE_CONTROL_REPL_TAG,
} from '../constants/sessionSources.js'
import { useNotifications } from '../context/notifications.js'
import type {
  PermissionMode,
  SDKMessage,
} from '../entrypoints/agentSdkTypes.js'
import type { SDKControlResponse } from '../entrypoints/sdk/controlTypes.js'
import { Text, useClock } from '../ink.js'
import {
  readJobState,
  setJobColor,
  writeJobState,
} from '../jobs/state.js'
import { cancelAllPendingLoopSessionCrons } from '../utils/loopWakeup.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import {
  getOAuthCallbackSubmitter,
  getPendingOAuthFlow,
  performMCPOAuthFlow,
  registerPendingOAuthFlow,
} from '../services/mcp/auth.js'
import { getClaudeAIConnectorAuthUrl } from '../services/mcp/claudeai.js'
import { getMcpReconnect } from '../services/mcp/MCPConnectionManager.js'
import {
  useAppState,
  useAppStateStore,
  useSetAppState,
} from '../state/appStoreContext.js'
import type { AppStateStore } from '../state/AppStateStore.js'
import { useTaskRegistry } from '../state/useTaskRegistry.js'
// Side-effect import; no visible usage.
import '../tasks/InProcessTeammateTask/InProcessTeammateTask.js'
import type { SetAppState } from '../Task.js'
import {
  AGENT_COLORS,
  type AgentColorName,
  getEffectiveAgentColor,
} from '../tools/AgentTool/agentColorManager.js'
import type { Message } from '../types/message.js'
import { registerCleanup } from '../utils/cleanupRegistry.js'
import { isBgSession } from '../utils/concurrentSessions.js'
// Side-effect import; no visible usage.
import '../utils/config.js'
import { getCwd } from '../utils/cwd.js'
import { logForDebugging } from '../utils/debug.js'
import { errorMessage } from '../utils/errors.js'
import { logError } from '../utils/log.js'
import { enqueue } from '../utils/messageQueueManager.js'
import { buildSystemInitMessage } from '../utils/messages/systemInit.js'
import {
  createBridgeStatusMessage,
  createSystemMessage,
} from '../utils/messages.js'
import {
  getAutoModeUnavailableNotification,
  getAutoModeUnavailableReason,
  isAutoModeGateEnabled,
  isBypassPermissionsModeDisabled,
  transitionPermissionMode,
} from '../utils/permissions/permissionSetup.js'
import type { PermissionMode as InternalPermissionMode } from '../utils/permissions/PermissionMode.js'
import { getTranscriptPath } from '../utils/sessionPaths.js'
import {
  clearBridgeSession,
  clearBridgeSessionCache,
  saveAgentColor,
  saveBridgeSession,
} from '../utils/sessionStorage.js'
import { parseSlashCommand } from '../utils/slashCommandParsing.js'
import { permissionModeChangedSignal } from './toolPermission/handlers/permissionModeSignal.js'

/** How long after a failure before replBridgeEnabled is auto-cleared (stops retries). */
export const BRIDGE_FAILURE_DISMISS_MS = 10_000

/**
 * Max consecutive initReplBridge failures before the hook stops re-attempting
 * for the session lifetime. Guards against paths that flip replBridgeEnabled
 * back on after auto-disable (settings sync, /remote-control, config tool)
 * when the underlying OAuth is unrecoverable — each re-attempt is another
 * guaranteed 401 against POST /v1/environments/bridge. Datadog 2026-03-08:
 * top stuck client generated 2,879 × 401/day alone (17% of all 401s on the
 * route).
 */
const MAX_CONSECUTIVE_INIT_FAILURES = 3

/**
 * The immediate command that a Remote Control message invokes, or null. It is
 * run through the command itself when that is a bridge-safe 'local' command,
 * otherwise through its bridge stand-in.
 */
function parseImmediateBridgeCommand(
  content: string,
  commands: readonly Command[],
): { target: Command; args: string; displayName: string } | null {
  const parsed = parseSlashCommand(content)
  if (!parsed) return null
  const command = findCommand(parsed.commandName, commands as Command[])
  if (!command || !isCommandImmediate(command, parsed.args)) return null
  const target =
    command.type === 'local' && isBridgeSafeCommand(command)
      ? command
      : getBridgeLocalCommand(command)
  if (!target || target.type !== 'local') return null
  return { target, args: parsed.args, displayName: getCommandName(command) }
}

/**
 * Hook that initializes an always-on bridge connection in the background
 * and writes new user/assistant messages to the bridge session.
 *
 * Silently skips if bridge is not enabled or user is not OAuth-authenticated.
 *
 * Watches AppState.replBridgeEnabled — when toggled off (via /config or footer),
 * the bridge is torn down. When toggled back on, it re-initializes.
 *
 * Inbound messages from claude.ai are injected into the REPL via queuedCommands.
 */
export function useReplBridge(
  messages: Message[],
  setMessages: (action: React.SetStateAction<Message[]>) => void,
  onCancelRef: React.RefObject<() => void>,
  commands: readonly Command[],
  mainLoopModel: string,
  runImmediateCommand?: (
    command: Command,
    args: string,
    commandName: string,
  ) => void,
): { sendBridgeResult: () => void } {
  const clock = useClock()
  const handleRef = useRef<ReplBridgeHandle | null>(null)
  const teardownPromiseRef = useRef<Promise<void> | undefined>(undefined)
  const lastWrittenIndexRef = useRef(0)
  const failureTimeoutRef = useRef<(() => void) | undefined>(undefined)
  // Persists across effect re-runs (unlike the effect's local state). Reset
  // only on successful init. Hits MAX_CONSECUTIVE_INIT_FAILURES → fuse blown
  // for the session, regardless of replBridgeEnabled re-toggling.
  const consecutiveFailuresRef = useRef(0)
  // Detail of the last connect failure written to the transcript; the same
  // detail is not written twice until an init succeeds, the failure fuse trips,
  // or the failure auto-dismiss timer fires.
  const lastFailureDetailRef = useRef<string | undefined>(undefined)
  // What the failure timeout turned off, kept to reattach when Remote Control
  // is turned on again
  const reattachSessionIdRef = useRef<string | undefined>(undefined)
  const reattachSequenceNumRef = useRef<number | undefined>(undefined)
  const reattachWrittenCountRef = useRef<number | undefined>(undefined)
  const reattachFirstUuidRef = useRef<string | undefined>(undefined)
  const reattachOwnerSessionIdRef = useRef<string | undefined>(undefined)
  const unregisterReattachArchiveRef = useRef<(() => void) | undefined>(undefined)
  const setAppState = useSetAppState()
  const commandsRef = useRef(commands)
  commandsRef.current = commands
  const runImmediateCommandRef = useRef(runImmediateCommand)
  runImmediateCommandRef.current = runImmediateCommand
  // Runs a message that invokes an immediate command and returns true; such a
  // message is not queued.
  const runIfImmediateCommand = (content: string): boolean => {
    const run = runImmediateCommandRef.current
    if (!run) return false
    const invocation = parseImmediateBridgeCommand(content, commandsRef.current)
    if (!invocation) return false
    logEvent('tengu_immediate_command_executed', {
      commandName:
        invocation.displayName as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      fromKeybinding: false,
      bridgeOrigin: true,
    })
    run(invocation.target, invocation.args, invocation.displayName)
    return true
  }
  const mainLoopModelRef = useRef(mainLoopModel)
  mainLoopModelRef.current = mainLoopModel
  const messagesRef = useRef(messages)
  messagesRef.current = messages
  const store = useAppStateStore()
  const taskRegistry = useTaskRegistry()
  const { addNotification } = useNotifications()
  const replBridgeEnabled = feature('BRIDGE_MODE')
    ? // biome-ignore lint/correctness/useHookAtTopLevel: feature() is a compile-time constant
      useAppState(s => s.replBridgeEnabled)
    : false
  const replBridgeConnected = feature('BRIDGE_MODE')
    ? // biome-ignore lint/correctness/useHookAtTopLevel: feature() is a compile-time constant
      useAppState(s => s.replBridgeConnected)
    : false
  const replBridgeOutboundOnly = feature('BRIDGE_MODE')
    ? // biome-ignore lint/correctness/useHookAtTopLevel: feature() is a compile-time constant
      useAppState(s => s.replBridgeOutboundOnly)
    : false
  const replBridgeInitialName = feature('BRIDGE_MODE')
    ? // biome-ignore lint/correctness/useHookAtTopLevel: feature() is a compile-time constant
      useAppState(s => s.replBridgeInitialName)
    : undefined
  const permissionMode = feature('BRIDGE_MODE')
    ? // biome-ignore lint/correctness/useHookAtTopLevel: feature() is a compile-time constant
      useAppState(s => s.toolPermissionContext.mode)
    : undefined
  const fastMode = feature('BRIDGE_MODE')
    ? // biome-ignore lint/correctness/useHookAtTopLevel: feature() is a compile-time constant
      useAppState(s => s.fastMode)
    : undefined

  // Send system/init so remote clients (web/iOS/Android) get
  // session metadata. REPL uses query() directly — never hits
  // QueryEngine's SDKMessage layer — so this is the only path
  // to put system/init on the REPL-bridge wire. Skills load is
  // async (memoized, cheap after REPL startup); fire-and-forget
  // so callers aren't blocked.
  const sendSystemInit = useCallback(() => {
    const handle = handleRef.current
    if (
      !handle ||
      !getFeatureValue_CACHED_MAY_BE_STALE('tengu_bridge_system_init', false)
    ) {
      return
    }
    void (async () => {
      try {
        const skills = await getSlashCommandToolSkills(getCwd())
        const state = store.getState()
        handle.writeSdkMessages([
          buildSystemInitMessage({
            // tools/mcpClients/plugins redacted for REPL-bridge:
            // MCP-prefixed tool names and server names leak which
            // integrations the user has wired up; plugin paths leak
            // raw filesystem paths (username, project structure).
            // CCR v2 persists SDK messages to Spanner — users who
            // tap "Connect from phone" may not expect these on
            // Anthropic's servers. QueryEngine (SDK) still emits
            // full lists — SDK consumers expect full telemetry.
            tools: [],
            mcpClients: [],
            model: mainLoopModelRef.current,
            permissionMode: state.toolPermissionContext
              .mode as PermissionMode, // TODO: avoid the cast
            // Remote clients can only invoke bridge-safe commands —
            // advertising unsafe ones (local-jsx, unallowed local)
            // would let mobile/web attempt them and hit errors.
            commands: commandsRef.current.filter(isBridgeExecutableCommand),
            agents: state.agentDefinitions.activeAgents,
            skills,
            plugins: [],
            pluginErrors: [],
            pluginWarnings: [],
            fastMode: state.fastMode,
          }),
        ])
      } catch (err) {
        logForDebugging(
          `[bridge:repl] Failed to send system/init: ${errorMessage(err)}`,
          { level: 'error' },
        )
      }
    })()
  }, [store])

  // Send system/init once connected (not for the outbound-only mirror), and
  // again when the model, permission mode or fast mode changes.
  useEffect(() => {
    if (!replBridgeConnected || replBridgeOutboundOnly) return
    sendSystemInit()
  }, [
    replBridgeConnected,
    replBridgeOutboundOnly,
    mainLoopModel,
    permissionMode,
    fastMode,
    sendSystemInit,
  ])

  // Initialize/teardown bridge when enabled state changes.
  // Passes current messages as initialMessages so the remote session
  // starts with the existing conversation context (e.g. from /bridge).
  useEffect(() => {
    if (!replBridgeEnabled || getIsRemoteMode()) return

    const outboundOnly = replBridgeOutboundOnly
    const explicit = store.getState().replBridgeExplicit
    function notifyBridgeFailed(detail?: string, wasConnected = false): void {
      logForDebugging(
        `[bridge:repl] notifyBridgeFailed detail="${detail}" outboundOnly=${outboundOnly} wasConnected=${wasConnected}`,
      )
      if (outboundOnly) return
      addNotification({
        key: 'bridge-failed',
        jsx: (
          <>
            <Text color="error">
              Remote Control {wasConnected ? 'disconnected' : 'failed'}
            </Text>
            <Text dimColor> · {detail || '/remote-control'}</Text>
          </>
        ),
        priority: 'immediate',
      })
      // Also record the failure in the transcript.
      const detailKey = detail ?? ''
      if (!wasConnected && lastFailureDetailRef.current === detailKey) return
      if (!wasConnected) lastFailureDetailRef.current = detailKey
      setMessages(prev => [
        ...prev,
        createSystemMessage(
          wasConnected
            ? `Remote Control disconnected${detail ? `: ${detail}` : ''}`
            : detail
              ? `Remote Control failed to connect: ${detail}`
              : 'Remote Control failed to connect. Run /remote-control to retry.',
          wasConnected ? 'info' : 'warning',
        ),
      ])
    }

    if (consecutiveFailuresRef.current >= MAX_CONSECUTIVE_INIT_FAILURES) {
      logForDebugging(
        `[bridge:repl] Hook: ${consecutiveFailuresRef.current} consecutive init failures, not retrying this session`,
      )
      // Clear replBridgeEnabled so /remote-control doesn't mistakenly show
      // BridgeDisconnectDialog for a bridge that never connected.
      const fuseHint = 'disabled after repeated failures · restart to retry'
      lastFailureDetailRef.current = undefined
      notifyBridgeFailed(fuseHint)
      setAppState(prev => {
        if (prev.replBridgeError === fuseHint && !prev.replBridgeEnabled)
          return prev
        return {
          ...prev,
          replBridgeError: fuseHint,
          replBridgeEnabled: false,
        }
      })
      return
    }

    let cancelled = false
    // Capture messages.length now so we don't re-send initial messages
    // through writeMessages after the bridge connects.
    const initialMessageCount = messages.length
    // The session and transcript the connection is recorded against
    const sessionId = getSessionId() as UUID
    const transcriptPath = getTranscriptPath()
    // Dropped after a switch to another session
    if (
      reattachOwnerSessionIdRef.current !== undefined &&
      reattachOwnerSessionIdRef.current !== sessionId
    ) {
      reattachSessionIdRef.current = undefined
      reattachSequenceNumRef.current = undefined
      reattachWrittenCountRef.current = undefined
      reattachFirstUuidRef.current = undefined
      reattachOwnerSessionIdRef.current = undefined
      unregisterReattachArchiveRef.current?.()
      unregisterReattachArchiveRef.current = undefined
    }
    // A different first message, as after /clear: nothing is reattached
    const conversationReplaced =
      reattachFirstUuidRef.current !== undefined &&
      messages[0]?.uuid !== reattachFirstUuidRef.current
    if (conversationReplaced) clearBridgeSessionCache()
    const reattachMessageCount =
      !conversationReplaced && reattachWrittenCountRef.current !== undefined
        ? Math.min(reattachWrittenCountRef.current, messages.length)
        : undefined
    // Set when the failure timeout turned Remote Control off
    let autoDisabled = false

    // Auto-disable after timeout so the hook stops retrying. A connection that
    // exists is remembered and archived at exit unless it is reattached.
    function scheduleFailureDismiss(): void {
      const firstMessageUuid = messagesRef.current[0]?.uuid
      failureTimeoutRef.current = clock.setTimeout(() => {
        if (cancelled) return
        failureTimeoutRef.current = undefined
        lastFailureDetailRef.current = undefined
        const handle = handleRef.current
        if (handle) {
          reattachSessionIdRef.current = handle.bridgeSessionId
          reattachSequenceNumRef.current = handle.getLastSequenceNum()
          reattachWrittenCountRef.current = lastWrittenIndexRef.current
          reattachFirstUuidRef.current = firstMessageUuid
          reattachOwnerSessionIdRef.current = sessionId
          unregisterReattachArchiveRef.current?.()
          unregisterReattachArchiveRef.current = handle.archive
            ? registerCleanup(() => handle.archive?.())
            : undefined
        }
        setAppState(prev => {
          if (!prev.replBridgeError) return prev
          autoDisabled = true
          return {
            ...prev,
            replBridgeEnabled: false,
            replBridgeError: undefined,
            ...(handle && { replBridgeSkipNextArchive: true }),
          }
        })
      }, BRIDGE_FAILURE_DISMISS_MS)
    }

    // Map of pending bridge permission response handlers, keyed by request_id.
    // Each entry is an onResponse handler waiting for CCR to reply.
    const pendingPermissionHandlers = new Map<
      string,
      (response: BridgePermissionResponse) => void
    >()

    // Dispatch incoming control_response messages to registered handlers
    function handlePermissionResponse(msg: SDKControlResponse): boolean {
      const requestId = msg.response?.request_id
      if (!requestId) return false
      const handler = pendingPermissionHandlers.get(requestId)
      if (!handler) {
        logForDebugging(
          `[bridge:repl] No handler for control_response request_id=${requestId} (late response after local resolve, stale reattach dialog, or unknown id)`,
          { level: 'verbose' },
        )
        return false
      }
      pendingPermissionHandlers.delete(requestId)
      // Extract the permission decision from the control_response payload
      const inner = msg.response
      if (
        inner.subtype === 'success' &&
        inner.response &&
        isBridgePermissionResponse(inner.response)
      ) {
        handler(inner.response)
      }
      return true
    }

    // State change callback — maps bridge lifecycle events to AppState.
    function handleStateChange(state: BridgeState, detail?: string): void {
      logForDebugging(
        `[bridge:repl] handleStateChange state=${state} detail="${detail}" cancelled=${cancelled} outboundOnly=${outboundOnly}`,
      )
      if (cancelled) return
      if (outboundOnly) {
        logForDebugging(
          `[bridge:repl] Mirror state=${state}${detail ? ` detail=${detail}` : ''}`,
        )
        // Sync replBridgeConnected so the forwarding effect starts/stops
        // writing as the transport comes up or dies.
        if (state === 'failed') {
          setAppState(prev => {
            if (!prev.replBridgeConnected) return prev
            return { ...prev, replBridgeConnected: false }
          })
        } else if (state === 'ready' || state === 'connected') {
          setAppState(prev => {
            if (prev.replBridgeConnected) return prev
            return { ...prev, replBridgeConnected: true }
          })
        }
        return
      }
      const handle = handleRef.current
      switch (state) {
        case 'ready':
          setAppState(prev => {
            const sessionUrl = handle
              ? getRemoteSessionUrl(
                  handle.bridgeSessionId,
                  handle.sessionIngressUrl,
                )
              : prev.replBridgeSessionUrl
            const envId = handle?.environmentId
            const sessionId = handle?.bridgeSessionId
            if (
              prev.replBridgeConnected &&
              !prev.replBridgeSessionActive &&
              !prev.replBridgeReconnecting &&
              prev.replBridgeSessionUrl === sessionUrl &&
              prev.replBridgeEnvironmentId === envId &&
              prev.replBridgeSessionId === sessionId
            ) {
              return prev
            }
            return {
              ...prev,
              replBridgeConnected: true,
              replBridgeSessionActive: false,
              replBridgeReconnecting: false,
              replBridgeSessionUrl: sessionUrl,
              replBridgeEnvironmentId: envId,
              replBridgeSessionId: sessionId,
              replBridgeError: undefined,
            }
          })
          break
        case 'connected': {
          setAppState(prev => {
            if (prev.replBridgeSessionActive) return prev
            return {
              ...prev,
              replBridgeConnected: true,
              replBridgeSessionActive: true,
              replBridgeReconnecting: false,
              replBridgeError: undefined,
            }
          })
          sendSystemInit()
          break
        }
        case 'reconnecting':
          setAppState(prev => {
            if (prev.replBridgeReconnecting) return prev
            return {
              ...prev,
              replBridgeReconnecting: true,
              replBridgeSessionActive: false,
            }
          })
          break
        case 'failed':
          // Clear any previous failure dismiss timer
          failureTimeoutRef.current?.()
          notifyBridgeFailed(detail, handle !== null)
          setAppState(prev => ({
            ...prev,
            replBridgeError: detail,
            replBridgeReconnecting: false,
            replBridgeSessionActive: false,
            replBridgeConnected: false,
          }))
          scheduleFailureDismiss()
          break
      }
    }

    void (async () => {
      try {
        // Wait for any in-progress teardown to complete before registering
        // a new environment. Without this, the deregister HTTP call from
        // the previous teardown races with the new register call, and the
        // server may tear down the freshly-created environment.
        if (teardownPromiseRef.current) {
          logForDebugging(
            '[bridge:repl] Hook: waiting for previous teardown to complete before re-init',
          )
          await teardownPromiseRef.current
          teardownPromiseRef.current = undefined
          logForDebugging(
            '[bridge:repl] Hook: previous teardown complete, proceeding with re-init',
          )
        }
        if (cancelled) return

        // Dynamic import so the module is tree-shaken in external builds
        const { initReplBridge } = await import('../bridge/initReplBridge.js')
        const { shouldShowAppUpgradeMessage } = await import(
          '../bridge/replBridgeConfig.js'
        )

        const handle = await initReplBridge({
          outboundOnly,
          reattachSessionId: conversationReplaced
            ? undefined
            : reattachSessionIdRef.current,
          reattachSequenceNum: conversationReplaced
            ? undefined
            : reattachSequenceNumRef.current,
          tags: outboundOnly
            ? [CCR_MIRROR_TAG]
            : [explicit ? REMOTE_CONTROL_REPL_TAG : REMOTE_CONTROL_AUTO_TAG],
          getToolPermissionContext: () =>
            store.getState().toolPermissionContext,
          onInboundMessage: msg =>
            handleInboundMessage(msg, runIfImmediateCommand, undefined),
          onPermissionResponse: handlePermissionResponse,
          onInterrupt() {
            // A remote interrupt also cancels any pending /loop wakeup.
            if (feature('LOOP_DYNAMIC')) {
              cancelAllPendingLoopSessionCrons()
            }
            logForDebugging('[bridge:repl] Remote interrupt → onCancel()')
            onCancelRef.current()
          },
          onSetModel(model) {
            const resolved = model === 'default' ? null : (model ?? null)
            setMainLoopModelOverride(resolved)
            setAppState(prev => {
              if (prev.mainLoopModelForSession === resolved) return prev
              return { ...prev, mainLoopModelForSession: resolved }
            })
          },
          onSetMaxThinkingTokens(maxTokens) {
            const enabled = maxTokens !== null
            setAppState(prev => {
              if (prev.thinkingEnabled === enabled) return prev
              return { ...prev, thinkingEnabled: enabled }
            })
          },
          onSetPermissionMode: mode =>
            handleSetPermissionMode(mode, store, setAppState),
          onMcpStatus() {
            return store.getState().mcp.clients.map(client => {
              let config
              if (
                client.config.type === 'sse' ||
                client.config.type === 'http'
              ) {
                config = { type: client.config.type, url: client.config.url }
              } else if (client.config.type === 'claudeai-proxy') {
                config = {
                  type: 'claudeai-proxy' as const,
                  url: client.config.url,
                  id: client.config.id,
                }
              } else if (
                client.config.type === 'stdio' ||
                client.config.type === undefined
              ) {
                config = {
                  type: 'stdio' as const,
                  command: client.config.command,
                  args: client.config.args,
                }
              }
              return {
                name: client.name,
                status: client.type,
                config,
                scope: client.config.scope,
                serverInfo:
                  client.type === 'connected' ? client.serverInfo : undefined,
                error: client.type === 'failed' ? client.error : undefined,
              }
            })
          },
          async onMcpAuthenticate(serverName, redirectUri) {
            const config = store
              .getState()
              .mcp.clients.find(client => client.name === serverName)?.config
            if (!config) {
              throw new Error(`MCP server "${serverName}" not found`)
            }
            if (config.type === 'claudeai-proxy') {
              const authUrl = getClaudeAIConnectorAuthUrl(config)
              if (!authUrl) {
                throw new Error(
                  'Unable to build claude.ai connector auth URL (missing org or server id)',
                )
              }
              logEvent('tengu_claudeai_mcp_auth_started', {})
              return {
                authUrl,
                requiresUserAction: true,
                callbackExpected: false,
              }
            }
            if (config.type !== 'sse' && config.type !== 'http') {
              throw new Error(
                `Server type "${config.type}" does not support OAuth authentication`,
              )
            }

            // Resolves with the authorization URL and what the callback needs,
            // or null when the flow completes without one
            const startFlow = (flowRedirectUri?: string) => {
              let resolveAuthUrl!: (url: string) => void
              const authUrlPromise = new Promise<string>(resolve => {
                resolveAuthUrl = resolve
              })
              let callbackPort: number | undefined
              let state: string | undefined
              const flow = performMCPOAuthFlow(
                serverName,
                config,
                url => resolveAuthUrl(url),
                undefined,
                {
                  skipBrowserOpen: true,
                  redirectUri: flowRedirectUri,
                  onWaitingForCallback: (_submit, port, flowState) => {
                    callbackPort = port
                    state = flowState
                  },
                },
              )
              registerPendingOAuthFlow(serverName, flow)
              return Promise.race([
                authUrlPromise.then(authUrl => ({
                  authUrl,
                  callbackPort,
                  state,
                })),
                flow.then(() => null),
              ])
            }

            let started = null
            let redirectScheme = 'localhost'
            if (redirectUri) {
              try {
                started = await startFlow(redirectUri)
                redirectScheme = 'custom'
              } catch (error) {
                logForDebugging(
                  `[bridge:mcp] AS rejected custom redirectUri for ${serverName}; falling back to localhost: ${errorMessage(error)}`,
                )
              }
            }
            if (redirectScheme === 'localhost') started = await startFlow()

            if (!started) {
              return { requiresUserAction: false, callbackExpected: false }
            }
            return {
              authUrl: started.authUrl,
              requiresUserAction: true,
              callbackExpected: true,
              redirectScheme,
              state: started.state,
              ...(redirectScheme === 'localhost' && {
                callbackPort: started.callbackPort,
              }),
            }
          },
          async onMcpOauthCallbackUrl(serverName, callbackUrl) {
            const submit = getOAuthCallbackSubmitter(serverName)
            if (!submit) {
              throw new Error(
                `No OAuth flow in progress for "${serverName}" — call mcp_authenticate first`,
              )
            }
            if (!submit(callbackUrl)) {
              throw new Error(
                'Invalid callback URL — no authorization code. The flow is still open; retry with the full redirect URL.',
              )
            }
            const flow = getPendingOAuthFlow(serverName)
            if (flow) await flow
          },
          async onMcpReconnect(serverName) {
            const reconnect = getMcpReconnect()
            if (!reconnect) {
              throw new Error(
                'MCP connection manager not ready — try again in a moment',
              )
            }
            const result = await reconnect(serverName)
            if (result.client.type !== 'connected') {
              throw new Error(
                result.client.type === 'failed'
                  ? (result.client.error ?? 'Connection failed')
                  : `Server status: ${result.client.type}`,
              )
            }
          },
          onSetColor(color) {
            const isDefault = color === 'default'
            if (!isDefault && !AGENT_COLORS.includes(color as AgentColorName)) {
              return {
                ok: false,
                error: `Unknown color "${color}". Available: ${AGENT_COLORS.join(', ')}, default`,
              }
            }
            const nextColor = isDefault
              ? undefined
              : (color as AgentColorName)
            const sessionId = getSessionId()
            void saveAgentColor(
              sessionId as UUID,
              color,
              getTranscriptPath(),
            )
            const appState = store.getState()
            const agentDefinition = appState.agent
              ? appState.agentDefinitions.activeAgents.find(
                  a => a.agentType === appState.agent,
                )
              : undefined
            void setJobColor(
              sessionId,
              getEffectiveAgentColor({
                userOverride: nextColor,
                agentDefinitionColor: agentDefinition?.color,
              }),
            )
            setAppState(prev => {
              if (prev.standaloneAgentContext?.color === nextColor) return prev
              return {
                ...prev,
                standaloneAgentContext: {
                  ...prev.standaloneAgentContext,
                  name: prev.standaloneAgentContext?.name ?? '',
                  color: nextColor,
                },
              }
            })
            return { ok: true }
          },
          onStateChange: handleStateChange,
          initialMessages:
            reattachMessageCount !== undefined
              ? messages.slice(0, reattachMessageCount)
              : messages.length > 0
                ? messages
                : undefined,
          getMessages: () => messagesRef.current,
          initialName: replBridgeInitialName,
          enableSessionPersistence:
            outboundOnly ||
            isPersistentRemoteSessionEnabled() ||
            isRemoteControlInternalEventsEnabled(),
        })
        if (cancelled) {
          // Effect was cancelled while initReplBridge was in flight.
          // Tear down the handle to avoid leaking resources (poll loop,
          // WebSocket, registered environment, cleanup callback).
          logForDebugging(
            '[bridge:repl] Hook: init cancelled during flight, tearing down',
          )
          if (handle) {
            void handle.teardown()
          }
          return
        }
        if (!handle) {
          // initReplBridge returned null — a precondition failed. For most
          // cases (no_oauth, policy_denied, etc.) onStateChange('failed')
          // already fired with a specific hint. The GrowthBook-gate-off case
          // is intentionally silent — not a failure, just not rolled out.
          consecutiveFailuresRef.current++
          logForDebugging(
            `[bridge:repl] Init returned null (precondition or session creation failed); consecutive failures: ${consecutiveFailuresRef.current}`,
          )
          failureTimeoutRef.current?.()
          setAppState(prev => ({
            ...prev,
            replBridgeError:
              prev.replBridgeError ?? 'check debug logs for details',
          }))
          scheduleFailureDismiss()
          return
        }
        handleRef.current = handle
        setReplBridgeHandle(handle)
        consecutiveFailuresRef.current = 0
        lastFailureDetailRef.current = undefined
        reattachSessionIdRef.current = undefined
        reattachSequenceNumRef.current = undefined
        reattachWrittenCountRef.current = undefined
        reattachFirstUuidRef.current = undefined
        reattachOwnerSessionIdRef.current = undefined
        unregisterReattachArchiveRef.current?.()
        unregisterReattachArchiveRef.current = undefined
        // Skip initial messages in the forwarding effect — they were
        // already loaded as session events during creation.
        lastWrittenIndexRef.current = reattachMessageCount ?? initialMessageCount
        if (isBgSession()) {
          void saveBridgeSessionId(handle.bridgeSessionId)
        } else if (!outboundOnly) {
          saveBridgeSession(
            sessionId,
            handle.bridgeSessionId,
            handle.getLastSequenceNum(),
            transcriptPath,
          )
        }

        if (outboundOnly) {
          setAppState(prev => {
            if (
              prev.replBridgeConnected &&
              prev.replBridgeSessionId === handle.bridgeSessionId
            )
              return prev
            return {
              ...prev,
              replBridgeConnected: true,
              replBridgeSessionId: handle.bridgeSessionId,
              replBridgeSessionUrl: undefined,
              replBridgeConnectUrl: undefined,
              replBridgeError: undefined,
            }
          })
          logForDebugging(
            `[bridge:repl] Mirror initialized, session=${handle.bridgeSessionId}`,
          )
        } else {
          const permissionCallbacks = createBridgePermissionCallbacks(
            handle,
            pendingPermissionHandlers,
          )
          const url = getRemoteSessionUrl(
            handle.bridgeSessionId,
            handle.sessionIngressUrl,
          )
          setAppState(prev => ({
            ...prev,
            replBridgePermissionCallbacks: permissionCallbacks,
            replBridgeConnected: true,
            replBridgeSessionUrl: url,
            replBridgeEnvironmentId: handle.environmentId,
            replBridgeSessionId: handle.bridgeSessionId,
            replBridgeError: undefined,
          }))

          // Show bridge status with URL in the transcript. Own try/catch so a
          // cosmetic GrowthBook hiccup doesn't hit the outer init-failure
          // handler.
          const upgradeNudge = await shouldShowAppUpgradeMessage().catch(
            () => false,
          )
          if (cancelled) return
          setMessages(prev => {
            // Only the status of this connection stays: earlier ones, such as
            // those in a resumed transcript, are dropped
            let droppedUrl: string | undefined
            const others = prev.filter(m => {
              if (m.type === 'system' && m.subtype === 'bridge_status') {
                droppedUrl = m.url
                return false
              }
              return true
            })
            // The only one there already shows this session URL
            if (others.length === prev.length - 1 && droppedUrl === url) {
              return prev
            }
            return [
              ...others,
              createBridgeStatusMessage(
                url,
                upgradeNudge
                  ? 'Please upgrade to the latest version of the Claude mobile app to see your Remote Control sessions.'
                  : undefined,
              ),
            ]
          })

          logForDebugging(
            `[bridge:repl] Hook initialized, session=${handle.bridgeSessionId}`,
          )
        }
      } catch (err) {
        // Never crash the REPL — surface the error in the UI.
        // Check cancelled first (symmetry with the !handle path at line ~386):
        // if initReplBridge threw during rapid toggle-off (in-flight network
        // error), don't count that toward the fuse or spam a stale error
        // into the UI. Also fixes pre-existing spurious setAppState/
        // setMessages on cancelled throws.
        if (cancelled) return
        consecutiveFailuresRef.current++
        const errMsg = errorMessage(err)
        logForDebugging(
          `[bridge:repl] Init failed: ${errMsg}; consecutive failures: ${consecutiveFailuresRef.current}`,
        )
        failureTimeoutRef.current?.()
        notifyBridgeFailed(errMsg)
        setAppState(prev => ({
          ...prev,
          replBridgeError: errMsg,
        }))
        scheduleFailureDismiss()
      }
    })()

    return () => {
      cancelled = true
      failureTimeoutRef.current?.()
      failureTimeoutRef.current = undefined
      // Set by /update and the failure timeout: tear down without archiving the
      // remote session
      const skipNextArchive = store.getState().replBridgeSkipNextArchive
      if (skipNextArchive) {
        setAppState(prev => {
          if (!prev.replBridgeSkipNextArchive) return prev
          return { ...prev, replBridgeSkipNextArchive: false }
        })
      }
      if (handleRef.current) {
        const handle = handleRef.current
        const turnedOff =
          !store.getState().replBridgeEnabled && !autoDisabled
        const persistentSession =
          !outboundOnly && isPersistentRemoteSessionEnabled()
        const skipArchive =
          skipNextArchive || (persistentSession && !turnedOff)
        if (!autoDisabled) {
          reattachSessionIdRef.current = undefined
          reattachSequenceNumRef.current = undefined
          reattachWrittenCountRef.current = undefined
          reattachFirstUuidRef.current = undefined
          reattachOwnerSessionIdRef.current = undefined
          unregisterReattachArchiveRef.current?.()
          unregisterReattachArchiveRef.current = undefined
        }
        if (!outboundOnly) {
          if (turnedOff && !skipNextArchive) {
            clearBridgeSession(sessionId, transcriptPath)
          } else if (skipNextArchive && !autoDisabled) {
            clearBridgeSessionCache()
          } else {
            saveBridgeSession(
              sessionId,
              handle.bridgeSessionId,
              handle.getLastSequenceNum(),
              transcriptPath,
            )
          }
        }
        logForDebugging(
          `[bridge:repl] Hook cleanup: starting teardown for session=${handle.bridgeSessionId}${skipArchive ? ' (skipArchive)' : ''}`,
        )
        teardownPromiseRef.current = handle.teardown({ skipArchive })
        handleRef.current = null
        setReplBridgeHandle(null)
      }
      setAppState(prev => {
        if (
          !prev.replBridgeConnected &&
          !prev.replBridgeSessionActive &&
          !prev.replBridgeError
        ) {
          return prev
        }
        return {
          ...prev,
          replBridgeConnected: false,
          replBridgeSessionActive: false,
          replBridgeReconnecting: false,
          replBridgeConnectUrl: undefined,
          replBridgeSessionUrl: undefined,
          replBridgeEnvironmentId: undefined,
          replBridgeSessionId: undefined,
          replBridgeError: undefined,
          replBridgePermissionCallbacks: undefined,
        }
      })
      lastWrittenIndexRef.current = 0
    }
  }, [
    replBridgeEnabled,
    replBridgeOutboundOnly,
    setAppState,
    setMessages,
    addNotification,
    sendSystemInit,
    clock,
  ])

  // Write new messages as they appear.
  // Also re-runs when replBridgeConnected changes (bridge finishes init),
  // so any messages that arrived before the bridge was ready get written.
  useEffect(() => {
    if (!replBridgeConnected) return

    const handle = handleRef.current
    if (!handle) return

    // Clamp the index in case messages were compacted (array shortened).
    // After compaction the ref could exceed messages.length, and without
    // clamping no new messages would be forwarded.
    if (lastWrittenIndexRef.current > messages.length) {
      logForDebugging(
        `[bridge:repl] Compaction detected: lastWrittenIndex=${lastWrittenIndexRef.current} > messages.length=${messages.length}, clamping`,
      )
    }
    const startIndex = Math.min(lastWrittenIndexRef.current, messages.length)

    // Collect new messages since last write
    const newMessages: Message[] = []
    for (let i = startIndex; i < messages.length; i++) {
      const msg = messages[i]
      if (
        msg &&
        (msg.type === 'user' ||
          msg.type === 'assistant' ||
          (msg.type === 'system' && msg.subtype === 'local_command'))
      ) {
        newMessages.push(msg)
      }
    }
    lastWrittenIndexRef.current = messages.length

    if (newMessages.length > 0) {
      handle.writeMessages(newMessages)
    }
  }, [messages, replBridgeConnected])

  const sendBridgeResult = useCallback(() => {
    if (feature('BRIDGE_MODE')) {
      handleRef.current?.sendResult()
    }
  }, [])

  return { sendBridgeResult }
}

// When a user message arrives from claude.ai, inject it into the REPL.
// Preserves the original UUID so that when the message is forwarded
// back to CCR, it matches the original — avoiding duplicate messages.
//
// Async because file_attachments (if present) need a network fetch +
// disk write before we enqueue with the @path prefix. Caller doesn't
// await — messages with attachments just land in the queue slightly
// later, which is fine (web messages aren't rapid-fire).
async function handleInboundMessage(
  msg: SDKMessage,
  runIfImmediateCommand: (content: string) => boolean,
  // Not read
  _peerFrom: string | undefined,
): Promise<void> {
  try {
    const fields = extractInboundMessageFields(msg)
    if (!fields) return

    const { uuid } = fields

    if (
      typeof fields.content === 'string' &&
      runIfImmediateCommand(fields.content)
    ) {
      logForDebugging(
        `[bridge:repl] Ran immediate command without enqueue: ${fields.content.slice(0, 80)}${uuid ? ` uuid=${uuid}` : ''}`,
      )
      return
    }

    // Dynamic import keeps the bridge code out of non-BRIDGE_MODE builds.
    const { resolveAndPrepend } = await import(
      '../bridge/inboundAttachments.js'
    )
    let sanitized = fields.content
    if (feature('KAIROS_GITHUB_WEBHOOKS')) {
      /* eslint-disable @typescript-eslint/no-require-imports */
      const { sanitizeInboundWebhookContent } =
        require('../bridge/webhookSanitizer.js') as typeof import('../bridge/webhookSanitizer.js')
      /* eslint-enable @typescript-eslint/no-require-imports */
      sanitized = sanitizeInboundWebhookContent(fields.content)
    }
    const content = await resolveAndPrepend(msg, sanitized)

    const preview =
      typeof content === 'string'
        ? content.slice(0, 80)
        : `[${content.length} content blocks]`
    logForDebugging(
      `[bridge:repl] Injecting inbound user message: ${preview}${uuid ? ` uuid=${uuid}` : ''}`,
    )
    // Sender session for messages relayed from another Claude
    // session (peer origin); unset in external builds.
    let peerFrom: string | undefined = undefined
    enqueue({
      value: content,
      mode: 'prompt' as const,
      uuid,
      // skipSlashCommands stays true as defense-in-depth —
      // processUserInputBase overrides it internally when bridgeOrigin
      // is set AND the resolved command passes isBridgeSafeCommand.
      // This keeps exit-word suppression and immediate-command blocks
      // intact for any code path that checks skipSlashCommands directly.
      skipSlashCommands: true,
      // Peer-session messages are injected as meta instead of
      // bridge-origin.
      ...(peerFrom
        ? { origin: { kind: 'peer', from: peerFrom }, isMeta: true }
        : { bridgeOrigin: true, clientPlatform: fields.clientPlatform }),
    })
  } catch (e) {
    logForDebugging(
      `[bridge:repl] handleInboundMessage failed: ${e}`,
      { level: 'error' },
    )
  }
}

// Applies a remote set_permission_mode request. The verdict goes back to the
// bridge, which answers the control_request with it.
function handleSetPermissionMode(
  mode: InternalPermissionMode,
  store: AppStateStore,
  setAppState: SetAppState,
): { ok: true } | { ok: false; error: string } {
  // Policy guards MUST fire before transitionPermissionMode —
  // its internal auto-gate check is a defensive throw (with a
  // setAutoModeActive(true) side-effect BEFORE the throw) rather
  // than a graceful reject. Letting that throw escape would:
  // (1) leave STATE.autoModeActive=true while the mode is
  //     unchanged (3-way invariant violation per src/CLAUDE.md)
  // (2) fail to send a control_response → server kills WS
  // These mirror print.ts handleSetPermissionMode; the bridge
  // can't import the checks directly (bootstrap-isolation), so
  // it relies on this verdict to emit the error response.
  if (mode === 'bypassPermissions') {
    if (isBypassPermissionsModeDisabled()) {
      return {
        ok: false,
        error:
          'Cannot set permission mode to bypassPermissions because it is disabled by settings or configuration',
      }
    }
    if (
      !store.getState().toolPermissionContext
        .isBypassPermissionsModeAvailable
    ) {
      return {
        ok: false,
        error:
          'Cannot set permission mode to bypassPermissions because the session was not launched with --dangerously-skip-permissions',
      }
    }
  }
  if (
    feature('TRANSCRIPT_CLASSIFIER') &&
    mode === 'auto' &&
    !isAutoModeGateEnabled()
  ) {
    const reason = getAutoModeUnavailableReason()
    return {
      ok: false,
      error: reason
        ? `Cannot set permission mode to auto: ${getAutoModeUnavailableNotification(reason)}`
        : 'Cannot set permission mode to auto',
    }
  }
  // Guards passed — apply via the centralized transition so
  // prePlanMode stashing and auto-mode state sync all fire.
  setAppState(prev => {
    const current = prev.toolPermissionContext.mode
    if (current === mode) return prev
    const next = transitionPermissionMode(
      current,
      mode,
      prev.toolPermissionContext,
    )
    return {
      ...prev,
      toolPermissionContext: { ...next, mode },
    }
  })
  // Open permission dialogs recheck now that the mode changed.
  setImmediate(() => {
    permissionModeChangedSignal.emit()
  })
  return { ok: true }
}

// Build bridge permission callbacks so the interactive permission
// handler can race bridge responses against local user interaction.
function createBridgePermissionCallbacks(
  handle: ReplBridgeHandle,
  pendingPermissionHandlers: Map<
    string,
    (response: BridgePermissionResponse) => void
  >,
): BridgePermissionCallbacks {
  return {
    sendRequest(
      requestId,
      toolName,
      input,
      toolUseId,
      description,
      permissionSuggestions,
      blockedPath,
    ) {
      handle.sendControlRequest({
        type: 'control_request',
        request_id: requestId,
        request: {
          subtype: 'can_use_tool',
          tool_name: toolName,
          display_name: formatToolDisplayName(toolName),
          input,
          tool_use_id: toolUseId,
          description,
          ...(permissionSuggestions && {
            permission_suggestions: permissionSuggestions,
          }),
          ...(blockedPath && { blocked_path: blockedPath }),
        },
      })
    },
    sendResponse(requestId, response) {
      const payload: Record<string, unknown> = { ...response }
      handle.sendControlResponse({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: requestId,
          response: payload,
        },
      })
    },
    cancelRequest(requestId) {
      handle.sendControlCancelRequest(requestId)
      pendingPermissionHandlers.delete(requestId)
    },
    onResponse(requestId, handler) {
      pendingPermissionHandlers.set(requestId, handler)
      return () => {
        pendingPermissionHandlers.delete(requestId)
      }
    },
  }
}

// Writes the bridge session id into this background job's state. The stored
// sequence number goes with the previous id, so it is cleared.
async function saveBridgeSessionId(bridgeSessionId: string): Promise<void> {
  const jobDir = process.env.CLAUDE_JOB_DIR
  if (!jobDir) return
  try {
    const job = await readJobState(jobDir)
    if (!job || job.bridgeSessionId === bridgeSessionId) return
    await writeJobState(jobDir, {
      ...job,
      bridgeSessionId,
      bridgeSessionSeq: undefined,
      updatedAt: new Date().toISOString(),
    })
  } catch (error) {
    logError(error)
  }
}
