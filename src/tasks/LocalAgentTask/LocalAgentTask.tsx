import { getSdkAgentProgressSummariesEnabled } from '../../bootstrap/state.js'
import {
  OUTPUT_FILE_TAG,
  STATUS_TAG,
  SUMMARY_TAG,
  TASK_ID_TAG,
  TASK_NOTIFICATION_TAG,
  TOOL_USE_ID_TAG,
  WORKTREE_BRANCH_TAG,
  WORKTREE_PATH_TAG,
  WORKTREE_TAG,
} from '../../constants/xml.js'
import {
  logFeatureBad,
  logFeatureOk,
} from '../../services/analytics/featureHealth.js'
import type { Task, TaskStateBase } from '../../Task.js'
import { createTaskStateBase, isTerminalTaskStatus } from '../../Task.js'
import type { Tools } from '../../Tool.js'
import { findToolByName } from '../../Tool.js'
import type { AgentToolResult } from '../../tools/AgentTool/agentToolUtils.js'
import type { AgentDefinition } from '../../tools/AgentTool/loadAgentsDir.js'
import { REPL_TOOL_NAME } from '../../tools/REPLTool/constants.js'
import { SYNTHETIC_OUTPUT_TOOL_NAME } from '../../tools/SyntheticOutputTool/SyntheticOutputTool.js'
import { asAgentId } from '../../types/ids.js'
import type { Message, MessageOrigin } from '../../types/message.js'
import {
  createAbortController,
  createChildAbortController,
} from '../../utils/abortController.js'
import { getToolSearchOrReadInfo } from '../../utils/collapseReadSearch.js'
import { logForDebugging } from '../../utils/debug.js'
import { enqueuePendingNotification } from '../../utils/messageQueueManager.js'
import { getAgentTranscriptPath } from '../../utils/sessionPaths.js'
import {
  evictTaskOutput,
  getTaskOutputPath,
  initTaskOutputAsSymlink,
} from '../../utils/task/diskOutput.js'
import {
  PANEL_GRACE_MS,
  type TaskRegistry,
} from '../../utils/task/framework.js'
import { emitTaskProgress } from '../../utils/task/sdkProgress.js'
import { escapeXml } from '../../utils/xml.js'
import type { TaskState } from '../types.js'

export type ToolActivity = {
  toolName: string
  input: Record<string, unknown>
  /** Pre-computed activity description from the tool, e.g. "Reading src/foo.ts" */
  activityDescription?: string
  /** Pre-computed: true if this is a search operation (Grep, Glob, etc.) */
  isSearch?: boolean
  /** Pre-computed: true if this is a read operation (Read, cat, etc.) */
  isRead?: boolean
}

export type AgentProgress = {
  toolUseCount: number
  tokenCount: number
  lastActivity?: ToolActivity
  recentActivities?: ToolActivity[]
  summary?: string
}

const MAX_RECENT_ACTIVITIES = 5

export type ProgressTracker = {
  toolUseCount: number
  // Track input and output separately to avoid double-counting.
  // input_tokens in Claude API is cumulative per turn (includes all previous context),
  // so we keep the latest value. output_tokens is per-turn, so we sum those.
  latestInputTokens: number
  cumulativeOutputTokens: number
  recentActivities: ToolActivity[]
}

export function createProgressTracker(): ProgressTracker {
  return {
    toolUseCount: 0,
    latestInputTokens: 0,
    cumulativeOutputTokens: 0,
    recentActivities: [],
  }
}

export function getTokenCountFromTracker(tracker: ProgressTracker): number {
  return tracker.latestInputTokens + tracker.cumulativeOutputTokens
}

/**
 * Resolver function that returns a human-readable activity description
 * for a given tool name and input. Used to pre-compute descriptions
 * from Tool.getActivityDescription() at recording time.
 */
export type ActivityDescriptionResolver = (
  toolName: string,
  input: Record<string, unknown>,
) => string | undefined

export function updateProgressFromMessage(
  tracker: ProgressTracker,
  message: Message,
  resolveActivityDescription?: ActivityDescriptionResolver,
  tools?: Tools,
): void {
  if (
    message.type === 'progress' &&
    message.data.type === 'repl_tool_call' &&
    message.data.phase === 'start'
  ) {
    const { toolName, toolInput } = message.data
    const classification = tools
      ? getToolSearchOrReadInfo(toolName, toolInput, tools)
      : undefined
    tracker.recentActivities.push({
      toolName,
      input: toolInput,
      activityDescription: resolveActivityDescription?.(toolName, toolInput),
      isSearch: classification?.isSearch,
      isRead: classification?.isRead,
    })
    if (tracker.recentActivities.length > MAX_RECENT_ACTIVITIES) {
      tracker.recentActivities.shift()
    }
    return
  }
  if (message.type !== 'assistant') {
    return
  }
  const usage = message.message.usage
  // Keep latest input (it's cumulative in the API), sum outputs
  tracker.latestInputTokens =
    usage.input_tokens +
    (usage.cache_creation_input_tokens ?? 0) +
    (usage.cache_read_input_tokens ?? 0)
  tracker.cumulativeOutputTokens += usage.output_tokens
  for (const content of message.message.content) {
    if (content.type !== 'tool_use') continue
    tracker.toolUseCount++
    // Omit StructuredOutput from preview - it's an internal tool
    if (content.name === SYNTHETIC_OUTPUT_TOOL_NAME) continue
    if (content.name === REPL_TOOL_NAME) continue
    const input = content.input as Record<string, unknown>
    const classification = tools
      ? getToolSearchOrReadInfo(content.name, input, tools)
      : undefined
    tracker.recentActivities.push({
      toolName: content.name,
      input,
      activityDescription: resolveActivityDescription?.(content.name, input),
      isSearch: classification?.isSearch,
      isRead: classification?.isRead,
    })
  }
  while (tracker.recentActivities.length > MAX_RECENT_ACTIVITIES) {
    tracker.recentActivities.shift()
  }
}

export function getProgressUpdate(tracker: ProgressTracker): AgentProgress {
  return {
    toolUseCount: tracker.toolUseCount,
    tokenCount: getTokenCountFromTracker(tracker),
    lastActivity: tracker.recentActivities.at(-1),
    recentActivities: [...tracker.recentActivities],
  }
}

/**
 * Creates an ActivityDescriptionResolver from a tools list.
 * Looks up the tool by name and calls getActivityDescription if available.
 */
export function createActivityDescriptionResolver(
  tools: Tools,
): ActivityDescriptionResolver {
  return (toolName, input) => {
    const tool = findToolByName(tools, toolName)
    return tool?.getActivityDescription?.(input) ?? undefined
  }
}

function getKeepaliveReasons(task: LocalAgentTaskState): Set<string> {
  return task.keepaliveReasons ?? new Set()
}

/**
 * Eviction deadline for an agent reaching a terminal status: none while the UI
 * retains it, or (when `park`) while something still keeps it alive.
 */
function getEvictAfter(
  task: LocalAgentTaskState,
  options: { park: boolean },
): number | undefined {
  if (task.retain) return undefined
  if (options.park && getKeepaliveReasons(task).size > 0) return undefined
  return Date.now() + PANEL_GRACE_MS
}

/**
 * Where an agent task stands: `running` (not terminal, or retained by the UI),
 * `parked` (completed but still kept alive), `evicting` (its deadline not yet
 * reached) or `gone`.
 */
export function getAgentTaskResidency(
  task: LocalAgentTaskState,
  now = Date.now(),
): 'running' | 'parked' | 'evicting' | 'gone' {
  if (!isTerminalTaskStatus(task.status) || task.retain) return 'running'
  if (task.status === 'completed' && getKeepaliveReasons(task).size > 0) {
    return 'parked'
  }
  if (task.evictAfter === undefined || task.evictAfter > now) return 'evicting'
  return 'gone'
}

export function isParkedAgentTask(task: LocalAgentTaskState): boolean {
  return getAgentTaskResidency(task) === 'parked'
}

// A queued message; origin and isMeta go onto the drained queued_command
// attachment
export type PendingAgentMessage = {
  text: string
  origin?: MessageOrigin
  isMeta: boolean
}

export type LocalAgentTaskState = TaskStateBase & {
  type: 'local_agent'
  agentId: string
  prompt: string
  // Working directory passed in at registration.
  cwd?: string
  selectedAgent?: AgentDefinition
  agentType: string
  model?: string
  abortController?: AbortController
  error?: string
  result?: AgentToolResult
  progress?: AgentProgress
  retrieved: boolean
  messages?: Message[]
  // Track what we last reported for computing deltas
  lastReportedToolCount: number
  lastReportedTokenCount: number
  // Whether the task has been backgrounded (false = foreground running, true = backgrounded)
  isBackgrounded: boolean
  // Messages queued mid-turn via SendMessage, drained at tool-round boundaries
  pendingMessages: PendingAgentMessage[]
  // UI is holding this task: blocks eviction, enables stream-append, triggers
  // disk bootstrap. Set by enterTeammateView. Separate from viewingAgentTaskId
  // (which is "what am I LOOKING at") — retain is "what am I HOLDING."
  retain: boolean
  // Bootstrap has read the sidechain JSONL and UUID-merged into messages.
  // One-shot per retain cycle; stream appends from there.
  diskLoaded: boolean
  // Panel visibility deadline. undefined = no deadline (running or retained);
  // timestamp = hide + GC-eligible after this time. Set at terminal transition
  // and on unselect; cleared on retain.
  evictAfter?: number
  // Why the task must stay around after it completes (e.g. "monitor:<taskId>"
  // for a Monitor it started); blocks eviction while non-empty.
  keepaliveReasons?: Set<string>
}

export function isLocalAgentTask(task: unknown): task is LocalAgentTaskState {
  return (
    typeof task === 'object' &&
    task !== null &&
    'type' in task &&
    task.type === 'local_agent'
  )
}

/**
 * A local_agent task that the CoordinatorTaskPanel manages (not main-session).
 * For ants, these render in the panel instead of the background-task pill.
 * This is the ONE predicate that all pill/panel filters must agree on — if
 * the gate changes, change it here.
 */
export function isPanelAgentTask(t: unknown): t is LocalAgentTaskState {
  return isLocalAgentTask(t) && t.agentType !== 'main-session'
}

export function addAgentKeepalive(
  agentId: string | undefined,
  reason: string,
  taskRegistry: TaskRegistry,
): void {
  if (!agentId) return
  taskRegistry.update<LocalAgentTaskState>(agentId, task => {
    if (!isLocalAgentTask(task) || getKeepaliveReasons(task).has(reason)) {
      return task
    }
    return {
      ...task,
      keepaliveReasons: new Set(getKeepaliveReasons(task)).add(reason),
    }
  })
}

export function removeAgentKeepalive(
  agentId: string | undefined,
  reason: string,
  taskRegistry: TaskRegistry,
): void {
  if (!agentId) return
  taskRegistry.update<LocalAgentTaskState>(agentId, task => {
    if (!isLocalAgentTask(task) || !getKeepaliveReasons(task).has(reason)) {
      return task
    }
    const keepaliveReasons = new Set(getKeepaliveReasons(task))
    keepaliveReasons.delete(reason)
    const settled =
      keepaliveReasons.size === 0 &&
      isTerminalTaskStatus(task.status) &&
      !task.retain
    return {
      ...task,
      keepaliveReasons,
      ...(settled &&
        task.evictAfter === undefined && {
          evictAfter: Date.now() + PANEL_GRACE_MS,
        }),
    }
  })
}

export function hasAgentKeepalive(
  agentId: string | undefined,
  taskRegistry: TaskRegistry,
): boolean {
  if (!agentId) return false
  const task = taskRegistry.get(agentId)
  return isLocalAgentTask(task) && getKeepaliveReasons(task).size > 0
}

export function queuePendingMessage(
  taskId: string,
  msg: string,
  taskRegistry: TaskRegistry,
  options: { origin?: MessageOrigin; isMeta?: boolean } = {},
): void {
  const entry: PendingAgentMessage = {
    text: msg,
    origin: options.origin,
    isMeta: options.isMeta ?? false,
  }
  taskRegistry.update<LocalAgentTaskState>(taskId, task => ({
    ...task,
    pendingMessages: [...task.pendingMessages, entry],
  }))
}

/**
 * Append a message to task.messages so it appears in the viewed transcript
 * immediately. Caller constructs the Message (breaks the messages.ts cycle).
 * queuePendingMessage and resumeAgentBackground route the prompt to the
 * agent's API input but don't touch the display.
 */
export function appendMessageToLocalAgent(
  taskId: string,
  message: Message,
  taskRegistry: TaskRegistry,
): void {
  taskRegistry.update<LocalAgentTaskState>(taskId, task => ({
    ...task,
    messages: [...(task.messages ?? []), message],
  }))
}

export function drainPendingMessages(
  taskId: string,
  taskRegistry: TaskRegistry,
): PendingAgentMessage[] {
  const task = taskRegistry.get(taskId)
  if (!isLocalAgentTask(task) || task.pendingMessages.length === 0) {
    return []
  }
  const drained = task.pendingMessages
  taskRegistry.update<LocalAgentTaskState>(taskId, t => ({
    ...t,
    pendingMessages: [],
  }))
  return drained
}

/**
 * Enqueue an agent notification to the message queue.
 */
export function enqueueAgentNotification({
  taskId,
  description,
  status,
  error,
  taskRegistry,
  finalMessage,
  usage,
  toolUseId,
  worktreePath,
  worktreeBranch,
}: {
  taskId: string
  description: string
  status: 'completed' | 'failed' | 'killed'
  error?: string
  taskRegistry: TaskRegistry
  finalMessage?: string
  usage?: {
    totalTokens: number
    toolUses: number
    durationMs: number
  }
  toolUseId?: string
  worktreePath?: string
  worktreeBranch?: string
}): void {
  // Atomically check and set notified flag to prevent duplicate notifications.
  // If the task was already marked as notified (e.g., by TaskStopTool), skip
  // enqueueing to avoid sending redundant messages to the model.
  let shouldEnqueue = false
  let taskPresent = false
  taskRegistry.update<LocalAgentTaskState>(taskId, task => {
    taskPresent = true
    if (task.notified) {
      return task
    }
    shouldEnqueue = true
    return {
      ...task,
      notified: true,
    }
  })

  if (!shouldEnqueue) {
    logForDebugging(
      `[enqueueAgentNotification] skipped taskId=${taskId} status=${status} taskPresent=${taskPresent} reason=${taskPresent ? 'already-notified' : 'task-not-in-registry'}`,
      { level: taskPresent ? 'debug' : 'warn' },
    )
    return
  }

  // Abort any active speculation — background task state changed, so speculated
  // results may reference stale task output. The prompt suggestion text is
  // preserved; only the pre-computed response is discarded.
  taskRegistry.abortSpeculation()

  const summary =
    status === 'completed'
      ? `Agent "${description}" completed`
      : status === 'failed'
        ? `Agent "${description}" failed: ${error || 'Unknown error'}`
        : `Agent "${description}" was stopped`

  const outputPath = getTaskOutputPath(taskId)
  const toolUseIdLine = toolUseId
    ? `\n<${TOOL_USE_ID_TAG}>${toolUseId}</${TOOL_USE_ID_TAG}>`
    : ''
  const resultSection = finalMessage
    ? `\n<result>${escapeXml(finalMessage)}</result>`
    : ''
  const usageSection = usage
    ? `\n<usage><total_tokens>${usage.totalTokens}</total_tokens><tool_uses>${usage.toolUses}</tool_uses><duration_ms>${usage.durationMs}</duration_ms></usage>`
    : ''
  const worktreeSection = worktreePath
    ? `\n<${WORKTREE_TAG}><${WORKTREE_PATH_TAG}>${worktreePath}</${WORKTREE_PATH_TAG}>${worktreeBranch ? `<${WORKTREE_BRANCH_TAG}>${worktreeBranch}</${WORKTREE_BRANCH_TAG}>` : ''}</${WORKTREE_TAG}>`
    : ''

  const message = `<${TASK_NOTIFICATION_TAG}>
<${TASK_ID_TAG}>${taskId}</${TASK_ID_TAG}>${toolUseIdLine}
<${OUTPUT_FILE_TAG}>${outputPath}</${OUTPUT_FILE_TAG}>
<${STATUS_TAG}>${status}</${STATUS_TAG}>
<${SUMMARY_TAG}>${escapeXml(summary)}</${SUMMARY_TAG}>${resultSection}${usageSection}${worktreeSection}
</${TASK_NOTIFICATION_TAG}>`

  enqueuePendingNotification({
    value: message,
    mode: 'task-notification',
    priority: 'next',
  })
}

/**
 * LocalAgentTask - Handles background agent execution.
 *
 * Replaces the AsyncAgent implementation from src/tools/AgentTool/asyncAgentUtils.ts
 * with a unified Task interface.
 */
export const LocalAgentTask: Task = {
  name: 'LocalAgentTask',
  type: 'local_agent',

  async kill(taskId, taskRegistry) {
    killAsyncAgent(taskId, taskRegistry)
  },
}

/**
 * Kill an agent task. No-op if already killed/completed.
 */
export function killAsyncAgent(
  taskId: string,
  taskRegistry: TaskRegistry,
): void {
  let killed = false
  taskRegistry.update<LocalAgentTaskState>(taskId, task => {
    if (task.status !== 'running') {
      return task
    }
    killed = true
    task.abortController?.abort()
    return {
      ...task,
      status: 'killed',
      endTime: Date.now(),
      evictAfter: getEvictAfter(task, { park: false }),
      abortController: undefined,
      selectedAgent: undefined,
    }
  })
  if (killed) {
    void evictTaskOutput(taskId)
  }
}

/**
 * Kill all running agent tasks.
 * Used by ESC cancellation in coordinator mode to stop all subagents.
 */
export function killAllRunningAgentTasks(
  tasks: Record<string, TaskState>,
  taskRegistry: TaskRegistry,
): void {
  for (const [taskId, task] of Object.entries(tasks)) {
    if (task.type === 'local_agent' && task.status === 'running') {
      killAsyncAgent(taskId, taskRegistry)
    }
  }
}

/**
 * Mark a task as notified without enqueueing a notification.
 * Used by chat:killAgents bulk kill to suppress per-agent async notifications
 * when a single aggregate message is sent instead.
 */
export function markAgentsNotified(
  taskId: string,
  taskRegistry: TaskRegistry,
): void {
  taskRegistry.update<LocalAgentTaskState>(taskId, task => {
    if (task.notified) {
      return task
    }
    return {
      ...task,
      notified: true,
    }
  })
}

/**
 * Update progress for an agent task.
 * Preserves the existing summary field so that background summarization
 * results are not clobbered by progress updates from assistant messages.
 */
export function updateAgentProgress(
  taskId: string,
  progress: AgentProgress,
  taskRegistry: TaskRegistry,
): void {
  taskRegistry.update<LocalAgentTaskState>(taskId, task => {
    if (task.status !== 'running') {
      return task
    }

    const existingSummary = task.progress?.summary
    return {
      ...task,
      progress: existingSummary
        ? { ...progress, summary: existingSummary }
        : progress,
    }
  })
}

/**
 * Update the background summary for an agent task.
 * Called by the periodic summarization service to store a 1-2 sentence progress summary.
 */
export function updateAgentSummary(
  taskId: string,
  summary: string,
  taskRegistry: TaskRegistry,
): void {
  let captured: {
    tokenCount: number
    toolUseCount: number
    startTime: number
    toolUseId: string | undefined
    agentType: string
  } | null = null

  taskRegistry.update<LocalAgentTaskState>(taskId, task => {
    if (task.status !== 'running') {
      return task
    }

    captured = {
      tokenCount: task.progress?.tokenCount ?? 0,
      toolUseCount: task.progress?.toolUseCount ?? 0,
      startTime: task.startTime,
      toolUseId: task.toolUseId,
      agentType: task.agentType,
    }

    return {
      ...task,
      progress: {
        ...task.progress,
        toolUseCount: task.progress?.toolUseCount ?? 0,
        tokenCount: task.progress?.tokenCount ?? 0,
        summary,
      },
    }
  })

  // Emit summary to SDK consumers (e.g. VS Code subagent panel). No-op in TUI.
  // Gate on the SDK option so coordinator-mode sessions without the flag don't
  // leak summary events to consumers who didn't opt in.
  if (captured && getSdkAgentProgressSummariesEnabled()) {
    const { tokenCount, toolUseCount, startTime, toolUseId, agentType } =
      captured
    emitTaskProgress({
      taskId,
      toolUseId,
      description: summary,
      subagentType: agentType,
      startTime,
      totalTokens: tokenCount,
      toolUses: toolUseCount,
      summary,
    })
  }
}

/**
 * Complete an agent task with result.
 */
export function completeAgentTask(
  result: AgentToolResult,
  taskRegistry: TaskRegistry,
): void {
  const taskId = result.agentId
  let completed = false
  taskRegistry.update<LocalAgentTaskState>(taskId, task => {
    if (task.status !== 'running') {
      return task
    }

    completed = true
    return {
      ...task,
      status: 'completed',
      result,
      endTime: Date.now(),
      evictAfter: getEvictAfter(task, { park: true }),
      abortController: undefined,
      selectedAgent: undefined,
    }
  })
  void evictTaskOutput(taskId)
  if (completed) logFeatureOk('task_local_agent')
  // Note: Notification is sent by AgentTool via enqueueAgentNotification
}

/**
 * Fail an agent task with error.
 */
export function failAgentTask(
  taskId: string,
  error: string,
  taskRegistry: TaskRegistry,
): void {
  let failed = false
  taskRegistry.update<LocalAgentTaskState>(taskId, task => {
    if (task.status !== 'running') {
      return task
    }

    failed = true
    return {
      ...task,
      status: 'failed',
      error,
      endTime: Date.now(),
      evictAfter: getEvictAfter(task, { park: false }),
      abortController: undefined,
      selectedAgent: undefined,
    }
  })
  void evictTaskOutput(taskId)
  if (failed) logFeatureBad('task_local_agent', 'task_local_agent_failed')
  // Note: Notification is sent by AgentTool via enqueueAgentNotification
}

/**
 * Register an agent task.
 * Called by AgentTool to create a new background agent.
 *
 * @param parentAbortController - Optional parent abort controller. If provided,
 *   the agent's abort controller will be a child that auto-aborts when parent aborts.
 *   This ensures subagents are aborted when their parent (e.g., in-process teammate) aborts.
 */
export function registerAsyncAgent({
  agentId,
  description,
  prompt,
  selectedAgent,
  taskRegistry,
  parentAbortController,
  toolUseId,
  cwd,
}: {
  agentId: string
  description: string
  prompt: string
  selectedAgent: AgentDefinition
  taskRegistry: TaskRegistry
  parentAbortController?: AbortController
  toolUseId?: string
  cwd?: string
}): LocalAgentTaskState {
  void initTaskOutputAsSymlink(
    agentId,
    getAgentTranscriptPath(asAgentId(agentId)),
  )

  // Create abort controller - if parent provided, create child that auto-aborts with parent
  const abortController = parentAbortController
    ? createChildAbortController(parentAbortController)
    : createAbortController()

  const taskState: LocalAgentTaskState = {
    ...createTaskStateBase(agentId, 'local_agent', description, toolUseId),
    type: 'local_agent',
    status: 'running',
    agentId,
    prompt,
    cwd,
    selectedAgent,
    agentType: selectedAgent.agentType ?? 'general-purpose',
    abortController,
    retrieved: false,
    lastReportedToolCount: 0,
    lastReportedTokenCount: 0,
    isBackgrounded: true, // registerAsyncAgent immediately backgrounds
    pendingMessages: [],
    retain: false,
    diskLoaded: false,
    keepaliveReasons: new Set(),
  }

  // Register task in AppState
  taskRegistry.register(taskState)

  return taskState
}

// Map of taskId -> resolve function for background signals
// When backgroundAgentTask is called, it resolves the corresponding promise
const backgroundSignalResolvers = new Map<string, () => void>()

/**
 * Register a foreground agent task that could be backgrounded later.
 * Called when an agent has been running long enough to show the BackgroundHint.
 * @returns object with taskId and backgroundSignal promise
 */
export function registerAgentForeground({
  agentId,
  description,
  prompt,
  selectedAgent,
  taskRegistry,
  autoBackgroundMs,
  toolUseId,
  cwd,
}: {
  agentId: string
  description: string
  prompt: string
  selectedAgent: AgentDefinition
  taskRegistry: TaskRegistry
  autoBackgroundMs?: number
  toolUseId?: string
  cwd?: string
}): {
  taskId: string
  backgroundSignal: Promise<void>
  cancelAutoBackground?: () => void
} {
  void initTaskOutputAsSymlink(
    agentId,
    getAgentTranscriptPath(asAgentId(agentId)),
  )

  const abortController = createAbortController()

  const taskState: LocalAgentTaskState = {
    ...createTaskStateBase(agentId, 'local_agent', description, toolUseId),
    type: 'local_agent',
    status: 'running',
    agentId,
    prompt,
    cwd,
    selectedAgent,
    agentType: selectedAgent.agentType ?? 'general-purpose',
    abortController,
    retrieved: false,
    lastReportedToolCount: 0,
    lastReportedTokenCount: 0,
    isBackgrounded: false, // Not yet backgrounded - running in foreground
    pendingMessages: [],
    retain: false,
    diskLoaded: false,
    keepaliveReasons: new Set(),
  }

  // Create background signal promise
  let resolveBackgroundSignal: () => void
  const backgroundSignal = new Promise<void>(resolve => {
    resolveBackgroundSignal = resolve
  })
  backgroundSignalResolvers.set(agentId, resolveBackgroundSignal!)

  taskRegistry.register(taskState)

  // Auto-background after timeout if configured
  let cancelAutoBackground: (() => void) | undefined
  if (autoBackgroundMs !== undefined && autoBackgroundMs > 0) {
    const timer = setTimeout(
      (taskRegistry, agentId) => {
        // Mark task as backgrounded and resolve the signal
        taskRegistry.update<LocalAgentTaskState>(agentId, prevTask => {
          if (prevTask.isBackgrounded) {
            return prevTask
          }
          return { ...prevTask, isBackgrounded: true }
        })
        const resolver = backgroundSignalResolvers.get(agentId)
        if (resolver) {
          resolver()
          backgroundSignalResolvers.delete(agentId)
        }
      },
      autoBackgroundMs,
      taskRegistry,
      agentId,
    )
    cancelAutoBackground = () => clearTimeout(timer)
  }

  return { taskId: agentId, backgroundSignal, cancelAutoBackground }
}

/**
 * Background a specific foreground agent task.
 * @returns true if backgrounded successfully, false otherwise
 */
export function backgroundAgentTask(
  taskId: string,
  taskRegistry: TaskRegistry,
): boolean {
  const task = taskRegistry.get(taskId)
  if (!isLocalAgentTask(task) || task.isBackgrounded) {
    return false
  }

  // Update state to mark as backgrounded
  taskRegistry.update<LocalAgentTaskState>(taskId, prevTask => ({
    ...prevTask,
    isBackgrounded: true,
  }))

  // Resolve the background signal to interrupt the agent loop
  const resolver = backgroundSignalResolvers.get(taskId)
  if (resolver) {
    resolver()
    backgroundSignalResolvers.delete(taskId)
  }

  return true
}

/**
 * Unregister a foreground agent task when the agent completes without being backgrounded.
 */
export function unregisterAgentForeground(
  taskId: string,
  taskRegistry: TaskRegistry,
): void {
  // Clean up the background signal resolver
  backgroundSignalResolvers.delete(taskId)

  const task = taskRegistry.get(taskId)
  // Only remove if it's a foreground task (not backgrounded)
  if (!isLocalAgentTask(task) || task.isBackgrounded) {
    return
  }

  taskRegistry.remove(taskId)
}
