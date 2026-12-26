/**
 * Agent SDK V2 session (unstable_v2_*): a long lived subprocess driven with
 * send() / stream().
 */

import type {
  SDKSession,
  SDKSessionOptions,
  SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk'
import { context, propagation } from '@opentelemetry/api'
import { createRequire } from 'module'
import { fileURLToPath } from 'url'
import {
  logFeatureBad,
  logFeatureOk,
} from '../services/analytics/featureHealth.js'
import { resolveNativeBinary } from '../transport/nativeBinary.js'
import { ProcessTransport } from '../transport/ProcessTransport.js'
import { createAbortController } from '../utils/abortController.js'
import { isRunningWithBun } from '../utils/bundledMode.js'
import { Stream } from '../utils/stream.js'
import { Query } from './Query.js'

/** Time a closed session gets to drain before the subprocess is aborted */
const CLOSE_GRACE_MS = 5000

export function createSession(options: SDKSessionOptions): SDKSession {
  try {
    const session = new Session(options)
    logFeatureOk('sdk_session_create')
    return session
  } catch (error) {
    const errorCode =
      error instanceof Error && error.message.includes('Native CLI binary')
        ? 'native_cli_not_found'
        : 'init_failed'
    logFeatureBad('sdk_session_create', errorCode)
    throw error
  }
}

export function resumeSession(
  sessionId: string,
  options: SDKSessionOptions,
): SDKSession {
  return new Session({
    ...options,
    resume: sessionId,
  } as SDKSessionOptions)
}

class Session implements SDKSession {
  private closed = false
  private inputStream: Stream<SDKUserMessage>
  private query: Query
  private queryIterator: AsyncIterator<any, void> | null = null
  private abortController: AbortController
  private _sessionId: string | null = null

  get sessionId(): string {
    if (this._sessionId === null) {
      throw new Error(
        'Session ID not available until after receiving messages',
      )
    }
    return this._sessionId
  }

  constructor(options: any) {
    if (options.resume) this._sessionId = options.resume
    this.inputStream = new Stream()
    let pathToClaudeCodeExecutable = options.pathToClaudeCodeExecutable
    if (!pathToClaudeCodeExecutable) {
      const sourcePath = fileURLToPath(import.meta.url)
      const moduleRequire = createRequire(sourcePath)
      const nativeBinary = resolveNativeBinary(specifier =>
        moduleRequire.resolve(specifier),
      )
      if (nativeBinary) pathToClaudeCodeExecutable = nativeBinary
      else {
        try {
          pathToClaudeCodeExecutable = moduleRequire.resolve('./cli.js')
        } catch {
          throw new Error(
            `Native CLI binary for ${process.platform}-${process.arch} not found. Reinstall @anthropic-ai/claude-agent-sdk without --omit=optional, or set options.pathToClaudeCodeExecutable.`,
          )
        }
      }
    }
    const env: Record<string, string | undefined> = {
      ...(options.env ?? process.env),
    }
    if (!env.CLAUDE_CODE_ENTRYPOINT) env.CLAUDE_CODE_ENTRYPOINT = 'sdk-ts'
    // Hand the active OTel trace context to the subprocess, unless the caller
    // set the variables explicitly
    const traceContext: Record<string, string> = {}
    propagation.inject(context.active(), traceContext)
    if ('traceparent' in traceContext) {
      for (const name of ['TRACEPARENT', 'TRACESTATE']) {
        if (!(name in (options.env ?? {}))) delete env[name]
      }
    }
    for (const [key, value] of Object.entries(traceContext)) {
      const name = key.toUpperCase()
      if (!(name in (options.env ?? {}))) env[name] = value
    }
    this.abortController = createAbortController()
    const transport = new ProcessTransport({
      abortController: this.abortController,
      pathToClaudeCodeExecutable,
      cwd: options.cwd,
      env,
      executable: options.executable ?? (isRunningWithBun() ? 'bun' : 'node'),
      executableArgs: options.executableArgs ?? [],
      extraArgs: {},
      thinkingConfig: undefined,
      maxTurns: undefined,
      maxBudgetUsd: undefined,
      model: options.model,
      fallbackModel: undefined,
      permissionMode: options.permissionMode ?? 'default',
      allowDangerouslySkipPermissions:
        options.allowDangerouslySkipPermissions ?? false,
      continueConversation: false,
      resume: options.resume,
      settingSources: options.settingSources ?? [],
      allowedTools: options.allowedTools ?? [],
      disallowedTools: options.disallowedTools ?? [],
      mcpServers: {},
      strictMcpConfig: false,
      canUseTool: !!options.canUseTool,
      hooks: !!options.hooks,
      includePartialMessages: false,
      forkSession: false,
      resumeSessionAt: undefined,
    })
    this.query = new Query(
      transport,
      false,
      options.canUseTool,
      options.hooks,
      this.abortController,
      new Map(),
      undefined,
      { planModeInstructions: options.planModeInstructions },
    )
    this.query
      .streamInput(this.inputStream)
      .catch(error => this.abortController.abort(error))
  }

  async send(message: string | SDKUserMessage): Promise<void> {
    if (this.closed) throw new Error('Cannot send to closed session')
    const userMessage =
      typeof message === 'string'
        ? ({
            type: 'user',
            session_id: '',
            message: {
              role: 'user',
              content: [{ type: 'text', text: message }],
            },
            parent_tool_use_id: null,
          } as SDKUserMessage)
        : message
    this.inputStream.enqueue(userMessage)
  }

  async *stream(): AsyncGenerator<any, void> {
    if (!this.queryIterator) {
      this.queryIterator = this.query[Symbol.asyncIterator]()
    }
    while (true) {
      const { value, done } = await this.queryIterator.next()
      if (done) return
      if (value.type === 'system' && value.subtype === 'init') {
        this._sessionId = value.session_id
      }
      yield value
      if (value.type === 'result') return
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.inputStream.done()
    setTimeout(() => {
      if (!this.abortController.signal.aborted) this.abortController.abort()
    }, CLOSE_GRACE_MS).unref()
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.close()
  }
}
