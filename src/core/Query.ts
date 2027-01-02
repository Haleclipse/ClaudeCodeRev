/**
 * Agent SDK query: reads the subprocess stream, answers its control requests
 * and sends control requests of its own.
 */

import type {
  AgentDefinition,
  CanUseTool,
  HookCallback,
  HookCallbackMatcher,
  HookEvent,
  OnElicitation,
  Transport,
} from '@anthropic-ai/claude-agent-sdk'
import { AbortError } from '../entrypoints/agentSdkTypes.js'
import { SdkControlServerTransport } from '../services/mcp/SdkControlTransport.js'
import { jsonStringify } from '../utils/slowOperations.js'
import { Stream } from '../utils/stream.js'
import { withFeatureHealth } from '../services/analytics/featureHealth.js'
import { randomUUID } from '../utils/crypto.js'
import { logForDebugging } from '../utils/debug.js'
import { errorMessage } from '../utils/errors.js'
import type { TranscriptMirrorBatcher } from './TranscriptMirrorBatcher.js'

/** Fields of the initialize control request taken from the SDK options */
export type QueryInitConfig = {
  systemPrompt?: string | string[]
  appendSystemPrompt?: string
  planModeInstructions?: string
  appendSubagentSystemPrompt?: string
  toolAliases?: Record<string, string>
  excludeDynamicSections?: boolean
  agents?: Record<string, AgentDefinition>
  title?: string
  skills?: string[] | 'all'
  webSearchIsolationExemptMcpServers?: string[]
  promptSuggestions?: boolean
  agentProgressSummaries?: boolean
  forwardSubagentText?: boolean
}

type GetOAuthToken = (options: {
  signal: AbortSignal
}) => Promise<string | null | undefined>

type GetHostAuthToken = (options: {
  signal: AbortSignal
}) => Promise<string | null | undefined>

type PendingControlResponse = {
  handler: (response: any) => void
  reject: (error: Error) => void
}

export class Query implements AsyncIterator<any, void> {
  private pendingControlResponses = new Map<string, PendingControlResponse>()
  private cleanupPerformed = false
  private sdkMessages: AsyncGenerator<any, void>
  private inputStream = new Stream<any>()
  private initialization: Promise<any>
  private cancelControllers = new Map<string, AbortController>()
  private hookCallbacks = new Map<string, HookCallback>()
  private nextCallbackId = 0
  private sdkMcpTransports = new Map<string, SdkControlServerTransport>()
  private sdkMcpServerInstances = new Map<string, any>()
  private pendingMcpResponses = new Map<
    string,
    { resolve: (message: any) => void; reject: (error: Error) => void }
  >()
  private firstResultReceivedResolve?: () => void
  private firstResultReceived = false
  private lastErrorResultText?: string
  private transcriptMirrorBatcher?: TranscriptMirrorBatcher
  private cleanupCallbacks: Array<() => void> = []
  private cleanupPromise?: Promise<void>

  setIsSingleUserTurn(isSingleUserTurn: boolean): void {
    this.isSingleUserTurn = isSingleUserTurn
  }

  setTranscriptMirrorBatcher(batcher: TranscriptMirrorBatcher): void {
    this.transcriptMirrorBatcher = batcher
  }

  reportMirrorError(key: { sessionId: string }, error: string): void {
    const message = {
      type: 'system',
      subtype: 'mirror_error',
      error,
      key,
      uuid: randomUUID(),
      session_id: key.sessionId,
    }
    this.inputStream.enqueue(message)
  }

  addCleanupCallback(callback: () => void): void {
    if (this.cleanupPerformed) callback()
    else this.cleanupCallbacks.push(callback)
  }

  isClosed(): boolean {
    return this.cleanupPerformed
  }

  private hasBidirectionalNeeds(): boolean {
    return (
      this.sdkMcpTransports.size > 0 ||
      (this.hooks !== undefined && Object.keys(this.hooks).length > 0) ||
      this.canUseTool !== undefined ||
      this.onElicitation !== undefined ||
      this.getOAuthToken !== undefined ||
      this.getHostAuthToken !== undefined
    )
  }

  constructor(
    private transport: Transport,
    private isSingleUserTurn: boolean,
    private canUseTool?: CanUseTool,
    private hooks?: Partial<Record<HookEvent, HookCallbackMatcher[]>>,
    private abortController?: AbortController,
    sdkMcpServers: Map<string, any> = new Map(),
    private jsonSchema?: Record<string, unknown>,
    private initConfig?: QueryInitConfig,
    private onElicitation?: OnElicitation,
    private getOAuthToken?: GetOAuthToken,
    private getHostAuthToken?: GetHostAuthToken,
  ) {
    for (const [name, server] of sdkMcpServers) {
      this.connectSdkMcpServer(name, server)
    }
    this.sdkMessages = this.readSdkMessages()
    void this.readMessages()
    this.initialization = this.initialize()
    this.initialization.catch(() => {})
  }

  setError(error: unknown): void {
    this.inputStream.error(error)
  }

  async stopTask(taskId: string): Promise<void> {
    await this.request({
      subtype: 'stop_task',
      task_id: taskId,
    })
  }

  async backgroundTasks(toolUseId?: string): Promise<boolean> {
    return (
      await this.request({
        subtype: 'background_tasks',
        tool_use_id: toolUseId,
      })
    ).response.backgrounded ?? true
  }

  close(): void {
    void this.cleanup()
  }

  private cleanup(error?: unknown): Promise<void> {
    if (this.cleanupPromise) return this.cleanupPromise
    this.cleanupPerformed = true
    this.cleanupPromise = this.performCleanup(error)
    return this.cleanupPromise
  }

  private async performCleanup(error?: unknown): Promise<void> {
    for (const callback of this.cleanupCallbacks) {
      try {
        callback()
      } catch {}
    }
    this.cleanupCallbacks = []
    if (this.transcriptMirrorBatcher) {
      try {
        await this.transcriptMirrorBatcher.flush()
      } catch {}
    }
    try {
      for (const controller of this.cancelControllers.values()) {
        controller.abort()
      }
      this.cancelControllers.clear()
      this.transport.close()
      const reason =
        (error as Error) ?? new Error('Query closed before response received')
      for (const { reject } of this.pendingControlResponses.values()) {
        reject(reason)
      }
      this.pendingControlResponses.clear()
      for (const { reject } of this.pendingMcpResponses.values()) {
        reject(reason)
      }
      this.pendingMcpResponses.clear()
      this.hookCallbacks.clear()
      for (const transport of this.sdkMcpTransports.values()) {
        transport.close().catch(() => {})
      }
      this.sdkMcpTransports.clear()
      if (error) this.inputStream.error(error)
      else this.inputStream.done()
    } catch (cleanupError) {}
  }

  next(...[value]: [] | [undefined]): Promise<IteratorResult<any, void>> {
    return this.sdkMessages.next(...[value])
  }

  async return(value?: void): Promise<IteratorResult<any, void>> {
    await this.cleanup()
    return this.sdkMessages.return(value)
  }

  async throw(error?: unknown): Promise<IteratorResult<any, void>> {
    await this.cleanup()
    return this.sdkMessages.throw(error)
  }

  [Symbol.asyncIterator](): AsyncGenerator<any, void> {
    return this.sdkMessages
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.cleanup()
  }

  private async readMessages(): Promise<void> {
    try {
      for await (const message of this.transport.readMessages()) {
        if (message.type === 'control_response') {
          const pending = this.pendingControlResponses.get(
            message.response.request_id,
          )
          if (pending) pending.handler(message.response)
          continue
        } else if (message.type === 'control_request') {
          void this.handleControlRequest(message)
          continue
        } else if (message.type === 'control_cancel_request') {
          this.handleControlCancelRequest(message)
          continue
        } else if (message.type === 'keep_alive') {
          continue
        } else if (message.type === 'transcript_mirror') {
          this.transcriptMirrorBatcher?.enqueue(
            message.filePath,
            message.entries,
          )
          continue
        }
        if (
          message.type === 'system' &&
          (message.subtype === 'post_turn_summary' ||
            message.subtype === 'task_summary')
        ) {
          this.inputStream.enqueue(message)
          continue
        }
        if (message.type === 'result') {
          // Mirrored entries reach the store before the result is delivered
          if (this.transcriptMirrorBatcher) {
            await this.transcriptMirrorBatcher.flush()
          }
          this.lastErrorResultText = message.is_error
            ? message.subtype === 'success'
              ? message.result
              : message.errors.join('; ')
            : undefined
          this.firstResultReceived = true
          if (this.firstResultReceivedResolve) this.firstResultReceivedResolve()
          if (this.isSingleUserTurn) {
            logForDebugging(
              '[Query.readMessages] First result received for single-turn query, closing stdin',
            )
            this.transport.endInput()
          }
        } else if (
          !(
            message.type === 'system' &&
            message.subtype === 'session_state_changed'
          )
        ) {
          this.lastErrorResultText = undefined
        }
        this.inputStream.enqueue(message)
      }
      if (this.transcriptMirrorBatcher) {
        await this.transcriptMirrorBatcher.flush()
      }
      if (this.firstResultReceivedResolve) this.firstResultReceivedResolve()
      this.inputStream.done()
      void this.cleanup()
    } catch (error) {
      if (this.transcriptMirrorBatcher) {
        await this.transcriptMirrorBatcher.flush()
      }
      if (this.firstResultReceivedResolve) this.firstResultReceivedResolve()
      // The subprocess exit error after an error result carries less detail
      if (
        this.lastErrorResultText !== undefined &&
        !(error instanceof AbortError)
      ) {
        const resultError = new Error(
          `Claude Code returned an error result: ${this.lastErrorResultText}`,
        )
        logForDebugging(
          `[Query.readMessages] Replacing exit error with result text. Original: ${errorMessage(error)}`,
        )
        this.inputStream.error(resultError)
        void this.cleanup(resultError)
        return
      }
      this.inputStream.error(error)
      void this.cleanup(error)
    }
  }

  private async handleControlRequest(request: any): Promise<void> {
    const controller = new AbortController()
    this.cancelControllers.set(request.request_id, controller)
    try {
      const response = await this.processControlRequest(
        request,
        controller.signal,
      )
      if (this.cleanupPerformed) return
      const controlResponse = {
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: request.request_id,
          response,
        },
      }
      await Promise.resolve(
        this.transport.write(jsonStringify(controlResponse) + '\n'),
      )
    } catch (error) {
      if (this.cleanupPerformed) return
      const controlResponse = {
        type: 'control_response',
        response: {
          subtype: 'error',
          request_id: request.request_id,
          error: errorMessage(error),
        },
      }
      try {
        await Promise.resolve(
          this.transport.write(jsonStringify(controlResponse) + '\n'),
        )
      } catch (writeError) {
        logForDebugging(
          `[Query.handleControlRequest] Error-response write failed: ${errorMessage(writeError)}`,
          { level: 'error' },
        )
      }
    } finally {
      this.cancelControllers.delete(request.request_id)
    }
  }

  private handleControlCancelRequest(request: any): void {
    const controller = this.cancelControllers.get(request.request_id)
    if (controller) {
      controller.abort()
      this.cancelControllers.delete(request.request_id)
    }
  }

  private async processControlRequest(
    request: any,
    signal: AbortSignal,
  ): Promise<any> {
    if (request.request.subtype === 'can_use_tool') {
      if (!this.canUseTool) {
        throw new Error('canUseTool callback is not provided.')
      }
      return {
        ...(await this.canUseTool(
          request.request.tool_name,
          request.request.input,
          {
            signal,
            suggestions: request.request.permission_suggestions,
            blockedPath: request.request.blocked_path,
            decisionReason: request.request.decision_reason,
            title: request.request.title,
            displayName: request.request.display_name,
            description: request.request.description,
            toolUseID: request.request.tool_use_id,
            agentID: request.request.agent_id,
          },
        )),
        toolUseID: request.request.tool_use_id,
      }
    } else if (request.request.subtype === 'hook_callback') {
      return await this.handleHookCallbacks(
        request.request.callback_id,
        request.request.input,
        request.request.tool_use_id,
        signal,
      )
    } else if (request.request.subtype === 'mcp_message') {
      const mcpRequest = request.request
      const transport = this.sdkMcpTransports.get(mcpRequest.server_name)
      if (!transport) {
        throw new Error(`SDK MCP server not found: ${mcpRequest.server_name}`)
      }
      if (
        'method' in mcpRequest.message &&
        'id' in mcpRequest.message &&
        mcpRequest.message.id !== null
      ) {
        return {
          mcp_response: await this.handleMcpControlRequest(
            mcpRequest.server_name,
            mcpRequest,
            transport,
          ),
        }
      } else {
        if (transport.onmessage) transport.onmessage(mcpRequest.message)
        return {
          mcp_response: {
            jsonrpc: '2.0',
            result: {},
            id: 0,
          },
        }
      }
    } else if (request.request.subtype === 'elicitation') {
      const elicitation = request.request
      if (this.onElicitation) {
        return await this.onElicitation(
          {
            serverName: elicitation.mcp_server_name,
            message: elicitation.message,
            mode: elicitation.mode,
            url: elicitation.url,
            elicitationId: elicitation.elicitation_id,
            requestedSchema: elicitation.requested_schema,
            title: elicitation.title,
            displayName: elicitation.display_name,
            description: elicitation.description,
          },
          { signal },
        )
      }
      return { action: 'decline' }
    } else if (request.request.subtype === 'oauth_token_refresh') {
      if (!this.getOAuthToken) {
        throw new Error('getOAuthToken callback is not provided.')
      }
      return {
        accessToken: (await this.getOAuthToken({ signal })) ?? null,
      }
    } else if (request.request.subtype === 'host_auth_token_refresh') {
      if (!this.getHostAuthToken) {
        throw new Error('getHostAuthToken callback is not provided.')
      }
      return {
        authToken: (await this.getHostAuthToken({ signal })) ?? null,
      }
    }
    throw new Error(
      'Unsupported control request subtype: ' + request.request.subtype,
    )
  }

  private async *readSdkMessages(): AsyncGenerator<any, void> {
    try {
      for await (const message of this.inputStream) yield message
    } finally {
      await this.cleanup()
    }
  }

  private async initialize(): Promise<any> {
    let hooks: Record<string, unknown[]> | undefined
    if (this.hooks) {
      hooks = {}
      for (const [event, matchers] of Object.entries(this.hooks)) {
        if (matchers.length > 0) {
          hooks[event] = matchers.map(matcher => {
            const hookCallbackIds: string[] = []
            for (const callback of matcher.hooks) {
              const callbackId = `hook_${this.nextCallbackId++}`
              this.hookCallbacks.set(callbackId, callback)
              hookCallbackIds.push(callbackId)
            }
            return {
              matcher: matcher.matcher,
              hookCallbackIds,
              timeout: matcher.timeout,
            }
          })
        }
      }
    }
    const sdkMcpServers =
      this.sdkMcpTransports.size > 0
        ? Array.from(this.sdkMcpTransports.keys())
        : undefined
    const request = {
      subtype: 'initialize',
      hooks,
      sdkMcpServers,
      jsonSchema: this.jsonSchema,
      systemPrompt:
        typeof this.initConfig?.systemPrompt === 'string'
          ? [this.initConfig.systemPrompt]
          : this.initConfig?.systemPrompt,
      appendSystemPrompt: this.initConfig?.appendSystemPrompt,
      planModeInstructions: this.initConfig?.planModeInstructions,
      appendSubagentSystemPrompt: this.initConfig?.appendSubagentSystemPrompt,
      toolAliases: this.initConfig?.toolAliases,
      excludeDynamicSections: this.initConfig?.excludeDynamicSections,
      agents: this.initConfig?.agents,
      title: this.initConfig?.title,
      // A list limits the skills loaded into the main session's system prompt
      skills: Array.isArray(this.initConfig?.skills)
        ? this.initConfig.skills
        : undefined,
      webSearchIsolationExemptMcpServers:
        this.initConfig?.webSearchIsolationExemptMcpServers,
      promptSuggestions: this.initConfig?.promptSuggestions,
      agentProgressSummaries: this.initConfig?.agentProgressSummaries,
      forwardSubagentText: this.initConfig?.forwardSubagentText,
    }
    const response = await this.request(request)
    return response.response
  }

  async interrupt(): Promise<void> {
    return withFeatureHealth('sdk_interrupt', async () => {
      await this.request({ subtype: 'interrupt' })
    })
  }

  async setPermissionMode(mode: string): Promise<void> {
    await this.request({ subtype: 'set_permission_mode', mode })
  }

  async setModel(model?: string): Promise<void> {
    await this.request({ subtype: 'set_model', model })
  }

  async setMaxThinkingTokens(maxThinkingTokens: number | null): Promise<void> {
    await this.request({
      subtype: 'set_max_thinking_tokens',
      max_thinking_tokens: maxThinkingTokens,
    })
  }

  async applyFlagSettings(settings: Record<string, unknown>): Promise<void> {
    return withFeatureHealth('sdk_apply_flag_settings', async () => {
      await this.request({ subtype: 'apply_flag_settings', settings })
    })
  }

  async getSettings(): Promise<any> {
    return (await this.request({ subtype: 'get_settings' })).response
  }

  async rewindFiles(
    userMessageId: string,
    options?: { dryRun?: boolean },
  ): Promise<any> {
    return withFeatureHealth('sdk_rewind_files', async () => {
      return (
        await this.request({
          subtype: 'rewind_files',
          user_message_id: userMessageId,
          dry_run: options?.dryRun,
        })
      ).response
    })
  }

  async cancelAsyncMessage(messageUuid: string): Promise<boolean> {
    return (
      await this.request({
        subtype: 'cancel_async_message',
        message_uuid: messageUuid,
      })
    ).response.cancelled
  }

  async seedReadState(path: string, mtime: number): Promise<void> {
    await this.request({ subtype: 'seed_read_state', path, mtime })
  }

  async enableRemoteControl(enabled: boolean, name?: string): Promise<any> {
    return (
      await this.request({
        subtype: 'remote_control',
        enabled,
        ...(name !== undefined && { name }),
      })
    ).response
  }

  async submitFeedback(
    description: string,
    options?: { surface?: 'cli' | 'ccd' | 'ccr' | 'sdk' },
  ): Promise<any> {
    return (
      await this.request({
        subtype: 'submit_feedback',
        description,
        surface: options?.surface,
      })
    ).response
  }

  async generateSessionTitle(
    description: string,
    options?: { persist?: boolean },
  ): Promise<string> {
    return withFeatureHealth('sdk_session_title_generate', async () => {
      return (
        await this.request({
          subtype: 'generate_session_title',
          description,
          persist: options?.persist,
        })
      ).response.title
    })
  }

  async askSideQuestion(
    question: string,
  ): Promise<{ response: string; synthetic: boolean } | null> {
    return withFeatureHealth('sdk_side_question', async () => {
      const controlResponse = await this.request({
        subtype: 'side_question',
        question,
      })
      const result = controlResponse.response
      return result.response === null
        ? null
        : { response: result.response, synthetic: result.synthetic ?? false }
    })
  }

  async launchUltrareview(
    args: string,
    options?: { confirm?: boolean },
  ): Promise<any> {
    return (
      await this.request({
        subtype: 'ultrareview_launch',
        args,
        confirm: options?.confirm ?? false,
      })
    ).response
  }

  async messageRated(rating: {
    messageUuid: string
    sentiment: 'positive' | 'negative'
    surface?: 'tool_use' | 'assistant_text'
    cleared?: boolean
  }): Promise<void> {
    await this.request({
      subtype: 'message_rated',
      messageUuid: rating.messageUuid,
      sentiment: rating.sentiment,
      surface: rating.surface,
      cleared: rating.cleared ?? false,
    })
  }

  private processPendingPermissionRequests(requests: any[]): void {
    for (const request of requests) {
      if (request.request.subtype === 'can_use_tool') {
        this.handleControlRequest(request).catch(() => {})
      }
    }
  }

  private request(request: Record<string, unknown>): Promise<any> {
    const requestId = Math.random().toString(36).substring(2, 15)
    const controlRequest = {
      request_id: requestId,
      type: 'control_request',
      request,
    }
    return new Promise((resolve, reject) => {
      this.pendingControlResponses.set(requestId, {
        handler: response => {
          this.pendingControlResponses.delete(requestId)
          if (response.subtype === 'success') {
            resolve(response)
          } else {
            reject(new Error(response.error))
            if (response.pending_permission_requests) {
              this.processPendingPermissionRequests(
                response.pending_permission_requests,
              )
            }
          }
        },
        reject,
      })
      Promise.resolve(
        this.transport.write(jsonStringify(controlRequest) + '\n'),
      ).catch(error => {
        this.pendingControlResponses.delete(requestId)
        reject(error)
      })
    })
  }

  initializationResult(): Promise<any> {
    return this.initialization
  }

  async supportedCommands(): Promise<any> {
    return (await this.initialization).commands
  }

  async supportedModels(): Promise<any> {
    return (await this.initialization).models
  }

  async supportedAgents(): Promise<any> {
    return (await this.initialization).agents
  }

  async reconnectMcpServer(serverName: string): Promise<void> {
    await this.request({ subtype: 'mcp_reconnect', serverName })
  }

  async toggleMcpServer(serverName: string, enabled: boolean): Promise<void> {
    return withFeatureHealth('sdk_mcp_toggle_server', async () => {
      await this.request({ subtype: 'mcp_toggle', serverName, enabled })
    })
  }

  async enableChannel(serverName: string): Promise<void> {
    return withFeatureHealth('sdk_mcp_enable_channel', async () => {
      await this.request({ subtype: 'channel_enable', serverName })
    })
  }

  async mcpAuthenticate(
    serverName: string,
    redirectUri?: string,
  ): Promise<any> {
    return (
      await this.request({
        subtype: 'mcp_authenticate',
        serverName,
        redirectUri,
      })
    ).response
  }

  async mcpClearAuth(serverName: string): Promise<any> {
    return (await this.request({ subtype: 'mcp_clear_auth', serverName }))
      .response
  }

  async mcpSubmitOAuthCallbackUrl(
    serverName: string,
    callbackUrl: string,
  ): Promise<any> {
    return (
      await this.request({
        subtype: 'mcp_oauth_callback_url',
        serverName,
        callbackUrl,
      })
    ).response
  }

  async claudeAuthenticate(loginWithClaudeAi: boolean): Promise<any> {
    return (
      await this.request({ subtype: 'claude_authenticate', loginWithClaudeAi })
    ).response
  }

  async claudeOAuthCallback(
    authorizationCode: string,
    state: string,
  ): Promise<any> {
    return (
      await this.request({
        subtype: 'claude_oauth_callback',
        authorizationCode,
        state,
      })
    ).response
  }

  async claudeOAuthWaitForCompletion(): Promise<any> {
    return (
      await this.request({ subtype: 'claude_oauth_wait_for_completion' })
    ).response
  }

  async mcpServerStatus(): Promise<any> {
    return (await this.request({ subtype: 'mcp_status' })).response.mcpServers
  }

  async getContextUsage(): Promise<any> {
    return (await this.request({ subtype: 'get_context_usage' })).response
  }

  async readFile(
    path: string,
    options?: { maxBytes?: number; encoding?: 'utf-8' | 'base64' },
  ): Promise<any> {
    try {
      return (
        await this.request({
          subtype: 'read_file',
          path,
          max_bytes: options?.maxBytes,
          encoding: options?.encoding,
        })
      ).response
    } catch {
      return null
    }
  }

  async reloadPlugins(): Promise<any> {
    return withFeatureHealth('sdk_reload_plugins', async () => {
      return (await this.request({ subtype: 'reload_plugins' })).response
    })
  }

  async setMcpServers(servers: Record<string, any>): Promise<any> {
    return withFeatureHealth('sdk_mcp_set_servers', async () => {
      const sdkServers: Record<string, any> = {}
      const processServers: Record<string, any> = {}
      for (const [name, config] of Object.entries(servers)) {
        if (config.type === 'sdk' && 'instance' in config) {
          sdkServers[name] = config.instance
        } else {
          processServers[name] = config
        }
      }
      const connected = new Set(this.sdkMcpServerInstances.keys())
      const requested = new Set(Object.keys(sdkServers))
      for (const name of connected) {
        if (!requested.has(name)) await this.disconnectSdkMcpServer(name)
      }
      for (const [name, server] of Object.entries(sdkServers)) {
        if (!connected.has(name)) this.connectSdkMcpServer(name, server)
      }
      const sdkServerConfigs: Record<string, { type: string; name: string }> = {}
      for (const name of Object.keys(sdkServers)) {
        sdkServerConfigs[name] = { type: 'sdk', name }
      }
      const response = await this.request({
        subtype: 'mcp_set_servers',
        servers: { ...processServers, ...sdkServerConfigs },
      })
      return response.response
    })
  }

  async accountInfo(): Promise<any> {
    return (await this.initialization).account
  }

  async streamInput(stream: AsyncIterable<any>): Promise<void> {
    logForDebugging('[Query.streamInput] Starting to process input stream')
    try {
      let count = 0
      for await (const message of stream) {
        count++
        logForDebugging(
          `[Query.streamInput] Processing message ${count}: ${message.type}`,
        )
        if (this.abortController?.signal.aborted) break
        await Promise.resolve(
          this.transport.write(jsonStringify(message) + '\n'),
        )
      }
      logForDebugging(
        `[Query.streamInput] Finished processing ${count} messages from input stream`,
      )
      // Control requests still need stdin open until the first result
      if (count > 0 && this.hasBidirectionalNeeds()) {
        logForDebugging(
          '[Query.streamInput] Has bidirectional needs, waiting for first result',
        )
        await this.waitForFirstResult()
      }
      logForDebugging(
        '[Query] Calling transport.endInput() to close stdin to CLI process',
      )
      this.transport.endInput()
    } catch (error) {
      if (!(error instanceof AbortError)) throw error
    }
  }

  private waitForFirstResult(): Promise<void> {
    if (this.firstResultReceived) {
      logForDebugging(
        '[Query.waitForFirstResult] Result already received, returning immediately',
      )
      return Promise.resolve()
    }
    return new Promise(resolve => {
      if (this.abortController?.signal.aborted) {
        resolve()
        return
      }
      this.abortController?.signal.addEventListener('abort', () => resolve(), {
        once: true,
      })
      this.firstResultReceivedResolve = resolve
    })
  }

  private handleHookCallbacks(
    callbackId: string,
    input: any,
    toolUseID: string | undefined,
    signal: AbortSignal,
  ): unknown {
    const callback = this.hookCallbacks.get(callbackId)
    if (!callback) {
      throw new Error(`No hook callback found for ID: ${callbackId}`)
    }
    return callback(input, toolUseID, { signal })
  }

  private connectSdkMcpServer(name: string, server: any): void {
    const transport = new SdkControlServerTransport(message =>
      this.sendMcpServerMessageToCli(name, message),
    )
    this.sdkMcpTransports.set(name, transport)
    this.sdkMcpServerInstances.set(name, server)
    server.connect(transport).catch((error: unknown) => {
      if (this.sdkMcpTransports.get(name) === transport) {
        this.sdkMcpTransports.delete(name)
      }
      if (this.sdkMcpServerInstances.get(name) === server) {
        this.sdkMcpServerInstances.delete(name)
      }
      logForDebugging(
        `[Query.connectSdkMcpServer] Failed to connect MCP server '${name}': ${error}`,
        { level: 'error' },
      )
    })
  }

  private async disconnectSdkMcpServer(name: string): Promise<void> {
    const transport = this.sdkMcpTransports.get(name)
    if (transport) {
      await transport.close()
      this.sdkMcpTransports.delete(name)
    }
    this.sdkMcpServerInstances.delete(name)
  }

  private sendMcpServerMessageToCli(name: string, message: any): void {
    if ('id' in message && message.id !== null && message.id !== undefined) {
      const key = `${name}:${message.id}`
      const pending = this.pendingMcpResponses.get(key)
      if (pending) {
        pending.resolve(message)
        this.pendingMcpResponses.delete(key)
        return
      }
    }
    const controlRequest = {
      type: 'control_request',
      request_id: randomUUID(),
      request: {
        subtype: 'mcp_message',
        server_name: name,
        message,
      },
    }
    Promise.resolve(
      this.transport.write(jsonStringify(controlRequest) + '\n'),
    ).catch(error => {
      logForDebugging(
        `[Query.sendMcpServerMessageToCli] Transport write failed: ${error}`,
        { level: 'error' },
      )
    })
  }

  private handleMcpControlRequest(
    name: string,
    request: any,
    transport: SdkControlServerTransport,
  ): Promise<any> {
    const messageId = 'id' in request.message ? request.message.id : null
    const key = `${name}:${messageId}`
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        this.pendingMcpResponses.delete(key)
      }
      const onResponse = (response: unknown) => {
        cleanup()
        resolve(response)
      }
      const onError = (error: Error) => {
        cleanup()
        reject(error)
      }
      this.pendingMcpResponses.set(key, {
        resolve: onResponse,
        reject: onError,
      })
      if (transport.onmessage) transport.onmessage(request.message)
      else {
        cleanup()
        reject(new Error('No message handler registered'))
        return
      }
    })
  }
}
