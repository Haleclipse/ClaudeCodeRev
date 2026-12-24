import { z } from 'zod/v4'
import type { ToolUseContext } from '../../Tool.js'
import { buildTool, type ToolDef } from '../../Tool.js'
import {
  addAgentKeepalive,
  removeAgentKeepalive,
} from '../../tasks/LocalAgentTask/LocalAgentTask.js'
import { killTask } from '../../tasks/LocalShellTask/killShellTasks.js'
import { spawnShellTask } from '../../tasks/LocalShellTask/LocalShellTask.js'
import { isEnvTruthy } from '../../utils/envUtils.js'
import { getCurrentAgentId } from '../../utils/agentOwnership.js'
import { lazySchema } from '../../utils/lazySchema.js'
import { exec } from '../../utils/Shell.js'
import { isBashToolEnabled } from '../../utils/shell/shellToolUtils.js'
import { bashToolHasPermission } from '../BashTool/bashPermissions.js'
import { shouldUseSandbox } from '../BashTool/shouldUseSandbox.js'
import {
  createLineBatcher,
  createTokenBucket,
  EVENT_BUCKET_CAPACITY,
  EVENT_REFILL_INTERVAL_MS,
  enqueueMonitorEvent,
  MAX_SUPPRESSION_MS,
} from './monitorEvents.js'
import {
  getMonitorToolPromptSuffix,
  isMonitorToolEnabled,
  MONITOR_TOOL_NAME,
  MONITOR_TOOL_PROMPT,
} from './prompt.js'
import {
  getToolUseSummary,
  renderToolResultMessage,
  renderToolUseMessage,
  userFacingName,
} from './UI.js'

const MAX_TIMEOUT_MS = 3_600_000
const CCR_MAX_TIMEOUT_MS = 1_800_000
const DEFAULT_TIMEOUT_MS = 300_000

const COMMAND_DESCRIPTION =
  'Shell command or script. Each stdout line is an event; exit ends the watch.'

function monitorCommonInputFields() {
  return {
    description: z
      .string()
      .describe(
        'Short human-readable description of what you are monitoring (shown in notifications).',
      ),
    timeout_ms: z
      .number()
      .min(1000)
      .optional()
      .default(DEFAULT_TIMEOUT_MS)
      .describe(
        `Kill the monitor after this deadline. Default ${DEFAULT_TIMEOUT_MS}ms, max ${MAX_TIMEOUT_MS}ms. Ignored when persistent is true.`,
      ),
    persistent: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        'Run for the lifetime of the session (no timeout). Use for session-length watches like PR monitoring or log tails. Stop with TaskStop.',
      ),
  }
}

const timeoutRefinement = {
  message: `timeout_ms must be ≤ ${MAX_TIMEOUT_MS}`,
  path: ['timeout_ms'],
}

function isTimeoutWithinLimit(input: {
  persistent: boolean
  timeout_ms: number
}): boolean {
  return input.persistent || input.timeout_ms <= MAX_TIMEOUT_MS
}

// Under CLAUDE_CODE_REMOTE monitors are never persistent and their timeout is
// capped at CCR_MAX_TIMEOUT_MS
export function applyCcrTimeoutCap(input: {
  persistent: boolean
  timeout_ms: number
}): { persistent: boolean; timeout_ms: number } {
  if (!isEnvTruthy(process.env.CLAUDE_CODE_REMOTE)) {
    return { timeout_ms: input.timeout_ms, persistent: input.persistent }
  }
  return {
    timeout_ms: input.persistent
      ? CCR_MAX_TIMEOUT_MS
      : Math.min(input.timeout_ms, CCR_MAX_TIMEOUT_MS),
    persistent: false,
  }
}

const inputSchema = lazySchema(() =>
  z
    .strictObject({
      ...monitorCommonInputFields(),
      command: z.string().describe(COMMAND_DESCRIPTION),
    })
    .refine(isTimeoutWithinLimit, timeoutRefinement),
)
type InputSchema = ReturnType<typeof inputSchema>
export type Input = z.infer<InputSchema>

const outputSchema = lazySchema(() =>
  z.object({
    taskId: z.string().describe('ID of the background monitor task.'),
    timeoutMs: z
      .number()
      .describe('Timeout deadline in milliseconds (0 when persistent).'),
    persistent: z
      .boolean()
      .optional()
      .describe('No timeout — runs until TaskStop or session end.'),
  }),
)
type OutputSchema = ReturnType<typeof outputSchema>
export type Output = z.infer<OutputSchema>

async function runMonitor(
  command: string,
  input: Input,
  context: ToolUseContext,
): Promise<{ data: Output }> {
  const { description } = input
  const { timeout_ms: timeoutMs, persistent } = applyCcrTimeoutCap(input)
  const { abortController, toolUseId, taskRegistry } = context
  const agentId = getCurrentAgentId(context)
  const taskRef: { id?: string } = {}
  let suppressedCount = 0
  let suppressionStartedAt: number | undefined
  let lastSuppressedAt: number | undefined
  let stopped = false
  const bucket = createTokenBucket(
    EVENT_BUCKET_CAPACITY,
    EVENT_REFILL_INTERVAL_MS,
  )
  const batcher = createLineBatcher(batch => {
    if (stopped) return
    if (bucket.tryConsume()) {
      if (suppressedCount > 0) {
        enqueueMonitorEvent(
          description,
          `[${suppressedCount} events suppressed — output rate too high. Consider using TaskStop to restart this monitor with a more selective filter.]`,
          taskRef.id,
          { isHousekeeping: true, agentId },
        )
        suppressedCount = 0
        if (
          lastSuppressedAt !== undefined &&
          Date.now() - lastSuppressedAt > EVENT_REFILL_INTERVAL_MS * 3
        ) {
          suppressionStartedAt = undefined
        }
      }
      enqueueMonitorEvent(description, batch, taskRef.id, { agentId })
      return
    }
    suppressedCount++
    lastSuppressedAt = Date.now()
    if (suppressionStartedAt === undefined) {
      suppressionStartedAt = Date.now()
    }
    if (Date.now() - suppressionStartedAt > MAX_SUPPRESSION_MS) {
      stopped = true
      enqueueMonitorEvent(
        description,
        `[Monitor stopped — your script produced too much output (${suppressedCount} events suppressed over ${Math.round((Date.now() - suppressionStartedAt) / 1000)}s). Write a new monitor command that filters more aggressively — pipe through grep --line-buffered, awk, or a wrapper script that only emits the specific events you need.]`,
        taskRef.id,
        { isHousekeeping: true, agentId },
      )
      // killTask emits the SDK 'stopped' event.
      if (taskRef.id) killTask(taskRef.id, taskRegistry)
    }
  })
  const shellCommand = await exec(command, abortController.signal, 'bash', {
    preventCwdChanges: true,
    shouldUseSandbox: shouldUseSandbox({
      command,
      // Not part of the input schema; read as given.
      dangerouslyDisableSandbox: (
        input as { dangerouslyDisableSandbox?: boolean }
      ).dangerouslyDisableSandbox,
    }),
    onStdout: batcher.onData,
    sessionEnvVars: context.sessionEnvVars,
    tmuxSocket: context.tmuxSocket,
  })
  const handle = await spawnShellTask(
    {
      command,
      description,
      shellCommand,
      toolUseId,
      agentId,
      kind: 'monitor',
    },
    {
      abortController,
      taskRegistry,
      abortSpeculation: context.abortSpeculation,
    },
  )
  taskRef.id = handle.taskId
  // A subagent's monitor keeps its task around while it runs
  addAgentKeepalive(agentId, `monitor:${handle.taskId}`, taskRegistry)
  const timeout = persistent
    ? undefined
    : setTimeout(() => {
        if (stopped) return
        enqueueMonitorEvent(
          description,
          '[Monitor timed out — re-arm if needed.]',
          handle.taskId,
          { isHousekeeping: true, agentId },
        )
        killTask(handle.taskId, taskRegistry)
      }, timeoutMs)
  void shellCommand.result.then(() => {
    if (timeout) clearTimeout(timeout)
    batcher.flush(true)
    stopped = true
    removeAgentKeepalive(agentId, `monitor:${handle.taskId}`, taskRegistry)
  })
  return {
    data: {
      taskId: handle.taskId,
      timeoutMs: persistent ? 0 : timeoutMs,
      persistent,
    },
  }
}

const monitorToolBase = {
  name: MONITOR_TOOL_NAME,
  maxResultSizeChars: 10_000,
  shouldDefer: true,
  userFacingName,
  getToolUseSummary,
  getActivityDescription(input: Partial<Input> | undefined) {
    return input?.description
      ? `Monitoring: ${input.description}`
      : 'Monitoring'
  },
  isEnabled() {
    return isMonitorToolEnabled() && isBashToolEnabled()
  },
  isConcurrencySafe() {
    return true
  },
  renderToolUseMessage,
  renderToolResultMessage,
  get outputSchema(): OutputSchema {
    return outputSchema()
  },
  mapToolResultToToolResultBlockParam(output: Output, toolUseID: string) {
    return {
      tool_use_id: toolUseID,
      type: 'tool_result' as const,
      content: `Monitor started (task ${output.taskId}, ${output.persistent ? 'persistent — runs until TaskStop or session end' : `timeout ${output.timeoutMs}ms`}). You will be notified on each event. Keep working — do not poll or sleep. Events may arrive while you are waiting for the user — an event is not their reply.`,
    }
  },
}

export const MonitorTool = buildTool({
  ...monitorToolBase,
  searchHint: 'stream events from a background script as live notifications',
  async description() {
    return MONITOR_TOOL_PROMPT + getMonitorToolPromptSuffix()
  },
  async prompt() {
    return MONITOR_TOOL_PROMPT + getMonitorToolPromptSuffix()
  },
  get inputSchema(): InputSchema {
    return inputSchema()
  },
  toAutoClassifierInput(input) {
    return input.command
  },
  async checkPermissions(input, context) {
    return bashToolHasPermission(
      input as unknown as Parameters<typeof bashToolHasPermission>[0],
      context,
    )
  },
  async call(input, context) {
    return runMonitor(input.command, input, context)
  },
} satisfies ToolDef<InputSchema, Output>)
