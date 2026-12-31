/**
 * Agent SDK transport that runs the CLI as a subprocess and exchanges
 * stream-json messages with it over stdin / stdout.
 */

import type {
  Options,
  SpawnedProcess,
  SpawnOptions,
  Transport,
} from '@anthropic-ai/claude-agent-sdk'
import { spawn } from 'child_process'
import { existsSync } from 'fs'
import { createInterface } from 'readline'
import type { Readable, Writable } from 'stream'
import { AbortError } from '../entrypoints/agentSdkTypes.js'
import { createAbortController } from '../utils/abortController.js'
import { isRunningWithBun } from '../utils/bundledMode.js'
import { isEnvTruthy } from '../utils/envUtils.js'
import {
  errorMessage,
  isFsInaccessible,
  toError,
} from '../utils/errors.js'
import {
  getSdkDebugLogPath,
  logForSdkDebugging,
} from '../utils/sdkDebug.js'
import { jsonParse, jsonStringify } from '../utils/slowOperations.js'
import { applySandboxToSettings } from './sandboxSettings.js'

/** Time a closed subprocess gets to exit on its own before SIGTERM */
const SIGTERM_DELAY_MS = 2000

const activeProcesses = new Set<SpawnedProcess>()
let exitHandlerRegistered = false

function killActiveProcesses(): void {
  for (const child of activeProcesses) {
    if (!child.killed) child.kill('SIGTERM')
  }
}

function trackProcess(child: SpawnedProcess): void {
  activeProcesses.add(child)
  if (!exitHandlerRegistered) {
    exitHandlerRegistered = true
    process.on('exit', killActiveProcesses)
  }
}

/** Anything that is not a script is run directly instead of via bun / node */
function isNativeBinary(executablePath: string): boolean {
  const scriptExtensions = ['.js', '.mjs', '.tsx', '.ts', '.jsx']
  return !scriptExtensions.some(extension =>
    executablePath.endsWith(extension),
  )
}

/**
 * Why spawning `executable` failed with a filesystem error (ENOENT and the like):
 * the file is there but could not be launched, or it is missing.
 */
function describeSpawnFailure(executable: string, native: boolean): string {
  if (existsSync(executable)) {
    return native
      ? `Claude Code native binary at ${executable} exists but failed to launch.`
      : `Claude Code executable at ${executable} exists but failed to launch.`
  }
  return native
    ? `Claude Code native binary not found at ${executable}. Please ensure Claude Code is installed via native installer or specify a valid path with options.pathToClaudeCodeExecutable.`
    : `Claude Code executable not found at ${executable}. Is options.pathToClaudeCodeExecutable set?`
}

export type ProcessTransportOptions = Omit<
  Options,
  'canUseTool' | 'hooks' | 'mcpServers' | 'settings' | 'managedSettings'
> & {
  pathToClaudeCodeExecutable: string
  thinkingConfig?: Options['thinking']
  jsonSchema?: Record<string, unknown>
  mcpServers?: Record<string, unknown>
  settings?: string
  managedSettings?: string
  continueConversation?: boolean
  canUseTool?: boolean
  hooks?: boolean
  sessionMirror?: boolean
  deferSpawn?: boolean
}

export class ProcessTransport implements Transport {
  private process?: SpawnedProcess
  private processStdin?: Writable
  private processStdout?: Readable
  private ready = false
  private abortController: AbortController
  private exitError?: Error
  private exitListeners: Array<{
    callback: (error: Error | undefined) => void
    handler: (code: number | null, signal: NodeJS.Signals | null) => void
  }> = []
  private abortHandler?: () => void
  private pendingWrites: string[] = []
  private pendingEndInput = false
  private spawnResolve?: () => void
  private spawnReject?: (error: Error) => void
  private spawnPromise?: Promise<void>

  constructor(private options: ProcessTransportOptions) {
    this.abortController = options.abortController || createAbortController()
    if (options.deferSpawn) {
      this.spawnPromise = new Promise((resolve, reject) => {
        this.spawnResolve = resolve
        this.spawnReject = reject
      })
      this.spawnPromise.catch(() => {})
    } else {
      this.initialize()
    }
  }

  /** Start a subprocess whose start was deferred, then flush queued input */
  spawn(): void {
    try {
      this.initialize()
    } catch (error) {
      this.spawnAbort(toError(error))
      throw error
    }
    const pendingWrites = this.pendingWrites
    this.pendingWrites = []
    if (this.spawnResolve) {
      this.spawnResolve()
      this.spawnResolve = undefined
      this.spawnReject = undefined
    }
    for (const data of pendingWrites) this.write(data)
    if (this.pendingEndInput) {
      this.pendingEndInput = false
      this.processStdin?.end()
    }
  }

  spawnAbort(error: Error): void {
    if (this.spawnReject) {
      this.spawnReject(error)
      this.spawnReject = undefined
      this.spawnResolve = undefined
      this.pendingWrites = []
    }
  }

  updateEnv(env: Record<string, string>): void {
    if (this.options.env) Object.assign(this.options.env, env)
    else this.options.env = { ...env }
  }

  updateResume(sessionId: string): void {
    this.options.resume = sessionId
  }

  private getDefaultExecutable(): 'bun' | 'node' {
    return isRunningWithBun() ? 'bun' : 'node'
  }

  private spawnLocalProcess(spawnOptions: SpawnOptions): SpawnedProcess {
    const { command, args, cwd, env, signal } = spawnOptions
    const stderrMode =
      isEnvTruthy(env.DEBUG_CLAUDE_AGENT_SDK) || this.options.stderr
        ? 'pipe'
        : 'ignore'
    const child = spawn(command, args, {
      cwd,
      stdio: ['pipe', 'pipe', stderrMode],
      signal,
      env,
      windowsHide: true,
    })
    if (isEnvTruthy(env.DEBUG_CLAUDE_AGENT_SDK) || this.options.stderr) {
      child.stderr!.on('data', (chunk: Buffer) => {
        const text = chunk.toString()
        logForSdkDebugging(text)
        if (this.options.stderr) this.options.stderr(text)
      })
    }
    const spawned: SpawnedProcess = {
      stdin: child.stdin!,
      stdout: child.stdout!,
      get killed() {
        return child.killed
      },
      get exitCode() {
        return child.exitCode
      },
      kill: child.kill.bind(child),
      on: child.on.bind(child),
      once: child.once.bind(child),
      off: child.off.bind(child),
    }
    return spawned
  }

  private initialize(): void {
    try {
      const {
        additionalDirectories = [],
        agent,
        betas,
        cwd,
        executable = this.getDefaultExecutable(),
        executableArgs = [],
        extraArgs = {},
        pathToClaudeCodeExecutable,
        env = { ...process.env },
        thinkingConfig,
        maxTurns,
        maxBudgetUsd,
        taskBudget,
        model,
        fallbackModel,
        jsonSchema,
        permissionMode,
        allowDangerouslySkipPermissions,
        permissionPromptToolName,
        continueConversation,
        resume,
        settingSources,
        skills,
        disallowedTools = [],
        tools,
        mcpServers,
        strictMcpConfig,
        canUseTool,
        includePartialMessages,
        plugins,
        sandbox,
      } = this.options
      let { allowedTools = [] } = this.options
      // The listed skills run without a permission prompt
      if (skills !== undefined) {
        const skillRules =
          skills === 'all' ? ['Skill'] : skills.map(name => `Skill(${name})`)
        const existing = new Set(allowedTools)
        allowedTools = [
          ...allowedTools,
          ...skillRules.filter(rule => !existing.has(rule)),
        ]
      }
      const args = [
        '--output-format',
        'stream-json',
        '--verbose',
        '--input-format',
        'stream-json',
      ]
      if (thinkingConfig) {
        switch (thinkingConfig.type) {
          case 'enabled':
            if (thinkingConfig.budgetTokens === undefined) {
              args.push('--thinking', 'adaptive')
            } else {
              args.push(
                '--max-thinking-tokens',
                thinkingConfig.budgetTokens.toString(),
              )
            }
            break
          case 'disabled':
            args.push('--thinking', 'disabled')
            break
          case 'adaptive':
            args.push('--thinking', 'adaptive')
            break
        }
        if (thinkingConfig.type !== 'disabled' && thinkingConfig.display) {
          args.push('--thinking-display', thinkingConfig.display)
        }
      }
      if (this.options.effort) args.push('--effort', this.options.effort)
      if (maxTurns) args.push('--max-turns', maxTurns.toString())
      if (maxBudgetUsd !== undefined) {
        args.push('--max-budget-usd', maxBudgetUsd.toString())
      }
      if (taskBudget) args.push('--task-budget', taskBudget.total.toString())
      if (model) args.push('--model', model)
      if (agent) args.push('--agent', agent)
      if (betas && betas.length > 0) args.push('--betas', betas.join(','))
      if (jsonSchema) args.push('--json-schema', jsonStringify(jsonSchema))
      if (this.options.debugFile) {
        args.push('--debug-file', this.options.debugFile)
      } else if (this.options.debug) {
        args.push('--debug')
      }
      if (!this.options.debugFile && !this.options.spawnClaudeCodeProcess) {
        const sdkDebugLogPath = getSdkDebugLogPath()
        if (sdkDebugLogPath) args.push('--debug-file', sdkDebugLogPath)
      }
      if (canUseTool) {
        if (permissionPromptToolName) {
          throw new Error(
            'canUseTool callback cannot be used with permissionPromptToolName. Please use one or the other.',
          )
        }
        args.push('--permission-prompt-tool', 'stdio')
      } else if (permissionPromptToolName) {
        args.push('--permission-prompt-tool', permissionPromptToolName)
      }
      if (continueConversation) args.push('--continue')
      if (resume) args.push('--resume', resume)
      if (allowedTools.length > 0) {
        args.push('--allowedTools', allowedTools.join(','))
      }
      if (disallowedTools.length > 0) {
        args.push('--disallowedTools', disallowedTools.join(','))
      }
      if (tools !== undefined) {
        if (Array.isArray(tools)) {
          if (tools.length === 0) args.push('--tools', '')
          else args.push('--tools', tools.join(','))
        } else {
          // The claude_code preset
          args.push('--tools', 'default')
        }
      }
      if (mcpServers && Object.keys(mcpServers).length > 0) {
        args.push('--mcp-config', jsonStringify({ mcpServers }))
      }
      if (settingSources !== undefined) {
        args.push(`--setting-sources=${settingSources.join(',')}`)
      }
      if (strictMcpConfig) args.push('--strict-mcp-config')
      if (permissionMode) args.push('--permission-mode', permissionMode)
      if (allowDangerouslySkipPermissions) {
        args.push('--allow-dangerously-skip-permissions')
      }
      if (fallbackModel) {
        if (model && fallbackModel === model) {
          throw new Error(
            'Fallback model cannot be the same as the main model. Please specify a different model for fallbackModel option.',
          )
        }
        args.push('--fallback-model', fallbackModel)
      }
      if (this.options.includeHookEvents) args.push('--include-hook-events')
      if (includePartialMessages) args.push('--include-partial-messages')
      if (this.options.sessionMirror) args.push('--session-mirror')
      for (const directory of additionalDirectories) {
        args.push('--add-dir', directory)
      }
      if (plugins && plugins.length > 0) {
        for (const plugin of plugins) {
          if (plugin.type === 'local') args.push('--plugin-dir', plugin.path)
          else throw new Error(`Unsupported plugin type: ${plugin.type}`)
        }
      }
      if (this.options.forkSession) args.push('--fork-session')
      if (this.options.resumeSessionAt) {
        args.push('--resume-session-at', this.options.resumeSessionAt)
      }
      if (this.options.sessionId) {
        args.push('--session-id', this.options.sessionId)
      }
      if (this.options.persistSession === false) {
        args.push('--no-session-persistence')
      }
      if (this.options.managedSettings) {
        args.push('--managed-settings', this.options.managedSettings)
      }
      const extraFlags: Record<string, string | null> = { ...(extraArgs ?? {}) }
      if (this.options.settings) extraFlags.settings = this.options.settings
      const flags = applySandboxToSettings(extraFlags, sandbox)
      for (const [flag, value] of Object.entries(flags)) {
        if (value === null) args.push(`--${flag}`)
        else args.push(`--${flag}`, value)
      }
      if (!env.CLAUDE_CODE_ENTRYPOINT) env.CLAUDE_CODE_ENTRYPOINT = 'sdk-ts'
      delete env.NODE_OPTIONS
      if (isEnvTruthy(env.DEBUG_CLAUDE_AGENT_SDK)) env.DEBUG = '1'
      else delete env.DEBUG
      const native = isNativeBinary(pathToClaudeCodeExecutable)
      const command = native ? pathToClaudeCodeExecutable : executable
      const commandArgs = native
        ? [...executableArgs, ...args]
        : [...executableArgs, pathToClaudeCodeExecutable, ...args]
      const spawnOptions = {
        command,
        args: commandArgs,
        cwd,
        env,
        signal: this.abortController.signal,
      }
      if (this.options.spawnClaudeCodeProcess) {
        logForSdkDebugging(
          `Spawning Claude Code (custom): ${command} ${commandArgs.join(' ')}`,
        )
        this.process = this.options.spawnClaudeCodeProcess(spawnOptions)
      } else {
        logForSdkDebugging(
          `Spawning Claude Code: ${command} ${commandArgs.join(' ')}`,
        )
        this.process = this.spawnLocalProcess(spawnOptions)
      }
      this.processStdin = this.process.stdin
      this.processStdout = this.process.stdout
      trackProcess(this.process)
      this.abortHandler = () => {
        if (this.process && !this.process.killed) this.process.kill('SIGTERM')
      }
      this.abortController.signal.addEventListener('abort', this.abortHandler)
      this.process.on('error', error => {
        this.ready = false
        if (this.abortController.signal.aborted) {
          this.exitError = new AbortError('Claude Code process aborted by user')
        } else if (isFsInaccessible(error)) {
          const message = describeSpawnFailure(
            pathToClaudeCodeExecutable,
            native,
          )
          this.exitError = new ReferenceError(message)
          logForSdkDebugging(this.exitError.message)
        } else {
          this.exitError = new Error(
            `Failed to spawn Claude Code process: ${error.message}`,
          )
          logForSdkDebugging(this.exitError.message)
        }
      })
      this.process.on('exit', (code, signal) => {
        this.ready = false
        if (this.abortController.signal.aborted) {
          this.exitError = new AbortError('Claude Code process aborted by user')
        } else {
          const error = this.getProcessExitError(code, signal)
          if (error) {
            this.exitError = error
            logForSdkDebugging(error.message)
          }
        }
      })
      this.ready = true
    } catch (error) {
      this.ready = false
      throw error
    }
  }

  private getProcessExitError(
    code: number | null,
    signal: NodeJS.Signals | null,
  ): Error | undefined {
    if (code !== 0 && code !== null) {
      return new Error(`Claude Code process exited with code ${code}`)
    } else if (signal) {
      return new Error(`Claude Code process terminated by signal ${signal}`)
    }
    return undefined
  }

  write(data: string): void {
    if (this.abortController.signal.aborted) {
      throw new AbortError('Operation aborted')
    }
    if (this.spawnResolve) {
      this.pendingWrites.push(data)
      return
    }
    if (!this.ready || !this.processStdin) {
      throw new Error('ProcessTransport is not ready for writing')
    }
    if (this.processStdin.writableEnded) {
      logForSdkDebugging(
        '[ProcessTransport] Dropping write to ended stdin stream',
      )
      return
    }
    if (this.process?.killed || this.process?.exitCode !== null) {
      throw new Error('Cannot write to terminated process')
    }
    if (this.exitError) {
      throw new Error(
        `Cannot write to process that exited with error: ${this.exitError.message}`,
      )
    }
    logForSdkDebugging(
      `[ProcessTransport] Writing to stdin: ${data.substring(0, 100)}`,
    )
    try {
      if (!this.processStdin.write(data)) {
        logForSdkDebugging(
          '[ProcessTransport] Write buffer full, data queued',
        )
      }
    } catch (error) {
      this.ready = false
      throw new Error(
        `Failed to write to process stdin: ${errorMessage(error)}`,
      )
    }
  }

  [Symbol.dispose](): void {
    this.close()
  }

  close(): void {
    this.spawnAbort(new Error('Query closed before spawn'))
    if (this.processStdin) {
      this.processStdin.end()
      this.processStdin = undefined
    }
    if (this.abortHandler) {
      this.abortController.signal.removeEventListener(
        'abort',
        this.abortHandler,
      )
      this.abortHandler = undefined
    }
    for (const { handler } of this.exitListeners) {
      this.process?.off('exit', handler)
    }
    this.exitListeners = []
    const child = this.process
    if (child && !child.killed && child.exitCode === null) {
      setTimeout(
        (running: SpawnedProcess) => {
          if (running.killed || running.exitCode !== null) return
          running.kill('SIGTERM')
          setTimeout(
            (stillRunning: SpawnedProcess) => {
              if (stillRunning.exitCode === null) stillRunning.kill('SIGKILL')
            },
            5000,
            running,
          ).unref()
        },
        SIGTERM_DELAY_MS,
        child,
      ).unref()
      child.once('exit', () => activeProcesses.delete(child))
    } else if (child) {
      activeProcesses.delete(child)
    }
    this.ready = false
  }

  isReady(): boolean {
    return this.ready
  }

  async *readMessages(): AsyncGenerator<any, void, unknown> {
    if (this.spawnPromise) {
      await this.spawnPromise
      this.spawnPromise = undefined
    }
    if (!this.processStdout) {
      throw new Error('ProcessTransport output stream not available')
    }
    if (this.exitError) throw this.exitError
    const lines = createInterface({ input: this.processStdout })
    const detachErrorListener = this.process
      ? (() => {
          const child = this.process
          const closeLines = () => lines.close()
          child.on('error', closeLines)
          return () => child.off('error', closeLines)
        })()
      : undefined
    if (this.exitError) lines.close()
    try {
      for await (const line of lines) {
        if (line.trim()) {
          let message: unknown
          try {
            message = jsonParse(line)
          } catch (error) {
            logForSdkDebugging(`Non-JSON stdout: ${line}`)
            continue
          }
          yield message
        }
      }
      if (this.exitError) throw this.exitError
      await this.waitForExit()
    } catch (error) {
      throw error
    } finally {
      detachErrorListener?.()
      lines.close()
    }
  }

  endInput(): void {
    if (this.spawnResolve) {
      this.pendingEndInput = true
      return
    }
    if (this.processStdin) this.processStdin.end()
  }

  getInputStream(): Writable | undefined {
    return this.processStdin
  }

  onExit(callback: (error: Error | undefined) => void): () => void {
    if (!this.process) return () => {}
    const handler = (code: number | null, signal: NodeJS.Signals | null) => {
      const error = this.getProcessExitError(code, signal)
      callback(error)
    }
    this.process.on('exit', handler)
    this.exitListeners.push({ callback, handler })
    return () => {
      if (this.process) this.process.off('exit', handler)
      const index = this.exitListeners.findIndex(l => l.handler === handler)
      if (index !== -1) this.exitListeners.splice(index, 1)
    }
  }

  async waitForExit(): Promise<void> {
    if (!this.process) {
      if (this.exitError) throw this.exitError
      return
    }
    if (
      this.process.exitCode !== null ||
      this.process.killed ||
      this.exitError
    ) {
      if (this.exitError) throw this.exitError
      return
    }
    return new Promise((resolve, reject) => {
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        if (this.abortController.signal.aborted) {
          reject(new AbortError('Operation aborted'))
          return
        }
        const error = this.getProcessExitError(code, signal)
        if (error) reject(error)
        else resolve()
      }
      this.process!.once('exit', onExit)
      const onError = (error: Error) => {
        this.process!.off('exit', onExit)
        reject(error)
      }
      this.process!.once('error', onError)
      this.process!.once('exit', () => {
        this.process!.off('error', onError)
      })
    })
  }
}
