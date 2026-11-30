import type { ToolUseBlock } from '@anthropic-ai/sdk/resources/index.mjs'
import * as vm from 'vm'
import type { Message } from '../../types/message.js'
import { count } from '../../utils/array.js'
import { logForDebugging } from '../../utils/debug.js'
import { withTimeout } from '../../utils/sleep.js'
import { REPL_TOOL_NAME } from './constants.js'
import { transpileReplCode, unwrapReplValue } from './transpile.js'
import type {
  ReplBlock,
  ReplCall,
  ReplContext,
  ReplayResult,
  ReplToolEvent,
} from './types.js'
import {
  awaitResultProperties,
  prepareReplCall,
} from './vmContext.js'

/** Thrown into replayed code when it makes more tool calls than were cached. */
class ReplayCacheExhausted extends Error {
  constructor(toolName: string, cached: number) {
    super(
      `REPL replay: ${toolName} invoked but only ${cached} calls were cached. ` +
        'The replayed code is making more tool calls than the original — ' +
        'likely nondeterminism (Date.now, Math.random) took a different branch.',
    )
    this.name = 'ReplayCacheExhausted'
  }
}

const MAX_DRIFT_ENTRIES = 100
const REPLAY_TIMEOUT_MS = 30000

/** Completed inner calls of one REPL invocation, in order. */
export function collectReplCalls(
  events: Map<string, ReplToolEvent>,
): ReplCall[] {
  return Array.from(events.values())
    .filter(event => event.phase !== 'start')
    .map(event =>
      event.phase === 'error'
        ? { kind: 'err', toolName: event.toolName, error: event.error ?? '' }
        : { kind: 'ok', toolName: event.toolName, result: event.result },
    )
}

function getStringProp(object: unknown, key: string): string {
  if (object === null || typeof object !== 'object') return ''
  const value = (object as Record<string, unknown>)[key]
  return typeof value === 'string' ? value : ''
}

function getReplToolUses(message: Message): { id: string; code: string }[] {
  if (message.type !== 'assistant' || message.isVirtual) return []
  const content = message.message.content
  if (!Array.isArray(content)) return []
  return content
    .filter(
      (block): block is ToolUseBlock =>
        block.type === 'tool_use' && block.name === REPL_TOOL_NAME,
    )
    .map(block => ({
      id: block.id,
      code: getStringProp(block.input, 'code'),
    }))
}

function getVirtualToolName(message: Message): string | undefined {
  if (message.type !== 'assistant' || !message.isVirtual) return undefined
  const content = message.message.content
  if (!Array.isArray(content)) return undefined
  const first = content[0]
  return first?.type === 'tool_use' ? first.name : undefined
}

function getVirtualCall(
  message: Message,
  toolName: string,
): ReplCall | undefined {
  if (message.type !== 'user' || !message.isVirtual) return undefined
  const content = message.message.content
  if (!Array.isArray(content)) return undefined
  const first = content[0]
  if (first?.type !== 'tool_result') return undefined
  return first.is_error
    ? {
        kind: 'err',
        toolName,
        error: typeof first.content === 'string' ? first.content : '',
      }
    : { kind: 'ok', toolName, result: message.toolUseResult }
}

/** Whether the REPL call's own tool_result reports an error; undefined if this message is not that result. */
function didReplCallThrow(
  message: Message,
  replToolUseId: string,
): boolean | undefined {
  if (message.type !== 'user' || message.isVirtual) return undefined
  const content = message.message.content
  if (!Array.isArray(content)) return undefined
  if (
    !content.some(
      block =>
        block.type === 'tool_result' && block.tool_use_id === replToolUseId,
    )
  ) {
    return undefined
  }
  const error = getStringProp(message.toolUseResult, 'error')
  return error.length > 0
}

/** Rebuild the sequence of REPL blocks (code + inner calls) from a transcript. */
export function extractReplBlocks(messages: Message[]): ReplBlock[] {
  const blocks: ReplBlock[] = []
  let current:
    | (ReplBlock & { replId: string; pendingName: string | undefined })
    | undefined
  const flush = () => {
    if (!current) return
    blocks.push({
      code: current.code,
      calls: current.calls,
      threw: current.threw,
    })
    current = undefined
  }
  for (const message of messages) {
    if (message.type !== 'assistant' && message.type !== 'user') continue
    if (message.isVirtual) {
      if (!current) continue
      const toolName = getVirtualToolName(message)
      if (toolName !== undefined) {
        current.pendingName = toolName
        continue
      }
      const pendingName = current.pendingName
      if (pendingName === undefined) continue
      const call = getVirtualCall(message, pendingName)
      if (!call) continue
      current.calls.push(call)
      current.pendingName = undefined
      continue
    }
    const replToolUses = getReplToolUses(message)
    if (replToolUses.length > 0) {
      for (const toolUse of replToolUses) {
        flush()
        current = {
          replId: toolUse.id,
          code: toolUse.code,
          calls: [],
          threw: false,
          pendingName: undefined,
        }
      }
      continue
    }
    if (current) {
      const threw = didReplCallThrow(message, current.replId)
      if (threw !== undefined) current.threw = threw
    }
  }
  flush()
  return blocks
}

function replayErrorResult(error: string): { error: string } {
  return { error }
}

function createReplayWrappers(
  calls: ReplCall[],
  toolNames: string[],
): {
  wrappers: Record<string, () => Promise<unknown>>
  diagnostics: () => { consumed: number; total: number; drift: string[] }
} {
  let cursor = 0
  const drift: string[] = []
  const recordDrift = (message: string) => {
    if (drift.length < MAX_DRIFT_ENTRIES) drift.push(message)
  }
  const consume = (toolName: string): ReplCall => {
    const call = calls[cursor]
    if (!call) throw new ReplayCacheExhausted(toolName, calls.length)
    cursor++
    if (call.toolName !== toolName) {
      recordDrift(
        `position ${cursor - 1}: expected ${call.toolName}, invoked ${toolName}`,
      )
    }
    return call
  }
  const createWrapper = (toolName: string) =>
    async function () {
      const tick = new Promise(resolve => setImmediate(resolve))
      await tick
      const call = consume(toolName)
      return call.kind === 'ok' ? call.result : replayErrorResult(call.error)
    }
  const wrappers = Object.fromEntries(
    toolNames.map(name => [name, createWrapper(name)]),
  )
  return {
    wrappers,
    diagnostics: () => ({
      consumed: cursor,
      total: calls.length,
      drift,
    }),
  }
}

async function replayBlock(
  ctx: ReplContext,
  block: ReplBlock,
): Promise<ReplayResult> {
  const names = [...ctx.toolWrapperNames]
  const { wrappers, diagnostics } = createReplayWrappers(block.calls, names)
  const original = names.map(name => [name, ctx.vmContext[name]] as const)
  names.forEach(name => {
    ctx.vmContext[name] = ctx.sealers.asyncDataPropagate(wrappers[name]!)
  })
  prepareReplCall(ctx)
  try {
    const transpiled = transpileReplCode(block.code)
    const script = new vm.Script(transpiled, { filename: 'repl-replay.js' })
    const value = script.runInContext(ctx.vmContext, {
      timeout: REPLAY_TIMEOUT_MS,
    })
    const settled = await withTimeout(
      Promise.resolve(value),
      REPLAY_TIMEOUT_MS,
      `REPL replay timed out after ${REPLAY_TIMEOUT_MS}ms`,
    )
    await awaitResultProperties(ctx, unwrapReplValue(settled))
    const state = diagnostics()
    if (block.threw) {
      return {
        kind: 'drift',
        reason: 'original threw, replay succeeded',
        consumed: state.consumed,
        total: state.total,
      }
    }
    if (state.drift.length > 0 || state.consumed !== state.total) {
      return {
        kind: 'drift',
        reason:
          state.drift[0] ??
          `consumed ${state.consumed}/${state.total} cached calls`,
        consumed: state.consumed,
        total: state.total,
      }
    }
    return { kind: 'ok', consumed: state.consumed, total: state.total }
  } catch (error) {
    const state = diagnostics()
    const message =
      typeof (error as Error)?.message === 'string'
        ? (error as Error).message
        : String(error)
    if (block.threw) {
      if (state.drift.length > 0 || state.consumed !== state.total) {
        return {
          kind: 'drift',
          reason:
            state.drift[0] ??
            `consumed ${state.consumed}/${state.total} before expected throw`,
          consumed: state.consumed,
          total: state.total,
        }
      }
      return { kind: 'ok', consumed: state.consumed, total: state.total }
    }
    return { kind: 'threw', error: message }
  } finally {
    original.forEach(([name, wrapper]) => {
      ctx.vmContext[name] = wrapper
    })
    ctx.console.clear()
  }
}

/** Replay REPL blocks in order to rebuild VM state. */
export async function replayBlocks(
  ctx: ReplContext,
  blocks: ReplBlock[],
): Promise<ReplayResult[]> {
  const results: ReplayResult[] = []
  for (const block of blocks) {
    const result = await replayBlock(ctx, block)
    results.push(result)
    if (result.kind !== 'ok') {
      logForDebugging(
        `REPL replay ${result.kind} at block ${results.length}/${blocks.length}: ${'error' in result ? result.error : result.reason}`,
        { level: 'warn' },
      )
    }
  }
  return results
}

export function summarizeReplay(results: ReplayResult[]): {
  ok: number
  drifted: number
  threw: number
  summary: string
} {
  const ok = count(results, r => r.kind === 'ok')
  const drifted = count(results, r => r.kind === 'drift')
  const threw = count(results, r => r.kind === 'threw')
  const summary =
    threw > 0 || drifted > 0
      ? `${ok}/${results.length} blocks replayed cleanly (${drifted} drifted, ${threw} threw)`
      : `${ok} blocks replayed`
  return { ok, drifted, threw, summary }
}
