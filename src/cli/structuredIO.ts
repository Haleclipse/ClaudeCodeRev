import { feature } from 'bun:bundle'
import type {
  ElicitResult,
  JSONRPCMessage,
} from '@modelcontextprotocol/sdk/types.js'
import { randomUUID, type UUID } from 'crypto'
import type { AssistantMessage } from 'src//types/message.js'
import { getSessionId } from 'src/bootstrap/state.js'
import type {
  HookInput,
  HookJSONOutput,
  PermissionUpdate,
  SDKMessage,
  SDKUserMessage,
} from 'src/entrypoints/agentSdkTypes.js'
import {
  SDKControlElicitationResponseSchema,
  SDKControlHostAuthTokenRefreshResponseSchema,
  SDKControlOAuthTokenRefreshResponseSchema,
  SDKControlRequestUserDialogResponseSchema,
  StdoutMessageSchema,
} from 'src/entrypoints/sdk/controlSchemas.js'
import type {
  SDKControlRequest,
  SDKControlResponse,
  StdinMessage,
  StdoutMessage,
} from 'src/entrypoints/sdk/controlTypes.js'
import type { CanUseToolFn } from 'src/hooks/useCanUseTool.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from 'src/services/analytics/index.js'
import {
  isUserActionMessage,
  isUserDialogRequest,
  recordUserActivity,
} from 'src/services/userActivity.js'
import type { Tool, ToolPermissionContext, ToolUseContext } from 'src/Tool.js'
import { ASK_USER_QUESTION_TOOL_NAME } from 'src/tools/AskUserQuestionTool/prompt.js'
import { suggestionForExactCommand } from 'src/tools/BashTool/bashPermissions.js'
import { BASH_TOOL_NAME } from 'src/tools/BashTool/toolName.js'
import { CONNECT_GITHUB_TOOL_NAME } from 'src/tools/ConnectGitHubTool/constants.js'
import { EXIT_PLAN_MODE_TOOL_NAME } from 'src/tools/ExitPlanModeTool/constants.js'
import { POWERSHELL_TOOL_NAME } from 'src/tools/PowerShellTool/toolName.js'
import { WEB_FETCH_TOOL_NAME } from 'src/tools/WebFetchTool/prompt.js'
import { type HookCallback, hookJSONOutputSchema } from 'src/types/hooks.js'
import { logForDebugging } from 'src/utils/debug.js'
import { logForDiagnosticsNoPII } from 'src/utils/diagLogs.js'
import { AbortError } from 'src/utils/errors.js'
import {
  type Output as PermissionToolOutput,
  permissionPromptToolResultToPermissionDecision,
  outputSchema as permissionToolOutputSchema,
} from 'src/utils/permissions/PermissionPromptToolResultSchema.js'
import type {
  PermissionDecision,
  PermissionDecisionReason,
} from 'src/utils/permissions/PermissionResult.js'
import {
  checkRuleBasedPermissions,
  findSafetyCheckReason,
  guardHookUpdatedInput,
  hasPermissionsToUseTool,
} from 'src/utils/permissions/permissions.js'
import { writeToStdout } from 'src/utils/process.js'
import { SandboxManager } from 'src/utils/sandbox/sandbox-adapter.js'
import { jsonStringify } from 'src/utils/slowOperations.js'
import { z } from 'zod/v4'
import type { CommandLifecycleListener } from '../utils/commandLifecycle.js'
import { formatToolDisplayName } from '../bridge/bridgePermissionCallbacks.js'
import { getPermissionContext } from '../utils/contextLayers.js'
import { normalizeControlMessageKeys } from '../utils/controlMessageCompat.js'
import { executePermissionRequestHooks } from '../utils/hooks.js'
import {
  applyPermissionUpdates,
  persistPermissionUpdates,
} from '../utils/permissions/PermissionUpdate.js'
import {
  type RequiresActionDetails,
  type SessionExternalMetadata,
  type SessionInternalMetadata,
  SessionState,
} from '../utils/sessionState.js'
import { jsonParse } from '../utils/slowOperations.js'
import { Stream } from '../utils/stream.js'
import { ndjsonSafeStringify } from './ndjsonSafeStringify.js'

/**
 * Synthetic tool name used when forwarding sandbox network permission
 * requests via the can_use_tool control_request protocol. SDK hosts
 * see this as a normal tool permission prompt.
 */
export const SANDBOX_NETWORK_ACCESS_TOOL_NAME = 'SandboxNetworkAccess'

function serializeDecisionReason(
  reason: PermissionDecisionReason | undefined,
): string | undefined {
  if (!reason) {
    return undefined
  }

  if (
    (feature('BASH_CLASSIFIER') || feature('TRANSCRIPT_CLASSIFIER')) &&
    reason.type === 'classifier'
  ) {
    return reason.reason
  }
  switch (reason.type) {
    case 'rule':
    case 'mode':
    case 'subcommandResults':
    case 'permissionPromptTool':
      return undefined
    case 'hook':
    case 'asyncAgent':
    case 'sandboxOverride':
    case 'workingDir':
    case 'safetyCheck':
    case 'other':
      return reason.reason
  }
}

/**
 * One-line summary of a tool call for push surfaces, '' when the tool has none.
 */
function describeToolUseForPush(
  tool: Tool,
  input: Record<string, unknown>,
): string {
  // Per-tool summary methods may throw on malformed input; permission
  // handling must not break because of a bad description.
  try {
    return (
      tool.getToolUseSummary?.(input) ??
      tool.getActivityDescription?.(input) ??
      ''
    )
  } catch (e) {
    logForDebugging(`describeToolUseForPush failed: ${e}`, {
      level: 'error',
    })
    return ''
  }
}

/**
 * Label and body for tools that wait on the user's answer; undefined for
 * every other tool.
 */
function describeInteractiveToolForPush(
  tool: Tool,
  input: Record<string, unknown>,
): { label: string; body: string } | undefined {
  if (!tool.requiresUserInteraction?.()) return
  switch (tool.name) {
    case ASK_USER_QUESTION_TOOL_NAME: {
      const questions = Array.isArray(input?.questions) ? input.questions : []
      const first = questions[0]
      const text = first?.header || first?.question
      const more =
        questions.length > 1 ? ` (+${questions.length - 1} more)` : ''
      return { label: 'Question', body: text ? text + more : 'Tap to answer' }
    }
    case EXIT_PLAN_MODE_TOOL_NAME:
      return { label: 'Plan', body: 'Plan ready for review' }
    case CONNECT_GITHUB_TOOL_NAME:
      return { label: formatToolDisplayName(tool.name), body: '' }
    default:
      return { label: formatToolDisplayName(tool.name), body: '' }
  }
}

function buildRequiresActionDetails(
  tool: Tool,
  input: Record<string, unknown>,
  toolUseID: string,
  requestId: string,
): RequiresActionDetails {
  const interactive = describeInteractiveToolForPush(tool, input)
  if (interactive) {
    return {
      tool_name: tool.name,
      display_tool_name: interactive.label,
      action_description: interactive.body,
      raw_command: undefined,
      tool_use_id: toolUseID,
      request_id: '',
      input,
    }
  }
  const rawCommand =
    (tool.name === BASH_TOOL_NAME || tool.name === POWERSHELL_TOOL_NAME) &&
    typeof input.command === 'string'
      ? input.command
      : undefined
  return {
    tool_name: tool.name,
    display_tool_name: formatToolDisplayName(tool.name),
    action_description: describeToolUseForPush(tool, input),
    raw_command: rawCommand,
    tool_use_id: toolUseID,
    request_id: requestId,
    input,
  }
}

type PendingRequest<T> = {
  resolve: (result: T) => void
  reject: (error: unknown) => void
  schema?: z.Schema
  request: SDKControlRequest
}

/**
 * Provides a structured way to read and write SDK messages from stdio,
 * capturing the SDK protocol.
 */
// Maximum number of resolved tool_use IDs to track. Once exceeded, the oldest
// entry is evicted. This bounds memory in very long sessions while keeping
// enough history to catch duplicate control_response deliveries.
const MAX_RESOLVED_TOOL_USE_IDS = 1000

// Timeout for the oauth_token_refresh control request
const OAUTH_TOKEN_REFRESH_TIMEOUT_MS = 30_000
// Default timeout for the host_auth_token_refresh control request
const HOST_AUTH_TOKEN_REFRESH_TIMEOUT_MS = 30_000
// No output for this long while running logs tengu_sdk_stall (once per run)
const SDK_STALL_THRESHOLD_MS = 300_000
// Fraction of non-system outbound messages checked against StdoutMessageSchema
const SCHEMA_VIOLATION_SAMPLE_RATE = 0.01

/** Permission prompt display hints an MCP server attaches to an elicitation. */
export type ElicitationPermissionDisplay = {
  title?: string
  displayName?: string
  description?: string
}

/** A shell command run without a model turn; only ever received */
export type BashCommandInputMessage = {
  type: 'bash_command'
  command: string
  cwd?: string
  uuid?: UUID
  session_id?: string
}

export class StructuredIO {
  readonly structuredInput: AsyncGenerator<
    StdinMessage | SDKMessage | BashCommandInputMessage
  >
  private readonly pendingRequests = new Map<string, PendingRequest<unknown>>()

  // CCR external_metadata and internal_metadata read back on worker start;
  // null when the transport doesn't restore. Assigned by RemoteIO.
  restoredWorkerState: Promise<{
    external: SessionExternalMetadata | null
    internal: SessionInternalMetadata | null
  } | null> = Promise.resolve(null)

  private inputClosed = false
  private unexpectedResponseCallback?: (
    response: SDKControlResponse,
  ) => Promise<void>

  // Tracks tool_use IDs that have been resolved through the normal permission
  // flow (or aborted by a hook). When a duplicate control_response arrives
  // after the original was already handled, this Set prevents the orphan
  // handler from re-processing it — which would push duplicate assistant
  // messages into mutableMessages and cause a 400 "tool_use ids must be unique"
  // error from the API.
  private readonly resolvedToolUseIds = new Set<string>()
  private prependedLines: string[] = []
  // Output-stall detection (tengu_sdk_stall), see trackWrite
  private stallTimer?: ReturnType<typeof setTimeout>
  private stallFired = false
  private readonly createdAt = Date.now()
  private onControlRequestSent?: (request: SDKControlRequest) => void
  private onControlRequestResolved?: (requestId: string) => void
  onCommandLifecycle?: CommandLifecycleListener
  readonly sessionState: SessionState

  // sendRequest() and print.ts both enqueue here; the drain loop is the
  // only writer. Prevents control_request from overtaking queued stream_events.
  readonly outbound = new Stream<StdoutMessage>()

  constructor(
    private readonly input: AsyncIterable<string>,
    private readonly replayUserMessages?: boolean,
    sessionState?: SessionState,
  ) {
    this.input = input
    this.sessionState = sessionState ?? new SessionState()
    this.structuredInput = this.read()
  }

  /**
   * Records a tool_use ID as resolved so that late/duplicate control_response
   * messages for the same tool are ignored by the orphan handler.
   */
  private trackResolvedToolUseId(request: SDKControlRequest): void {
    if (request.request.subtype === 'can_use_tool') {
      this.resolvedToolUseIds.add(request.request.tool_use_id)
      if (this.resolvedToolUseIds.size > MAX_RESOLVED_TOOL_USE_IDS) {
        // Evict the oldest entry (Sets iterate in insertion order)
        const first = this.resolvedToolUseIds.values().next().value
        if (first !== undefined) {
          this.resolvedToolUseIds.delete(first)
        }
      }
    }
  }

  /** Flush pending internal events. No-op for non-remote IO. Overridden by RemoteIO. */
  flushInternalEvents(): Promise<void> {
    return Promise.resolve()
  }

  /** Flush pending delivery acks. Overridden by RemoteIO; no-op otherwise. */
  flushDeliveryAcks(): Promise<void> {
    return Promise.resolve()
  }

  /** Flush pending session state reports. Non-remote IO has none. */
  flushSessionState(): Promise<void> {
    return Promise.resolve()
  }

  /** Internal-event queue depth. Overridden by RemoteIO; zero otherwise. */
  get internalEventsPending(): number {
    return 0
  }

  /**
   * Queue a user turn to be yielded before the next message from this.input.
   * Works before iteration starts and mid-stream — read() re-checks
   * prependedLines between each yielded message.
   */
  prependUserMessage(content: string): void {
    this.prependedLines.push(
      jsonStringify({
        type: 'user',
        session_id: '',
        message: { role: 'user', content },
        parent_tool_use_id: null,
      } satisfies SDKUserMessage) + '\n',
    )
  }

  private async *read() {
    let content = ''

    // Called once before for-await (an empty this.input otherwise skips the
    // loop body entirely), then again per block. prependedLines re-check is
    // inside the while so a prepend pushed between two messages in the SAME
    // block still lands first.
    const splitAndProcess = async function* (this: StructuredIO) {
      for (;;) {
        if (this.prependedLines.length > 0) {
          content = this.prependedLines.join('') + content
          this.prependedLines = []
        }
        const newline = content.indexOf('\n')
        if (newline === -1) break
        const line = content.slice(0, newline)
        content = content.slice(newline + 1)
        const message = await this.processLine(line)
        if (message) {
          logForDiagnosticsNoPII('info', 'cli_stdin_message_parsed', {
            type: message.type,
          })
          yield message
        }
      }
    }.bind(this)

    yield* splitAndProcess()

    for await (const block of this.input) {
      content += block
      yield* splitAndProcess()
    }
    if (content) {
      const message = await this.processLine(content)
      if (message) {
        yield message
      }
    }
    this.inputClosed = true
    for (const request of this.pendingRequests.values()) {
      // Reject all pending requests if the input stream
      request.reject(
        new Error('Tool permission stream closed before response received'),
      )
    }
  }

  getPendingPermissionRequests() {
    return Array.from(this.pendingRequests.values())
      .map(entry => entry.request)
      .filter(pr => pr.request.subtype === 'can_use_tool')
  }

  setUnexpectedResponseCallback(
    callback: (response: SDKControlResponse) => Promise<void>,
  ): void {
    this.unexpectedResponseCallback = callback
  }

  /**
   * Inject a control_response message to resolve a pending permission request.
   * Used by the bridge to feed permission responses from claude.ai into the
   * SDK permission flow.
   *
   * Also sends a control_cancel_request to the SDK consumer so its canUseTool
   * callback is aborted via the signal — otherwise the callback hangs.
   */
  injectControlResponse(response: SDKControlResponse): void {
    const requestId = response.response?.request_id
    if (!requestId) return
    const request = this.pendingRequests.get(requestId)
    if (!request) return
    this.trackResolvedToolUseId(request.request)
    this.pendingRequests.delete(requestId)
    // Cancel the SDK consumer's canUseTool callback — the bridge won.
    void this.write({
      type: 'control_cancel_request',
      request_id: requestId,
    })
    if (response.response.subtype === 'error') {
      request.reject(new Error(response.response.error))
    } else {
      const result = response.response.response
      if (request.schema) {
        try {
          request.resolve(request.schema.parse(result))
        } catch (error) {
          request.reject(error)
        }
      } else {
        request.resolve({})
      }
    }
  }

  /**
   * Register a callback invoked whenever a can_use_tool control_request
   * is written to stdout. Used by the bridge to forward permission
   * requests to claude.ai.
   */
  setOnControlRequestSent(
    callback: ((request: SDKControlRequest) => void) | undefined,
  ): void {
    this.onControlRequestSent = callback
  }

  /**
   * Register a callback invoked when a can_use_tool control_response arrives
   * from the SDK consumer (via stdin). Used by the bridge to cancel the
   * stale permission prompt on claude.ai when the SDK consumer wins the race.
   */
  setOnControlRequestResolved(
    callback: ((requestId: string) => void) | undefined,
  ): void {
    this.onControlRequestResolved = callback
  }

  private async processLine(
    line: string,
  ): Promise<
    StdinMessage | SDKMessage | BashCommandInputMessage | undefined
  > {
    // Skip empty lines (e.g. from double newlines in piped stdin)
    if (!line) {
      return undefined
    }
    try {
      const message = normalizeControlMessageKeys(jsonParse(line)) as
        | StdinMessage
        | SDKMessage
        | BashCommandInputMessage
      if (message.type === 'keep_alive') {
        // Silently ignore keep-alive messages
        return undefined
      }
      if (message.type === 'update_environment_variables') {
        // Apply environment variable updates directly to process.env.
        // Used by bridge session runner for auth token refresh
        // (CLAUDE_CODE_SESSION_ACCESS_TOKEN) which must be readable
        // by the REPL process itself, not just child Bash commands.
        const keys = Object.keys(message.variables)
        for (const [key, value] of Object.entries(message.variables)) {
          process.env[key] = value
        }
        logForDebugging(
          `[structuredIO] applied update_environment_variables: ${keys.join(', ')}`,
        )
        return undefined
      }
      if (message.type === 'control_response') {
        // Close lifecycle for every control_response, including duplicates
        // and orphans — orphans don't yield to print.ts's main loop, so this
        // is the only path that sees them. uuid is server-injected into the
        // payload.
        const uuid =
          'uuid' in message && typeof message.uuid === 'string'
            ? message.uuid
            : undefined
        if (uuid) {
          this.onCommandLifecycle?.(uuid, 'completed')
        }
        const request = this.pendingRequests.get(message.response.request_id)
        if (!request) {
          // Check if this tool_use was already resolved through the normal
          // permission flow. Duplicate control_response deliveries (e.g. from
          // WebSocket reconnects) arrive after the original was handled, and
          // re-processing them would push duplicate assistant messages into
          // the conversation, causing API 400 errors.
          const responsePayload =
            message.response.subtype === 'success'
              ? message.response.response
              : undefined
          const toolUseID = responsePayload?.toolUseID
          if (
            typeof toolUseID === 'string' &&
            this.resolvedToolUseIds.has(toolUseID)
          ) {
            logForDebugging(
              `Ignoring duplicate control_response for already-resolved toolUseID=${toolUseID} request_id=${message.response.request_id}`,
            )
            return undefined
          }
          if (this.unexpectedResponseCallback) {
            await this.unexpectedResponseCallback(message)
          }
          return undefined // Ignore responses for requests we don't know about
        }
        this.trackResolvedToolUseId(request.request)
        this.pendingRequests.delete(message.response.request_id)
        // Notify the bridge when the SDK consumer resolves a can_use_tool
        // request, so it can cancel the stale permission prompt on claude.ai.
        if (
          request.request.request.subtype === 'can_use_tool' &&
          this.onControlRequestResolved
        ) {
          this.onControlRequestResolved(message.response.request_id)
        }
        // An error response is an answer too
        if (isUserDialogRequest(request.request)) recordUserActivity()

        if (message.response.subtype === 'error') {
          request.reject(new Error(message.response.error))
          return undefined
        }
        const result = message.response.response
        if (request.schema) {
          try {
            request.resolve(request.schema.parse(result))
          } catch (error) {
            request.reject(error)
          }
        } else {
          request.resolve({})
        }
        // Propagate control responses when replay is enabled
        if (this.replayUserMessages) {
          return message
        }
        return undefined
      }
      if (isUserActionMessage(message)) recordUserActivity()
      if (
        message.type !== 'user' &&
        message.type !== 'bash_command' &&
        message.type !== 'control_request' &&
        message.type !== 'assistant' &&
        message.type !== 'system'
      ) {
        logForDebugging(`Ignoring unknown message type: ${message.type}`, {
          level: 'warn',
        })
        return undefined
      }
      if (message.type === 'control_request') {
        if (!message.request) {
          exitWithMessage(`Error: Missing request on control_request`)
        }
        return message
      }
      if (message.type === 'assistant' || message.type === 'system') {
        return message
      }
      // A shell command, not a user-role message
      if (message.type === 'bash_command') {
        return message
      }
      if (message.message.role !== 'user') {
        exitWithMessage(
          `Error: Expected message role 'user', got '${message.message.role}'`,
        )
      }
      return message
    } catch (error) {
      exitWithMessage(`Error parsing streaming input line: ${line}: ${error}`)
    }
  }

  // Re-arms stall detection for a new run
  resetStallWatchdog(): void {
    this.stallFired = false
  }

  // Called for every outbound message: re-arms the stall timer (not after a
  // result message) and samples messages for schema validation.
  protected trackWrite(message: StdoutMessage): void {
    if (this.stallTimer) clearTimeout(this.stallTimer)
    if (message.type !== 'result' && !this.stallFired) {
      this.stallTimer = setTimeout(
        (lastMessageType: string) => {
          if (this.sessionState.getState() !== 'running') return
          this.stallFired = true
          logEvent('tengu_sdk_stall', {
            session_age_ms: Date.now() - this.createdAt,
            session_state:
              this.sessionState.getState() as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
            last_message_type:
              lastMessageType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
            pending_control_requests: this.pendingRequests.size,
          })
        },
        SDK_STALL_THRESHOLD_MS,
        message.type,
      )
      this.stallTimer.unref()
    }
    // StdoutMessage (generated stub) doesn't list the SDK message types
    if (
      (message as { type: string }).type !== 'system' &&
      Math.random() < SCHEMA_VIOLATION_SAMPLE_RATE
    ) {
      const result = StdoutMessageSchema().safeParse(message)
      if (!result.success) {
        logEvent('tengu_sdk_schema_violation', {
          message_type:
            message.type as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          error_path: (result.error.issues[0]?.path.join('.') ??
            '') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        })
      }
    }
  }

  async write(message: StdoutMessage): Promise<void> {
    this.trackWrite(message)
    writeToStdout(ndjsonSafeStringify(message) + '\n')
  }

  private async sendRequest<Response>(
    request: SDKControlRequest['request'],
    schema: z.Schema,
    signal?: AbortSignal,
    requestId: string = randomUUID(),
  ): Promise<Response> {
    const message: SDKControlRequest = {
      type: 'control_request',
      request_id: requestId,
      request,
    }
    if (this.inputClosed) {
      throw new Error('Stream closed')
    }
    if (signal?.aborted) {
      throw new Error('Request aborted')
    }
    this.outbound.enqueue(message)
    if (request.subtype === 'can_use_tool' && this.onControlRequestSent) {
      this.onControlRequestSent(message)
    }
    const aborted = () => {
      this.outbound.enqueue({
        type: 'control_cancel_request',
        request_id: requestId,
      })
      // Immediately reject the outstanding promise, without
      // waiting for the host to acknowledge the cancellation.
      const request = this.pendingRequests.get(requestId)
      if (request) {
        // Track the tool_use ID as resolved before rejecting, so that a
        // late response from the host is ignored by the orphan handler.
        this.trackResolvedToolUseId(request.request)
        request.reject(new AbortError())
      }
    }
    if (signal) {
      signal.addEventListener('abort', aborted, {
        once: true,
      })
    }
    const startedAt = Date.now()
    try {
      return await new Promise<Response>((resolve, reject) => {
        this.pendingRequests.set(requestId, {
          request: {
            type: 'control_request',
            request_id: requestId,
            request,
          },
          resolve: result => {
            resolve(result as Response)
          },
          reject,
          schema,
        })
      })
    } finally {
      logEvent('tengu_sdk_control_roundtrip', {
        subtype:
          request.subtype as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        duration_ms: Date.now() - startedAt,
        aborted: signal?.aborted ?? false,
      })
      if (signal) {
        signal.removeEventListener('abort', aborted)
      }
      this.pendingRequests.delete(requestId)
    }
  }

  createCanUseTool(
    onPermissionPrompt?: (details: RequiresActionDetails) => void,
  ): CanUseToolFn {
    return async (
      tool: Tool,
      input: { [key: string]: unknown },
      toolUseContext: ToolUseContext,
      assistantMessage: AssistantMessage,
      toolUseID: string,
      forceDecision?: PermissionDecision,
    ): Promise<PermissionDecision> => {
      const mainPermissionResult =
        forceDecision ??
        (await hasPermissionsToUseTool(
          tool,
          input,
          toolUseContext,
          assistantMessage,
          toolUseID,
        ))
      // If the tool is allowed or denied, return the result
      if (mainPermissionResult.behavior === 'allow') {
        return mainPermissionResult
      }
      if (mainPermissionResult.behavior === 'deny') {
        // Tell the SDK host about the denial, which shows no permission prompt
        const reason = mainPermissionResult.decisionReason
        this.outbound.enqueue({
          type: 'system',
          subtype: 'permission_denied',
          tool_name: tool.name,
          tool_use_id: toolUseID,
          agent_id: toolUseContext.agentId,
          decision_reason_type: reason?.type,
          decision_reason: serializeDecisionReason(reason),
          message: mainPermissionResult.message,
          uuid: randomUUID(),
          session_id: getSessionId(),
        })
        return mainPermissionResult
      }

      // When the Bash suggestions only last for this session, put rules from
      // the command itself ahead of them, so the host can offer one that is
      // saved in local settings
      let suggestions = mainPermissionResult.suggestions
      if (
        tool.name === BASH_TOOL_NAME &&
        typeof input.command === 'string' &&
        suggestions?.length &&
        !suggestions.some(update => update.destination !== 'session')
      ) {
        suggestions = [
          ...suggestionForExactCommand(input.command),
          ...suggestions,
        ]
      }

      // Run PermissionRequest hooks in parallel with the SDK permission
      // prompt.  In the terminal CLI, hooks race against the interactive
      // prompt so that e.g. a hook with --delay 20 doesn't block the UI.
      // We need the same behavior here: the SDK host (VS Code, etc.) shows
      // its permission dialog immediately while hooks run in the background.
      // Whichever resolves first wins; the loser is cancelled/ignored.

      // AbortController used to cancel the SDK request if a hook decides first
      const hookAbortController = new AbortController()
      const parentSignal = toolUseContext.abortController.signal
      // Forward parent abort to our local controller
      const onParentAbort = () => hookAbortController.abort()
      parentSignal.addEventListener('abort', onParentAbort, { once: true })

      try {
        // Start the hook evaluation (runs in background)
        const hookPromise = executePermissionRequestHooksForSDK(
          tool,
          toolUseID,
          input,
          toolUseContext,
          suggestions,
        ).then(decision => ({ source: 'hook' as const, decision }))

        // Start the SDK permission prompt immediately (don't wait for hooks)
        const requestId = randomUUID()
        onPermissionPrompt?.(
          buildRequiresActionDetails(tool, input, toolUseID, requestId),
        )
        const decisionReason = mainPermissionResult.decisionReason
        const safetyCheck = findSafetyCheckReason(decisionReason)
        const description =
          (mainPermissionResult.metadata &&
          'command' in mainPermissionResult.metadata
            ? mainPermissionResult.metadata.command.description
            : undefined) ||
          describeToolUseForPush(tool, input) ||
          undefined
        const sdkPromise = this.sendRequest<PermissionToolOutput>(
          {
            subtype: 'can_use_tool',
            tool_name: tool.name,
            display_name: formatToolDisplayName(tool.name),
            input,
            ...(description && { description }),
            permission_suggestions: suggestions,
            blocked_path: mainPermissionResult.blockedPath,
            decision_reason: serializeDecisionReason(decisionReason),
            decision_reason_type: decisionReason?.type,
            classifier_approvable: safetyCheck
              ? !findSafetyCheckReason(
                  decisionReason,
                  check => !check.classifierApprovable,
                )
              : undefined,
            tool_use_id: toolUseID,
            agent_id: toolUseContext.agentId,
          },
          permissionToolOutputSchema(),
          hookAbortController.signal,
          requestId,
        ).then(result => ({ source: 'sdk' as const, result }))

        // Race: hook completion vs SDK prompt response.
        // The hook promise always resolves (never rejects), returning
        // undefined if no hook made a decision.
        const winner = await Promise.race([hookPromise, sdkPromise])

        if (winner.source === 'hook') {
          if (winner.decision) {
            // Hook decided — abort the pending SDK request.
            // Suppress the expected AbortError rejection from sdkPromise.
            sdkPromise.catch(() => {})
            hookAbortController.abort()
            return winner.decision
          }
          // Hook passed through (no decision) — wait for the SDK prompt
          const sdkResult = await sdkPromise
          return permissionPromptToolResultToPermissionDecision(
            sdkResult.result,
            tool,
            input,
            toolUseContext,
          )
        }

        // SDK prompt responded first — use its result (hook still running
        // in background but its result will be ignored)
        return permissionPromptToolResultToPermissionDecision(
          winner.result,
          tool,
          input,
          toolUseContext,
        )
      } catch (error) {
        return permissionPromptToolResultToPermissionDecision(
          {
            behavior: 'deny',
            message: `Tool permission request failed: ${error}`,
            toolUseID,
          },
          tool,
          input,
          toolUseContext,
        )
      } finally {
        // Only transition back to 'running' if no other permission prompts
        // are pending (concurrent tool execution can have multiple in-flight).
        if (this.getPendingPermissionRequests().length === 0) {
          this.sessionState.notifyStateChanged('running')
        }
        parentSignal.removeEventListener('abort', onParentAbort)
      }
    }
  }

  createHookCallback(callbackId: string, timeout?: number): HookCallback {
    return {
      type: 'callback',
      timeout,
      callback: async (
        input: HookInput,
        toolUseID: string | null,
        abort: AbortSignal | undefined,
      ): Promise<HookJSONOutput> => {
        try {
          const result = await this.sendRequest<HookJSONOutput>(
            {
              subtype: 'hook_callback',
              callback_id: callbackId,
              input,
              tool_use_id: toolUseID || undefined,
            },
            hookJSONOutputSchema(),
            abort,
          )
          return result
        } catch (error) {
          // biome-ignore lint/suspicious/noConsole:: intentional console output
          console.error(`Error in hook callback ${callbackId}:`, error)
          return {}
        }
      },
    }
  }

  /**
   * Sends an elicitation request to the SDK consumer and returns the response.
   */
  async handleElicitation(
    serverName: string,
    message: string,
    requestedSchema?: Record<string, unknown>,
    signal?: AbortSignal,
    mode?: 'form' | 'url',
    url?: string,
    elicitationId?: string,
    permissionDisplay?: ElicitationPermissionDisplay,
  ): Promise<ElicitResult> {
    try {
      const result = await this.sendRequest<ElicitResult>(
        {
          subtype: 'elicitation',
          mcp_server_name: serverName,
          message,
          mode,
          url,
          elicitation_id: elicitationId,
          requested_schema: requestedSchema,
          title: permissionDisplay?.title,
          display_name: permissionDisplay?.displayName,
          description: permissionDisplay?.description,
        },
        SDKControlElicitationResponseSchema(),
        signal,
      )
      return result
    } catch {
      return { action: 'cancel' as const }
    }
  }

  /**
   * Asks the SDK host to render a tool-driven blocking dialog
   * (request_user_dialog). Resolves to cancelled when the request fails or
   * is aborted.
   */
  async requestUserDialog(
    dialogKind: string,
    payload: Record<string, unknown>,
    options?: { toolUseId?: string; signal?: AbortSignal },
  ): Promise<{ behavior: 'completed' | 'cancelled'; result?: unknown }> {
    try {
      return await this.sendRequest<{
        behavior: 'completed' | 'cancelled'
        result?: unknown
      }>(
        {
          subtype: 'request_user_dialog',
          dialog_kind: dialogKind,
          payload,
          tool_use_id: options?.toolUseId,
        },
        SDKControlRequestUserDialogResponseSchema(),
        options?.signal,
      )
    } catch {
      return { behavior: 'cancelled' }
    }
  }

  /**
   * Creates a SandboxAskCallback that forwards sandbox network permission
   * requests to the SDK host as can_use_tool control_requests.
   *
   * This piggybacks on the existing can_use_tool protocol with a synthetic
   * tool name so that SDK hosts (VS Code, CCR, etc.) can prompt the user
   * for network access without requiring a new protocol subtype.
   *
   * Concurrent requests for the same host share one prompt. The request
   * suggests an allow rule for the host in local settings; when the SDK host
   * allows and sends back updatedPermissions, they are persisted, applied to
   * the permission context and the sandbox config, and that host is not asked
   * about again.
   */
  createSandboxAskCallback(
    updateToolPermissionContext?: (
      update: (context: ToolPermissionContext) => ToolPermissionContext,
    ) => void,
  ): (hostPattern: { host: string; port?: number }) => Promise<boolean> {
    const inFlightByHost = new Map<string, Promise<boolean>>()
    const allowedHosts = new Set<string>()
    const askForHost = async (host: string): Promise<boolean> => {
      try {
        const suggestion: PermissionUpdate = {
          type: 'addRules',
          rules: [
            { toolName: WEB_FETCH_TOOL_NAME, ruleContent: `domain:${host}` },
          ],
          behavior: 'allow',
          destination: 'localSettings',
        }
        const result = await this.sendRequest<PermissionToolOutput>(
          {
            subtype: 'can_use_tool',
            tool_name: SANDBOX_NETWORK_ACCESS_TOOL_NAME,
            display_name: formatToolDisplayName(SANDBOX_NETWORK_ACCESS_TOOL_NAME),
            input: { host },
            permission_suggestions: [suggestion],
            tool_use_id: randomUUID(),
            description: `Allow network connection to ${host}?`,
          },
          permissionToolOutputSchema(),
        )
        if (result.behavior !== 'allow') return false
        const updates = result.updatedPermissions
        if (updates && updates.length > 0) {
          persistPermissionUpdates(updates)
          updateToolPermissionContext?.(context =>
            applyPermissionUpdates(context, updates),
          )
          SandboxManager.refreshConfig()
          allowedHosts.add(host)
        }
        return true
      } catch {
        // If the request fails (stream closed, abort, etc.), deny the connection
        return false
      }
    }
    return hostPattern => {
      const host = hostPattern.host
      if (allowedHosts.has(host)) return Promise.resolve(true)
      const inFlight = inFlightByHost.get(host)
      if (inFlight) return inFlight
      const request = askForHost(host).finally(() => {
        inFlightByHost.delete(host)
      })
      inFlightByHost.set(host, request)
      return request
    }
  }

  /**
   * Sends an MCP message to an SDK server and waits for the response
   */
  async sendMcpMessage(
    serverName: string,
    message: JSONRPCMessage,
  ): Promise<JSONRPCMessage> {
    const response = await this.sendRequest<{ mcp_response: JSONRPCMessage }>(
      {
        subtype: 'mcp_message',
        server_name: serverName,
        message,
      },
      z.object({
        mcp_response: z.any() as z.Schema<JSONRPCMessage>,
      }),
    )
    return response.mcp_response
  }

  /**
   * Asks the SDK host for a fresh OAuth access token (oauth_token_refresh);
   * null when the host has none. Times out after 30s.
   */
  async requestOAuthTokenRefresh(): Promise<string | null> {
    const response = await this.sendRequest<{ accessToken: string | null }>(
      { subtype: 'oauth_token_refresh' },
      SDKControlOAuthTokenRefreshResponseSchema(),
      AbortSignal.timeout(OAUTH_TOKEN_REFRESH_TIMEOUT_MS),
    )
    return response.accessToken
  }

  /**
   * Asks the SDK host for a fresh provider auth token
   * (host_auth_token_refresh); null when the host has none.
   */
  async requestHostAuthTokenRefresh(
    timeoutMs = HOST_AUTH_TOKEN_REFRESH_TIMEOUT_MS,
  ): Promise<string | null> {
    const response = await this.sendRequest<{ authToken: string | null }>(
      { subtype: 'host_auth_token_refresh' },
      SDKControlHostAuthTokenRefreshResponseSchema(),
      AbortSignal.timeout(timeoutMs),
    )
    return response.authToken
  }
}

function exitWithMessage(message: string): never {
  // biome-ignore lint/suspicious/noConsole:: intentional console output
  console.error(message)
  // eslint-disable-next-line custom-rules/no-process-exit
  process.exit(1)
}

/**
 * Execute PermissionRequest hooks and return a decision if one is made.
 * Returns undefined if no hook made a decision.
 */
async function executePermissionRequestHooksForSDK(
  tool: Tool,
  toolUseID: string,
  input: Record<string, unknown>,
  toolUseContext: ToolUseContext,
  suggestions: PermissionUpdate[] | undefined,
): Promise<PermissionDecision | undefined> {
  const permissionMode = getPermissionContext(toolUseContext).mode

  // Iterate directly over the generator instead of using `all`
  const hookGenerator = executePermissionRequestHooks(
    tool.name,
    toolUseID,
    input,
    toolUseContext,
    permissionMode,
    suggestions,
    toolUseContext.abortController.signal,
  )

  for await (const hookResult of hookGenerator) {
    if (
      hookResult.permissionRequestResult &&
      (hookResult.permissionRequestResult.behavior === 'allow' ||
        hookResult.permissionRequestResult.behavior === 'deny')
    ) {
      const decision = hookResult.permissionRequestResult
      if (decision.behavior === 'allow') {
        const finalInput = decision.updatedInput || input
        if (decision.updatedInput) {
          const ruleOverride = guardHookUpdatedInput(
            await checkRuleBasedPermissions(tool, finalInput, toolUseContext),
            tool.name,
          )
          if (ruleOverride) {
            return ruleOverride.behavior === 'ask'
              ? {
                  behavior: 'deny',
                  message: ruleOverride.message,
                  decisionReason: ruleOverride.decisionReason ?? {
                    type: 'other',
                    reason: 'ask rule on hook-rewritten input',
                  },
                }
              : ruleOverride
          }
        }

        // Apply permission updates if provided by hook ("always allow")
        const permissionUpdates = decision.updatedPermissions ?? []
        if (permissionUpdates.length > 0) {
          persistPermissionUpdates(permissionUpdates)
          // Update permission context via setToolPermissionContext
          toolUseContext.setToolPermissionContext(ctx =>
            applyPermissionUpdates(ctx, permissionUpdates),
          )
        }

        return {
          behavior: 'allow',
          updatedInput: finalInput,
          userModified: false,
          decisionReason: {
            type: 'hook',
            hookName: 'PermissionRequest',
          },
        }
      } else {
        // Hook denied the permission
        return {
          behavior: 'deny',
          message:
            decision.message || 'Permission denied by PermissionRequest hook',
          decisionReason: {
            type: 'hook',
            hookName: 'PermissionRequest',
          },
        }
      }
    }
  }

  return undefined
}
