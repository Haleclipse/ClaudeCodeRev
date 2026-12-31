import { randomUUID } from 'crypto'
import { useCallback, useEffect, useMemo, useRef } from 'react'
import { setCwdState } from '../bootstrap/state.js'
import { BoundedUUIDSet } from '../bridge/bridgeMessaging.js'
import { useClock } from '../ink.js'
import type { SDKSystemMessage } from '../entrypoints/agentSdkTypes.js'
import type { SpinnerMode } from '../components/Spinner/types.js'
import type { SDKControlRequestInner } from '../entrypoints/sdk/controlTypes.js'
import type { RequestDialog } from '../dialogs/dialogContract.js'
import {
  type RemotePermissionResponse,
  type RemoteSessionConfig,
  RemoteSessionManager,
} from '../remote/RemoteSessionManager.js'
import {
  createSyntheticAssistantMessage,
  createToolStub,
} from '../remote/remotePermissionBridge.js'
import {
  convertSDKMessage,
  isSessionEndMessage,
} from '../remote/sdkMessageAdapter.js'
import { useSetAppState } from '../state/appStoreContext.js'
import type { AppState } from '../state/AppStateStore.js'
import type {
  InProgressToolUseIDsAction,
  Tool,
  ToolPermissionContext,
} from '../Tool.js'
import { findToolByName } from '../Tool.js'
import type { Message as MessageType } from '../types/message.js'
import type {
  PermissionAskDecision,
  PermissionMode,
} from '../types/permissions.js'
import { logForDebugging } from '../utils/debug.js'
import { errorMessage } from '../utils/errors.js'
import { truncateToWidth } from '../utils/format.js'
import {
  type ApiMetricsEvent,
  createSystemMessage,
  extractTextContent,
  handleMessageFromStream,
  type StreamingToolUse,
} from '../utils/messages.js'
import { generateSessionTitle } from '../utils/sessionTitle.js'
import { getToolPermissionDialog } from '../utils/swarm/toolPermissionDialog.js'
import type { RemoteMessageContent } from '../utils/teleport/api.js'
import {
  markSessionRead,
  reportClientPresence,
  updateSessionTitle,
} from '../utils/teleport/api.js'

// How long to wait for a response before showing a warning
const RESPONSE_TIMEOUT_MS = 60000 // 60 seconds
// Extended timeout during compaction — compact API calls take 5-30s and
// block other SDK messages, so the normal 60s timeout isn't enough when
// compaction itself runs close to the edge.
const COMPACTION_TIMEOUT_MS = 180000 // 3 minutes

type UseRemoteSessionProps = {
  config: RemoteSessionConfig | undefined
  setMessages: React.Dispatch<React.SetStateAction<MessageType[]>>
  setIsLoading: (loading: boolean) => void
  onInit: (initMessage: SDKSystemMessage) => void
  /** Shows the remote permission requests */
  requestDialog: RequestDialog
  toolPermissionContext: ToolPermissionContext
  tools: Tool[]
  setStreamingToolUses: React.Dispatch<
    React.SetStateAction<StreamingToolUse[]>
  >
  setStreamMode: React.Dispatch<React.SetStateAction<SpinnerMode>>
  setInProgressToolUseIDs: (action: InProgressToolUseIDsAction) => void
  recordApiMetricsEvent?: (metrics: ApiMetricsEvent) => void
  permissionMode: PermissionMode
}

type UseRemoteSessionResult = {
  isRemoteMode: boolean
  sendMessage: (
    content: RemoteMessageContent,
    opts?: { uuid?: string },
  ) => Promise<boolean>
  cancelRequest: () => void
  disconnect: () => void
  sendControlRequest: (request: SDKControlRequestInner) => Promise<unknown>
}

/**
 * Hook for managing a remote CCR session in the REPL.
 *
 * Handles:
 * - Event stream connection to CCR
 * - Converting SDK messages to REPL messages
 * - Sending user input to CCR via HTTP POST
 * - Permission request/response flow via the dialog channel
 */
export function useRemoteSession({
  config,
  setMessages,
  setIsLoading,
  onInit,
  requestDialog,
  toolPermissionContext,
  tools,
  setStreamingToolUses,
  setStreamMode,
  setInProgressToolUseIDs,
  recordApiMetricsEvent,
  permissionMode,
}: UseRemoteSessionProps): UseRemoteSessionResult {
  const isRemoteMode = !!config

  const clock = useClock()
  const setAppState = useSetAppState()
  const setConnStatus = useCallback(
    (s: AppState['remoteConnectionStatus']) =>
      setAppState(prev =>
        prev.remoteConnectionStatus === s
          ? prev
          : { ...prev, remoteConnectionStatus: s },
      ),
    [setAppState],
  )

  // Event-sourced count of subagents running inside the remote daemon child.
  // The viewer's own AppState.tasks is empty — tasks live in a different
  // process. task_started/task_notification reach us via the event stream.
  const runningTaskIdsRef = useRef(new Set<string>())
  const writeTaskCount = useCallback(() => {
    const n = runningTaskIdsRef.current.size
    setAppState(prev =>
      prev.remoteBackgroundTaskCount === n
        ? prev
        : { ...prev, remoteBackgroundTaskCount: n },
    )
  }, [setAppState])

  // Timer for detecting stuck sessions
  const responseTimeoutRef = useRef<(() => void) | null>(null)

  // Identifies this client in presence reports
  const clientIdRef = useRef(randomUUID())

  // Track whether the remote session is compacting. During compaction the
  // CLI worker is busy with an API call and won't emit messages for a while;
  // use a longer timeout and suppress spurious "unresponsive" warnings.
  const isCompactingRef = useRef(false)

  const managerRef = useRef<RemoteSessionManager | null>(null)

  // Set once a config has been seen; the no-config reset below only runs
  // after an initialized session.
  const wasInitializedRef = useRef(false)

  // Track whether we've already updated the session title (for no-initial-prompt sessions)
  const hasUpdatedTitleRef = useRef(false)

  // UUIDs of user messages we POSTed locally — the stream echoes them back and
  // we must filter them out when convertUserTextMessages is on, or the viewer
  // sees every typed message twice (once from local createUserMessage, once
  // from the echo). A single POST can echo MULTIPLE times with the same uuid:
  // the server may broadcast the POST directly to /subscribe, AND the worker
  // (cowork desktop / CLI daemon) echoes it again on its write path. A
  // delete-on-first-match Set would let the second echo through — use a
  // bounded ring instead. Cap is generous: users don't type 50 messages
  // faster than echoes arrive.
  // NOTE: this does NOT dedup history-vs-live overlap at attach time (nothing
  // seeds the set from history UUIDs; only sendMessage populates it).
  const sentUUIDsRef = useRef(new BoundedUUIDSet(50))

  // Keep a ref to tools so the stream callback doesn't go stale
  const toolsRef = useRef(tools)
  useEffect(() => {
    toolsRef.current = tools
  }, [tools])

  // The same for what a permission request is asked with
  const requestDialogRef = useRef(requestDialog)
  useEffect(() => {
    requestDialogRef.current = requestDialog
  }, [requestDialog])
  const toolPermissionContextRef = useRef(toolPermissionContext)
  useEffect(() => {
    toolPermissionContextRef.current = toolPermissionContext
  }, [toolPermissionContext])

  // Open permission dialogs by request id, to close them when the remote
  // cancels the request or the session is torn down
  const openDialogsRef = useRef(new Map<string, AbortController>())

  // Send later permission mode changes to the remote session
  const permissionModeRef = useRef(permissionMode)
  useEffect(() => {
    if (!config || config.viewerOnly) return
    if (permissionModeRef.current === permissionMode) return
    permissionModeRef.current = permissionMode
    if (permissionMode === 'bubble') return
    void managerRef.current
      ?.sendControlRequest({
        subtype: 'set_permission_mode',
        mode: permissionMode,
      })
      .catch(error => {
        setMessages(prev => [
          ...prev,
          createSystemMessage(
            `Couldn't change permission mode on the remote session — ${errorMessage(error)}`,
            'warning',
          ),
        ])
      })
  }, [permissionMode, config, setMessages])

  // Initialize and connect to remote session
  useEffect(() => {
    // The config went away after a session was initialized: reset connection
    // state (back to 'connecting') so nothing stale from the previous session
    // lingers. Without a prior config (local session) nothing is written.
    if (!config) {
      if (wasInitializedRef.current) {
        wasInitializedRef.current = false
        setConnStatus('connecting')
        setIsLoading(false)
        hasUpdatedTitleRef.current = false
        isCompactingRef.current = false
        runningTaskIdsRef.current.clear()
        writeTaskCount()
        setInProgressToolUseIDs({ action: 'clear' })
      }
      return
    }

    wasInitializedRef.current = true
    logForDebugging(
      `[useRemoteSession] Initializing for session ${config.sessionId}`,
    )

    const manager = new RemoteSessionManager(config, {
      onMessage: sdkMessage => {
        const parts = [`type=${sdkMessage.type}`]
        if ('subtype' in sdkMessage) parts.push(`subtype=${sdkMessage.subtype}`)
        if (sdkMessage.type === 'user') {
          const c = sdkMessage.message?.content
          parts.push(
            `content=${Array.isArray(c) ? c.map(b => b.type).join(',') : typeof c}`,
          )
        }
        logForDebugging(`[useRemoteSession] Received ${parts.join(' ')}`)

        // Clear response timeout on any message received — including the
        // stream echo of our own POST, which acts as a heartbeat. This must run
        // BEFORE the echo filter, or slow-to-stream agents (compaction, cold
        // start) spuriously trip the 60s unresponsive warning + reconnect.
        if (responseTimeoutRef.current) {
          responseTimeoutRef.current()
          responseTimeoutRef.current = null
        }

        // Echo filter: a user message we already added locally before POST is
        // not added again; the local one moves to the end of the list, where the
        // remote has it.
        // The server and/or worker round-trip our own send back on the stream
        // with the same uuid we passed to sendEventToRemoteSession. DO NOT delete on
        // match — the same uuid can echo more than once (server broadcast +
        // worker echo), and BoundedUUIDSet already caps growth via its ring.
        if (
          sdkMessage.type === 'user' &&
          sdkMessage.uuid &&
          sentUUIDsRef.current.has(sdkMessage.uuid)
        ) {
          const uuid = sdkMessage.uuid
          setMessages(prev => {
            const index = prev.findLastIndex(m => m.uuid === uuid)
            if (index === -1 || index === prev.length - 1) return prev
            const echoed = prev[index]!
            return prev.slice(0, index).concat(prev.slice(index + 1), echoed)
          })
          logForDebugging(
            `[useRemoteSession] Reconciled echoed user message ${uuid} to canonical position`,
          )
          return
        }
        // Handle init message - available slash commands and model
        if (sdkMessage.type === 'system' && sdkMessage.subtype === 'init') {
          logForDebugging(
            `[useRemoteSession] Init received with ${sdkMessage.slash_commands.length} slash commands`,
          )
          if (sdkMessage.cwd) setCwdState(sdkMessage.cwd)
          onInit(sdkMessage)
        }

        // Track remote subagent lifecycle for the "N in background" counter.
        // All task types (Agent/teammate/workflow/bash) flow through
        // registerTask() → task_started, and complete via task_notification.
        // Return early — these are status signals, not renderable messages.
        if (sdkMessage.type === 'system') {
          if (sdkMessage.subtype === 'task_started') {
            runningTaskIdsRef.current.add(sdkMessage.task_id)
            writeTaskCount()
            return
          }
          if (sdkMessage.subtype === 'task_notification') {
            runningTaskIdsRef.current.delete(sdkMessage.task_id)
            writeTaskCount()
            return
          }
          if (
            sdkMessage.subtype === 'task_progress' ||
            sdkMessage.subtype === 'task_updated' ||
            sdkMessage.subtype === 'notification'
          ) {
            return
          }
          // Track compaction state. The CLI emits status='compacting' at
          // the start and status=null when done; compact_boundary also
          // signals completion. Repeated 'compacting' status messages
          // (keep-alive ticks) update the ref but don't append to messages.
          if (sdkMessage.subtype === 'status') {
            const wasCompacting = isCompactingRef.current
            isCompactingRef.current = sdkMessage.status === 'compacting'
            if (wasCompacting && isCompactingRef.current) {
              return
            }
          }
          if (sdkMessage.subtype === 'compact_boundary') {
            isCompactingRef.current = false
          }
        }

        // Check if session ended
        if (isSessionEndMessage(sdkMessage)) {
          isCompactingRef.current = false
          setIsLoading(false)
        }

        // Clear in-progress tool_use IDs when their tool_result arrives.
        // Must read the RAW sdkMessage: in non-viewerOnly mode,
        // convertSDKMessage returns {type:'ignored'} for user messages, so the
        // delete would never fire post-conversion. Mirrors the add site below
        // and inProcessRunner.ts; without this the set grows unbounded for the
        // session lifetime (BQ: CCR cohort shows 5.2x higher RSS slope).
        if (sdkMessage.type === 'user') {
          const content = sdkMessage.message?.content
          if (Array.isArray(content)) {
            const resultIds: string[] = []
            for (const block of content) {
              if (block.type === 'tool_result') {
                resultIds.push(block.tool_use_id)
              }
            }
            if (resultIds.length > 0) {
              setInProgressToolUseIDs({ action: 'remove', ids: resultIds })
            }
          }
        }

        // Convert SDK message to REPL message. In viewerOnly mode, the
        // remote agent runs BriefTool (SendUserMessage) — its tool_use block
        // renders empty (userFacingName() === ''), actual content is in the
        // tool_result. So we must convert tool_results to render them.
        const converted = convertSDKMessage(
          sdkMessage,
          config.viewerOnly
            ? { convertToolResults: true, convertUserTextMessages: true }
            : { convertUserTextMessages: true },
        )

        if (converted.type === 'message') {
          // When we receive a complete message, clear streaming tool uses
          // since the complete message replaces the partial streaming state
          setStreamingToolUses(prev => (prev.length > 0 ? [] : prev))

          // Mark tool_use blocks as in-progress so the UI shows the correct
          // spinner state instead of "Waiting…" (queued). In local sessions,
          // toolOrchestration.ts handles this, but remote sessions receive
          // pre-built assistant messages without running local tool execution.
          if (converted.message.type === 'assistant') {
            const toolUseIds = converted.message.message.content
              .filter(block => block.type === 'tool_use')
              .map(block => block.id)
            if (toolUseIds.length > 0) {
              setInProgressToolUseIDs({ action: 'add', ids: toolUseIds })
            }
          }

          setMessages(prev => [...prev, converted.message])
          // Note: Don't stop loading on assistant messages - the agent may still be
          // working (tool use loops). Loading stops only on session end or permission request.
        } else if (converted.type === 'stream_event') {
          // Process streaming events to update UI in real-time
          handleMessageFromStream(converted.event, {
            onMessage: message => setMessages(prev => [...prev, message]),
            onUpdateLength: () => {
              // No-op for response length - remote sessions don't track this
            },
            onSetStreamMode: setStreamMode,
            onStreamingToolUses: setStreamingToolUses,
            onApiMetrics: recordApiMetricsEvent,
          })
        }
        // 'ignored' messages are silently dropped
      },
      onPermissionRequest: (request, requestId) => {
        logForDebugging(
          `[useRemoteSession] Permission request for tool: ${request.tool_name}`,
        )

        // Look up the Tool object by name, or create a stub for unknown tools
        const tool =
          findToolByName(toolsRef.current, request.tool_name) ??
          createToolStub(request.tool_name)

        const description =
          request.description ?? `${request.tool_name} requires permission`
        const permissionResult: PermissionAskDecision = {
          behavior: 'ask',
          message: description,
          suggestions: request.permission_suggestions,
          blockedPath: request.blocked_path,
        }
        const { dialog, descriptor } = getToolPermissionDialog({
          tool,
          input: request.input,
          description,
          toolUseID: request.tool_use_id,
          permissionResult,
          assistantMessage: createSyntheticAssistantMessage(request, requestId),
          theme: 'dark',
          toolPermissionContext: toolPermissionContextRef.current,
        })
        const controller = new AbortController()
        openDialogsRef.current.set(requestId, controller)
        // Pause loading indicator while waiting for permission
        setIsLoading(false)
        void requestDialogRef
          .current(dialog, descriptor, { signal: controller.signal })
          .then(answer => {
            // Cancelled by the remote or by the teardown: nothing to answer
            if (!openDialogsRef.current.delete(requestId)) return
            switch (answer.behavior) {
              case 'allow': {
                const response: RemotePermissionResponse = {
                  behavior: 'allow',
                  updatedInput: answer.updatedInput,
                }
                manager.respondToPermissionRequest(requestId, response)
                // Resume loading indicator after approving
                setIsLoading(true)
                return
              }
              case 'deny':
                manager.respondToPermissionRequest(requestId, {
                  behavior: 'deny',
                  message: answer.feedback ?? 'User denied permission',
                })
                return
              case 'cancelled':
                manager.respondToPermissionRequest(requestId, {
                  behavior: 'deny',
                  message: 'User aborted',
                })
                return
            }
          })
      },
      onPermissionCancelled: (requestId, _toolUseId) => {
        logForDebugging(
          `[useRemoteSession] Permission request cancelled: ${requestId}`,
        )
        const controller = openDialogsRef.current.get(requestId)
        if (controller) {
          openDialogsRef.current.delete(requestId)
          controller.abort()
        }
        setIsLoading(true)
      },
      onConnected: () => {
        logForDebugging('[useRemoteSession] Connected')
        setConnStatus('connected')
      },
      onReconnecting: () => {
        logForDebugging('[useRemoteSession] Reconnecting')
        setConnStatus('reconnecting')
        // Stream gap = we may miss task_notification events. Clear rather than
        // drift high forever. Undercounts tasks that span the gap; accepted.
        runningTaskIdsRef.current.clear()
        writeTaskCount()
        // Same for tool_use IDs: missed tool_result during the gap would
        // leave stale spinner state forever.
        setInProgressToolUseIDs({ action: 'clear' })
      },
      onDisconnected: () => {
        logForDebugging('[useRemoteSession] Disconnected')
        setConnStatus('disconnected')
        setIsLoading(false)
        runningTaskIdsRef.current.clear()
        writeTaskCount()
        setInProgressToolUseIDs({ action: 'clear' })
      },
      onError: error => {
        logForDebugging(`[useRemoteSession] Error: ${error.message}`)
      },
    })

    managerRef.current = manager
    manager.connect()

    // Report this client's presence, refreshed as often as the server asks
    const clientId = clientIdRef.current
    let cancelPresence: (() => void) | null = null
    void reportClientPresence(config.sessionId, clientId).then(
      refreshSeconds => {
        if (managerRef.current !== manager || refreshSeconds == null) return
        const intervalMs = refreshSeconds * 1000
        const refresh = () => {
          try {
            void reportClientPresence(config.sessionId, clientId)
          } finally {
            cancelPresence = clock.setTimeout(refresh, intervalMs)
          }
        }
        cancelPresence = clock.setTimeout(refresh, intervalMs)
      },
    )

    // An attach whose preflight check fails ends with the reason
    void config.preflightCheck?.catch(error => {
      if (managerRef.current !== manager) return
      setMessages(prev => [
        ...prev,
        createSystemMessage(errorMessage(error), 'warning'),
      ])
      manager.disconnect()
      managerRef.current = null
      setConnStatus('disconnected')
      setIsLoading(false)
      runningTaskIdsRef.current.clear()
      writeTaskCount()
      setInProgressToolUseIDs({ action: 'clear' })
    })

    return () => {
      logForDebugging('[useRemoteSession] Cleanup - disconnecting')
      // Clear any pending timeout
      if (responseTimeoutRef.current) {
        responseTimeoutRef.current()
        responseTimeoutRef.current = null
      }
      if (cancelPresence) {
        cancelPresence()
        cancelPresence = null
      }
      const openPermissionDialogs = openDialogsRef.current
      for (const controller of openPermissionDialogs.values()) {
        controller.abort()
      }
      openPermissionDialogs.clear()
      void reportClientPresence(config.sessionId, clientId, true)
      void markSessionRead(config.sessionId)
      manager.disconnect()
      managerRef.current = null
    }
  }, [
    config,
    setMessages,
    setIsLoading,
    onInit,
    setStreamingToolUses,
    setStreamMode,
    setInProgressToolUseIDs,
    setConnStatus,
    writeTaskCount,
    recordApiMetricsEvent,
    clock,
  ])

  // Send a user message to the remote session
  const sendMessage = useCallback(
    async (
      content: RemoteMessageContent,
      opts?: { uuid?: string },
    ): Promise<boolean> => {
      const manager = managerRef.current
      if (!manager) {
        logForDebugging('[useRemoteSession] Cannot send - no manager')
        return false
      }

      // Clear any existing timeout
      responseTimeoutRef.current?.()

      setIsLoading(true)

      // Track locally-added message UUIDs so the stream echo can be filtered.
      // Must record BEFORE the POST to close the race where the echo arrives
      // before the POST promise resolves.
      if (opts?.uuid) sentUUIDsRef.current.add(opts.uuid)

      const result = await manager.sendMessage(content, opts)

      if (!result.ok) {
        // No need to undo the pre-POST add — BoundedUUIDSet's ring evicts it.
        setMessages(prev => [
          ...prev,
          createSystemMessage(
            `Couldn't send your message — ${result.reason}. It wasn't delivered to the remote session.`,
            'warning',
          ),
        ])
        setIsLoading(false)
        return false
      }

      // Update the session title after the first message when no initial prompt was provided.
      // This gives the session a meaningful title on claude.ai instead of "Background task".
      // Skip in viewerOnly mode — the remote agent owns the session title.
      // Skip when attached to an existing session, which already has one.
      if (
        !hasUpdatedTitleRef.current &&
        config &&
        !config.hasInitialPrompt &&
        !config.viewerOnly &&
        !config.isAttachToExisting
      ) {
        hasUpdatedTitleRef.current = true
        const sessionId = config.sessionId
        // Extract plain text from content (may be string or content block array)
        const description =
          typeof content === 'string'
            ? content
            : extractTextContent(content, ' ')
        if (description) {
          // generateSessionTitle never rejects (wraps body in try/catch,
          // returns null on failure), so no .catch needed on this chain.
          void generateSessionTitle(
            description,
            new AbortController().signal,
          ).then(title => {
            void updateSessionTitle(
              sessionId,
              title ?? truncateToWidth(description, 75),
            )
          })
        }
      }

      // Start timeout to detect stuck sessions. Skip in viewerOnly mode —
      // the remote agent may be idle-shut and take >60s to respawn.
      // Use a longer timeout when the remote session is compacting, since
      // the CLI worker is busy with an API call and won't emit messages.
      if (!config?.viewerOnly) {
        const timeoutMs = isCompactingRef.current
          ? COMPACTION_TIMEOUT_MS
          : RESPONSE_TIMEOUT_MS
        responseTimeoutRef.current = clock.setTimeout(() => {
          logForDebugging(
            '[useRemoteSession] Response timeout - attempting reconnect',
          )
          // Add a warning message to the conversation
          const warningMessage = createSystemMessage(
            'Remote session may be unresponsive. Attempting to reconnect…',
            'warning',
          )
          setMessages(prev => [...prev, warningMessage])

          // Attempt to reconnect the stream - the subscription may have become stale
          manager.reconnect()
        }, timeoutMs)
      }

      return true
    },
    [config, setIsLoading, setMessages, clock],
  )

  // Cancel the current request on the remote session
  const cancelRequest = useCallback(() => {
    // Clear any pending timeout
    if (responseTimeoutRef.current) {
      responseTimeoutRef.current()
      responseTimeoutRef.current = null
    }

    // Send interrupt signal to CCR. Skip in viewerOnly mode — Ctrl+C
    // should never interrupt the remote agent.
    if (!config?.viewerOnly) {
      managerRef.current?.cancelSession()
    }

    setIsLoading(false)
  }, [config, setIsLoading])

  const sendControlRequest = useCallback(
    (request: SDKControlRequestInner): Promise<unknown> => {
      const manager = managerRef.current
      if (!manager) {
        return Promise.reject(
          Error('[useRemoteSession] Cannot send control request: no manager'),
        )
      }
      return manager.sendControlRequest(request)
    },
    [],
  )

  // Disconnect from the session
  const disconnect = useCallback(() => {
    // Clear any pending timeout
    if (responseTimeoutRef.current) {
      responseTimeoutRef.current()
      responseTimeoutRef.current = null
    }
    managerRef.current?.disconnect()
    managerRef.current = null
  }, [])

  // All five fields are already stable (boolean derived from a prop that
  // doesn't change mid-session, four useCallbacks with stable deps). The
  // result object is consumed by REPL's onSubmit useCallback deps — without
  // memoization the fresh literal invalidates onSubmit on every REPL render,
  // which in turn churns PromptInput's props and downstream memoization.
  return useMemo(
    () => ({
      isRemoteMode,
      sendMessage,
      cancelRequest,
      disconnect,
      sendControlRequest,
    }),
    [
      isRemoteMode,
      sendMessage,
      cancelRequest,
      disconnect,
      sendControlRequest,
    ],
  )
}
