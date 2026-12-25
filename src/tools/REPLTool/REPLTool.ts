import { inspect } from 'util'
import * as vm from 'vm'
import { z } from 'zod/v4'
// Side-effect import; no visible usage.
import '../../services/analytics/index.js'
import {
  buildTool,
  type ToolPermissionContext,
  type ToolUseContext,
  type Tools,
  toolMatchesName,
} from '../../Tool.js'
import { filterToolsByDenyRules } from '../../tools.js'
import { createChildAbortController } from '../../utils/abortController.js'
import { logForDebugging } from '../../utils/debug.js'
import { shortErrorStack } from '../../utils/errors.js'
import { getGithubRepo } from '../../utils/git.js'
import {
  createAssistantMessage,
  createUserMessage,
  isCompactBoundaryMessage,
} from '../../utils/messages.js'
import { firstLineOf } from '../../utils/stringUtils.js'
import { lazySchema } from '../../utils/lazySchema.js'
// Side-effect import; no visible usage.
import '../../utils/unusedGate.js'
import { AGENT_TOOL_NAME } from '../AgentTool/constants.js'
// Side-effect import; no visible usage.
import '../FileWriteTool/prompt.js'
import {
  getReplVariant,
  isReplModeEnabled,
  REPL_MAIN_CONTEXT_ID,
  REPL_TOOL_NAME,
} from './constants.js'
import { getReplPrimitiveTools } from './primitiveTools.js'
import { getDescription, getPrompt } from './prompt.js'
import { createRegisteredTools } from './registeredTools.js'
import {
  collectReplCalls,
  extractReplBlocks,
  replayBlocks,
  summarizeReplay,
} from './replay.js'
import { transpileReplCode, unwrapReplValue } from './transpile.js'
import {
  renderToolUseErrorMessage,
  renderToolUseMessage,
  renderToolUseProgressMessage,
  renderToolUseRejectedMessage,
} from './UI.js'
import {
  awaitResultProperties,
  createReplContext,
  prepareReplCall,
  refreshReplContextTools,
} from './vmContext.js'
import type {
  ReplContext,
  ReplHydration,
  ReplProgressData,
  ReplToolEvent,
} from './types.js'

/**
 * Tools available inside the REPL: the REPL primitives (minus deny-ruled ones)
 * plus the given tools, except Agent and REPL itself.
 */
function mergeReplTools(
  tools: Tools,
  permissionContext: ToolPermissionContext,
): Tools {
  const primitives = filterToolsByDenyRules(
    getReplPrimitiveTools(),
    permissionContext,
  )
  const names = new Set(tools.map(tool => tool.name))
  const merged = tools.filter(
    tool =>
      !toolMatchesName(tool, AGENT_TOOL_NAME) &&
      !toolMatchesName(tool, REPL_TOOL_NAME),
  )
  for (const primitive of primitives) {
    if (!names.has(primitive.name)) merged.push(primitive)
  }
  return merged
}

function formatReplValue(value: unknown, depth: number): string {
  if (typeof value === 'string' && value.trim() !== '') return value
  const record = formatStringRecord(value)
  if (record !== undefined) return record
  try {
    return inspect(value, { colors: false, depth, customInspect: false })
  } catch {
    return '[non-serializable value]'
  }
}

/** Objects whose values are all strings render as "key:\nvalue" blocks. */
function formatStringRecord(value: unknown): string | undefined {
  try {
    if (
      value === null ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      value.constructor?.name !== 'Object'
    ) {
      return
    }
    const entries = Object.entries(value)
    if (
      entries.length === 0 ||
      entries.some(
        ([key, entry]) => typeof entry !== 'string' || RESULT_KEYS.has(key),
      )
    ) {
      return
    }
    return entries.map(([key, entry]) => `${key}:\n${entry}`).join('\n\n')
  } catch {
    return
  }
}

function buildVirtualMessages(events: Map<string, ReplToolEvent>) {
  const messages = []
  for (const event of events.values()) {
    if (event.phase === 'start') continue
    messages.push(
      createAssistantMessage({
        content: [
          {
            type: 'tool_use',
            id: event.toolUseId,
            name: event.toolName,
            input: event.toolInput,
          },
        ],
        isVirtual: true,
      }),
    )
    messages.push(
      createUserMessage({
        content: [
          {
            type: 'tool_result',
            tool_use_id: event.toolUseId,
            content: event.phase === 'error' ? (event.error ?? '') : '',
            is_error: event.phase === 'error',
          },
        ],
        toolUseResult: event.result,
        isVirtual: true,
      }),
    )
  }
  return messages
}

function recordToolEvent(
  events: Map<string, ReplToolEvent>,
  progress: ReplProgressData,
): void {
  const existing = events.get(progress.toolUseId)
  if (existing) {
    existing.phase = progress.phase
    existing.result = progress.result
    existing.error = progress.error
  } else {
    events.set(progress.toolUseId, {
      toolUseId: progress.toolUseId,
      toolName: progress.toolName,
      toolInput: progress.toolInput,
      phase: progress.phase,
      result: progress.result,
      error: progress.error,
    })
  }
}

/**
 * Images returned by completed inner calls, at most MAX_RESULT_IMAGES of them.
 */
function collectImageResults(
  events: Map<string, ReplToolEvent>,
): NonNullable<Output['images']> {
  const images: NonNullable<Output['images']> = []
  for (const event of events.values()) {
    if (event.phase !== 'complete') continue
    const value = event.result as
      | { type?: unknown; file?: { base64?: unknown; type?: unknown } }
      | null
      | undefined
    if (
      value != null &&
      typeof value === 'object' &&
      value.type === 'image' &&
      value.file != null &&
      typeof value.file === 'object' &&
      typeof value.file.base64 === 'string' &&
      value.file.base64.length > 0 &&
      typeof value.file.type === 'string'
    ) {
      images.push({ base64: value.file.base64, mediaType: value.file.type })
    }
  }
  return images.slice(0, MAX_RESULT_IMAGES)
}

/**
 * PDFs returned by completed inner calls, at most MAX_RESULT_DOCUMENTS of them.
 */
function collectDocumentResults(
  events: Map<string, ReplToolEvent>,
): NonNullable<Output['documents']> {
  const documents: NonNullable<Output['documents']> = []
  for (const event of events.values()) {
    if (event.phase !== 'complete') continue
    const value = event.result as
      | { type?: unknown; file?: { base64?: unknown } }
      | null
      | undefined
    if (
      value != null &&
      typeof value === 'object' &&
      value.type === 'pdf' &&
      value.file != null &&
      typeof value.file === 'object' &&
      typeof value.file.base64 === 'string' &&
      value.file.base64.length > 0
    ) {
      documents.push({ base64: value.file.base64 })
    }
  }
  return documents.slice(0, MAX_RESULT_DOCUMENTS)
}

/** maxResultSizeChars: default 1e5, or N * 1000 for a `trim<N>k` variant. */
function getMaxResultSizeChars(): number {
  const match = getReplVariant()?.match(/trim(\d+)k/)
  return match ? parseInt(match[1]!, 10) * 1000 : 1e5
}

function createDeferred(): {
  promise: Promise<never>
  reject: (reason: Error) => void
} {
  let reject!: (reason: Error) => void
  const promise = new Promise<never>((_, rejectPromise) => {
    reject = rejectPromise
  })
  return { promise, reject }
}

/** Script-time timer: paused while inner tool calls are in flight. */
function createScriptTimer(
  ms: number,
  onTimeout: () => void,
): {
  start: () => void
  onToolStart: () => void
  onToolEnd: () => void
  cancel: () => void
} {
  let activeToolCalls = 0
  let remaining = ms
  let startedAt = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let fired = false

  function arm(): void {
    if (fired || timer !== undefined || activeToolCalls > 0) return
    if (remaining <= 0) {
      fired = true
      onTimeout()
      return
    }
    startedAt = Date.now()
    timer = setTimeout(() => {
      fired = true
      onTimeout()
    }, remaining)
    timer.unref?.()
  }

  function pause(): void {
    if (timer === undefined) return
    clearTimeout(timer)
    timer = undefined
    remaining -= Date.now() - startedAt
  }

  return {
    start: arm,
    onToolStart: () => {
      if (activeToolCalls++ === 0) pause()
    },
    onToolEnd: () => {
      if (--activeToolCalls === 0) arm()
    },
    cancel: () => {
      fired = true
      pause()
    },
  }
}

const inputSchema = lazySchema(() =>
  z.strictObject({
    code: z
      .string()
      .describe(
        'JavaScript code to execute. Supports top-level await. State persists across calls.',
      ),
    description: z
      .string()
      .optional()
      .describe(
        'Clear, concise description of what this script does in active voice (5-10 words). E.g. "Trace upgrade message to its GrowthBook flag"',
      ),
    timeout: z
      .number()
      .optional()
      .describe(
        'Optional timeout in milliseconds (default 30000, max 600000)',
      ),
  }),
)
type InputSchema = ReturnType<typeof inputSchema>

const outputSchema = lazySchema(() =>
  z.object({
    code: z.string().describe('The code that was executed'),
    result: z.unknown().describe('Return value from the code execution'),
    stdout: z.string().describe('Captured console.log output'),
    stderr: z.string().describe('Captured console.error output'),
    error: z.string().optional().describe('Error message if execution failed'),
    registeredTools: z
      .array(z.string())
      .optional()
      .describe('Names of tools registered during this execution'),
    innerToolCalls: z
      .array(
        z.object({
          name: z.string(),
          input: z.unknown(),
        }),
      )
      .optional()
      .describe(
        'File-mutating inner tool calls — consumed by verificationInterceptor',
      ),
    images: z
      .array(
        z.object({
          base64: z.string(),
          mediaType: z.string(),
        }),
      )
      .optional()
      .describe(
        'Images returned by inner Read calls — surfaced as image content blocks',
      ),
    documents: z
      .array(
        z.object({
          base64: z.string(),
        }),
      )
      .optional()
      .describe(
        'PDFs returned by inner Read calls — surfaced as document content blocks',
      ),
  }),
)
type OutputSchema = ReturnType<typeof outputSchema>
export type Output = z.infer<OutputSchema>

const DEFAULT_TIMEOUT_MS = 30000
const MAX_TIMEOUT_MS = 600000
const RESULT_KEYS = new Set(['stdout', 'stderr', 'error', 'result'])
const MAX_RESULT_IMAGES = 8
const MAX_RESULT_DOCUMENTS = 4

function assertCode(code: string): void {
  return
}

export const REPLTool = buildTool({
  name: REPL_TOOL_NAME,
  searchHint: 'execute JavaScript with programmatic tool access',
  get maxResultSizeChars() {
    return getMaxResultSizeChars()
  },
  async prompt() {
    return getPrompt()
  },
  async description() {
    return getDescription()
  },
  get inputSchema(): InputSchema {
    return inputSchema()
  },
  get outputSchema(): OutputSchema {
    return outputSchema()
  },
  isEnabled() {
    return isReplModeEnabled()
  },
  isConcurrencySafe() {
    return false
  },
  isReadOnly() {
    return false
  },
  toAutoClassifierInput(input) {
    return input.code
  },
  async checkPermissions() {
    return { behavior: 'allow' }
  },
  async call(input, toolUseContext, canUseTool, parentMessage, onProgress) {
    const agentId = toolUseContext.agentId ?? REPL_MAIN_CONTEXT_ID
    const existing = toolUseContext.getReplContexts()[agentId] as
      | ReplContext
      | undefined
    const { code, timeout } = input
    assertCode(code)
    const timeoutMs = Math.min(timeout ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS)
    const childAbortController = createChildAbortController(
      toolUseContext.abortController,
    )
    const innerContext: ToolUseContext = {
      ...toolUseContext,
      abortController: childAbortController,
    }
    const events = new Map<string, ReplToolEvent>()
    const deferred = createDeferred()
    const scriptTimer = createScriptTimer(timeoutMs, () =>
      deferred.reject(
        new Error(
          `REPL execution timed out after ${timeoutMs}ms of script time (inner tool calls excluded). Script may still be running — avoid unbounded awaits.`,
        ),
      ),
    )
    const getInnerToolCalls = (): Output['innerToolCalls'] => {
      return
    }
    const handleToolProgress = (progress: {
      toolUseID: string
      data: ReplProgressData
    }) => {
      const data = progress.data
      recordToolEvent(events, data)
      if (data.phase === 'start') scriptTimer.onToolStart()
      else scriptTimer.onToolEnd()
      onProgress?.(
        (data.result === undefined
          ? progress
          : {
              toolUseID: progress.toolUseID,
              data: { ...data, result: undefined },
            }) as Parameters<NonNullable<typeof onProgress>>[0],
      )
    }
    let ctx: ReplContext
    const firstMessage = toolUseContext.messages[0]
    const boundaryUuid =
      firstMessage !== undefined && isCompactBoundaryMessage(firstMessage)
        ? firstMessage.uuid
        : null
    if (existing && existing.boundaryUuid === boundaryUuid) {
      ctx = existing
      ctx.console.clear()
      ctx.clearAllTimers()
      refreshReplContextTools(
        ctx,
        mergeReplTools(
          toolUseContext.options.tools,
          toolUseContext.getToolPermissionContext(),
        ),
        innerContext,
        canUseTool,
        parentMessage,
        handleToolProgress,
      )
    } else {
      existing?.clearAllTimers()
      existing?.console.clear()
      const tools = mergeReplTools(
        toolUseContext.options.tools,
        toolUseContext.getToolPermissionContext(),
      )
      ctx = createReplContext(
        tools,
        innerContext,
        canUseTool,
        parentMessage,
        handleToolProgress,
      )
      ctx.boundaryUuid = boundaryUuid
      ctx.helperState.repo = await getGithubRepo().catch(() => null)
      const requested: ReplHydration = toolUseContext.replHydration ?? {
        kind: 'fresh',
      }
      const hydration: ReplHydration =
        requested.kind === 'fork' && existing ? { kind: 'fresh' } : requested
      try {
        const blocks =
          hydration.kind === 'fork'
            ? hydration.log
            : hydration.kind === 'resume'
              ? extractReplBlocks(toolUseContext.messages)
              : []
        if (blocks.length > 0) {
          const startedAt = performance.now()
          const results = await replayBlocks(ctx, blocks)
          const elapsedMs = Math.round(performance.now() - startedAt)
          const { summary } = summarizeReplay(results)
          logForDebugging(
            `REPL state hydrated from ${hydration.kind} in ${elapsedMs}ms: ${summary}`,
            { level: 'info' },
          )
          if (hydration.kind === 'resume') ctx.replayLog = [...blocks]
        }
      } catch (error) {
        logForDebugging(
          `REPL state hydration failed: ${error instanceof Error ? error.message : String(error)}`,
          { level: 'warn' },
        )
      }
      ctx.clearAllTimers()
      toolUseContext.setReplContext(agentId, ctx)
    }
    const {
      vmContext,
      registeredTools,
      console: replConsole,
    } = ctx
    const registeredBefore = new Set(registeredTools.keys())
    prepareReplCall(ctx)
    try {
      const transpiled = transpileReplCode(code)
      const script = new vm.Script(transpiled, {
        filename: 'repl-tool-code.js',
      })
      const value = script.runInContext(vmContext, { timeout: timeoutMs })
      const signal = toolUseContext.abortController.signal
      const onAbort = () => deferred.reject(new Error('REPL execution interrupted'))
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
      scriptTimer.start()
      const hardLimitTimer = setTimeout(
        reject =>
          reject(
            new Error(
              `REPL execution exceeded hard wall-clock limit of ${MAX_TIMEOUT_MS}ms. An inner tool call may be hung — try a shorter timeout on the tool itself, or split the work.`,
            ),
          ),
        MAX_TIMEOUT_MS,
        deferred.reject,
      )
      hardLimitTimer.unref?.()
      const result = await Promise.race([
        Promise.resolve(value).then(settled =>
          awaitResultProperties(ctx, unwrapReplValue(settled)),
        ),
        deferred.promise,
      ]).finally(() => {
        clearTimeout(hardLimitTimer)
        signal.removeEventListener('abort', onAbort)
      })
      const newRegistered = [...registeredTools.keys()].filter(
        name => !registeredBefore.has(name),
      )
      const innerToolCalls = getInnerToolCalls()
      const images = collectImageResults(events)
      const documents = collectDocumentResults(events)
      const output: Output = {
        code,
        result,
        stdout: replConsole.getStdout(),
        stderr: replConsole.getStderr(),
        ...(newRegistered.length > 0 && { registeredTools: newRegistered }),
        ...(innerToolCalls && { innerToolCalls }),
        ...(images.length > 0 && { images }),
        ...(documents.length > 0 && { documents }),
      }
      const newTools =
        newRegistered.length > 0 ? createRegisteredTools(registeredTools) : undefined
      ctx.replayLog.push({
        code,
        calls: collectReplCalls(events),
        threw: false,
      })
      return {
        data: output,
        newMessages: buildVirtualMessages(events),
        ...(newTools && { newTools }),
      }
    } catch (error) {
      if (error instanceof Error && error.stack) {
        logForDebugging(`REPL error stack trace:\n${error.stack}`, {
          level: 'error',
        })
      }
      const innerErrors = Array.from(events.values()).filter(
        event => event.phase === 'error',
      )
      const message = innerErrors.length
        ? shortErrorStack(error) +
          '\n\nInner tool errors (likely root cause):\n' +
          innerErrors.map(event => `- ${event.toolName}: ${event.error}`).join('\n')
        : shortErrorStack(error)
      const innerToolCalls = getInnerToolCalls()
      const output: Output = {
        code,
        result: null,
        stdout: replConsole.getStdout(),
        stderr: replConsole.getStderr(),
        error: message,
        ...(innerToolCalls && { innerToolCalls }),
      }
      ctx.replayLog.push({
        code,
        calls: collectReplCalls(events),
        threw: true,
      })
      return {
        data: output,
        newMessages: buildVirtualMessages(events),
      }
    } finally {
      childAbortController.abort()
      scriptTimer.cancel()
      ctx.clearAllTimers()
    }
  },
  userFacingName() {
    return 'REPL'
  },
  isTransparentWrapper() {
    return true
  },
  getToolUseSummary(input) {
    if (!input?.code) return null
    const firstLine = firstLineOf(input.code)
    if (firstLine && firstLine.length > 50) {
      return firstLine.slice(0, 49) + '…'
    }
    return firstLine ?? null
  },
  renderToolUseMessage,
  renderToolUseRejectedMessage,
  renderToolUseErrorMessage,
  renderToolUseProgressMessage,
  mapToolResultToToolResultBlockParam(output, toolUseID) {
    let content = ''
    if (
      !output.stdout &&
      !output.stderr &&
      !output.error &&
      output.result !== undefined &&
      !output.registeredTools?.length
    ) {
      content = formatReplValue(output.result, 10)
    } else {
      const parts: string[] = []
      if (output.stdout) parts.push(`stdout:\n${output.stdout}`)
      if (output.stderr) parts.push(`stderr:\n${output.stderr}`)
      if (output.error) parts.push(`error: ${output.error}`)
      if (output.result !== undefined) {
        parts.push(`result: ${formatReplValue(output.result, 10)}`)
      }
      if (output.registeredTools?.length) {
        parts.push(`Registered tools: ${output.registeredTools.join(', ')}`)
      }
      content = parts.join('\n\n') || ''
    }
    // Only a successful run collects images and PDFs, so no is_error here
    if (output.images?.length || output.documents?.length) {
      const limit = getMaxResultSizeChars()
      const text =
        content.length > limit
          ? content.slice(0, limit) +
            `\n[… ${content.length - limit} more chars truncated — block-bearing REPL results are capped at ${limit} chars of text]`
          : content || '(no text output)'
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: [
          { type: 'text', text },
          ...(output.images ?? []).map(image => ({
            type: 'image' as const,
            source: {
              type: 'base64' as const,
              media_type: image.mediaType as
                | 'image/jpeg'
                | 'image/png'
                | 'image/gif'
                | 'image/webp',
              data: image.base64,
            },
          })),
          ...(output.documents ?? []).map(document => ({
            type: 'document' as const,
            source: {
              type: 'base64' as const,
              media_type: 'application/pdf' as const,
              data: document.base64,
            },
          })),
        ],
      }
    }
    return {
      tool_use_id: toolUseID,
      type: 'tool_result',
      content,
      is_error: !!output.error,
    }
  },
})
