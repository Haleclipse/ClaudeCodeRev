/**
 * Client side of long-running MCP tasks: polls a task to a terminal state,
 * queues a task notification for the model, and picks up unfinished tasks when
 * a session is resumed.
 */
import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import {
  CallToolResultSchema,
  TaskStatusNotificationSchema,
} from '@modelcontextprotocol/sdk/types.js'
import {
  STATUS_TAG,
  SUMMARY_TAG,
  TASK_ID_TAG,
  TASK_NOTIFICATION_TAG,
} from '../../constants/xml.js'
import { createTaskStateBase, type TaskStateBase } from '../../Task.js'
import { logForDebugging } from '../../utils/debug.js'
import { logError } from '../../utils/log.js'
import {
  listMcpTaskMetadata,
  type McpTaskMetadata,
  removeMcpTaskMetadata,
  writeMcpTaskMetadata,
} from '../../utils/mcpTaskMetadata.js'
import { truncateMcpContentIfNeeded } from '../../utils/mcpValidation.js'
import { enqueuePendingNotification } from '../../utils/messageQueueManager.js'
import { sleep } from '../../utils/sleep.js'
import type { TaskRegistry } from '../../utils/task/framework.js'
import { escapeXml } from '../../utils/xml.js'
import { logFeatureBad, logFeatureOk } from '../analytics/featureHealth.js'
import { isMcpTasksEnabled } from './mcpTasksEnabled.js'
import type { MCPServerConnection } from './types.js'

export type McpTaskStatus =
  | 'working'
  | 'input_required'
  | 'completed'
  | 'failed'
  | 'cancelled'

export type McpTaskState = TaskStateBase & {
  type: 'mcp_task'
  serverName: string
  toolName: string
  mcpTaskId: string
  mcpStatus: McpTaskStatus
  statusMessage?: string
  pollIntervalMs?: number
}

type StatusHandler = (
  status: McpTaskStatus,
  statusMessage: string | undefined,
) => void

type PollMcpTaskOptions = {
  client: Client
  taskRegistry: TaskRegistry
  taskState: McpTaskState
  pollIntervalMs: number | undefined
}

type RestoreMcpTasksOptions = {
  taskRegistry: TaskRegistry
  getMcpClients: () => MCPServerConnection[]
}

const DEFAULT_POLL_INTERVAL_MS = 2000
const MIN_POLL_INTERVAL_MS = 100
const MAX_POLL_INTERVAL_MS = 60000
const MAX_POLL_FAILURES = 10
const RECONNECT_TIMEOUT_MS = 30000
const statusHandlers = new WeakMap<Client, Map<string, StatusHandler>>()

async function removeMetadata(taskId: string): Promise<void> {
  try {
    await removeMcpTaskMetadata(taskId)
  } catch (error) {
    logForDebugging(`removeMcpTaskMetadata failed: ${String(error)}`)
  }
}

function isTerminalMcpStatus(status: McpTaskStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled'
}

// One status notification handler per client, dispatching by MCP task id
function subscribeToTaskStatus(
  client: Client,
  mcpTaskId: string,
  onStatus: StatusHandler,
): () => void {
  let handlers = statusHandlers.get(client)
  if (!handlers) {
    handlers = new Map()
    statusHandlers.set(client, handlers)
    client.setNotificationHandler(
      TaskStatusNotificationSchema,
      notification => {
        statusHandlers
          .get(client)
          ?.get(notification.params.taskId)
          ?.(notification.params.status, notification.params.statusMessage)
      },
    )
  }
  handlers.set(mcpTaskId, onStatus)
  return () => {
    handlers.delete(mcpTaskId)
  }
}

function buildMcpTaskNotification(task: {
  registryId: string
  mcpTaskId: string
  serverName: string
  toolName: string
  status: McpTaskStatus
  resultText?: string
  statusMessage?: string
}): string {
  const shortId = task.mcpTaskId.slice(0, 8)
  const summary = `MCP task ${shortId} (${task.serverName}/${task.toolName}) ${task.status}.`
  const result =
    task.status === 'completed'
      ? (task.resultText ?? '')
      : task.status === 'failed'
        ? `Task failed: ${task.statusMessage ?? 'no detail'}`
        : 'Task was cancelled by the server.'
  return `<${TASK_NOTIFICATION_TAG}>
<${TASK_ID_TAG}>${task.registryId}</${TASK_ID_TAG}>
<${STATUS_TAG}>${task.status}</${STATUS_TAG}>
<${SUMMARY_TAG}>${escapeXml(summary)}</${SUMMARY_TAG}>
<result>
${escapeXml(result)}
</result>
</${TASK_NOTIFICATION_TAG}>`
}

// Polls in the background; failures are only logged
function runMcpTaskPolling(options: PollMcpTaskOptions): Promise<void> {
  return pollMcpTask(options).catch(error => logError(error))
}

async function pollMcpTask({
  client,
  taskRegistry,
  taskState,
  pollIntervalMs,
}: PollMcpTaskOptions): Promise<void> {
  const { id, mcpTaskId, serverName, toolName } = taskState
  let status = taskState.mcpStatus
  let statusMessage = taskState.statusMessage
  void writeMcpTaskMetadata(id, {
    taskId: id,
    serverName,
    toolName,
    mcpTaskId,
    pollIntervalMs,
    spawnedAt: taskState.startTime,
    toolUseId: taskState.toolUseId,
  }).catch(error =>
    logForDebugging(`writeMcpTaskMetadata ${id}: ${String(error)}`),
  )
  const applyStatus: StatusHandler = (next, message) => {
    if (next === status && message === statusMessage) return
    // A terminal status is never taken back
    if (isTerminalMcpStatus(status) && !isTerminalMcpStatus(next)) return
    status = next
    statusMessage = message
    taskRegistry.update<McpTaskState>(id, task => ({
      ...task,
      mcpStatus: next,
      statusMessage: message,
    }))
  }
  const unsubscribe = subscribeToTaskStatus(client, mcpTaskId, applyStatus)
  const interval = Math.min(
    Math.max(
      pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
      MIN_POLL_INTERVAL_MS,
    ),
    MAX_POLL_INTERVAL_MS,
  )
  let failures = 0
  let failureCode: string | undefined
  try {
    while (!isTerminalMcpStatus(status)) {
      if (status === 'input_required') {
        try {
          await client.experimental.tasks.getTaskResult(
            mcpTaskId,
            CallToolResultSchema,
          )
        } catch (error) {
          logForDebugging(
            `mcp task ${mcpTaskId} getTaskResult during input_required: ${error}`,
          )
        }
      }
      await sleep(interval)
      if (taskRegistry.get(id)?.status === 'killed') {
        void client.experimental.tasks
          .cancelTask(mcpTaskId)
          .catch(error =>
            logForDebugging(
              `mcp task ${mcpTaskId} cancel after kill: ${error}`,
            ),
          )
        void removeMetadata(id)
        return
      }
      try {
        const task = await client.experimental.tasks.getTask(mcpTaskId)
        failures = 0
        applyStatus(task.status, task.statusMessage)
      } catch (error) {
        failures++
        logForDebugging(`mcp task ${mcpTaskId} poll failed: ${error}`)
        if (failures >= MAX_POLL_FAILURES) {
          status = 'failed'
          statusMessage = `Task polling failed repeatedly: ${String(error)}`
          failureCode = 'poll_failed_repeatedly'
          break
        }
      }
    }
    let resultText: string | undefined
    if (status === 'completed') {
      try {
        const result = await client.experimental.tasks.getTaskResult(
          mcpTaskId,
          CallToolResultSchema,
        )
        const text = (result.content ?? [])
          .map(block =>
            block.type === 'text' ? block.text : `[${block.type}]`,
          )
          .join('\n')
        const truncated = await truncateMcpContentIfNeeded(text)
        resultText = typeof truncated === 'string' ? truncated : text
      } catch (error) {
        status = 'failed'
        statusMessage = `Failed to fetch task result: ${String(error)}`
        failureCode = 'result_fetch_failed'
      }
    }
    if (taskRegistry.get(id)?.status === 'killed') {
      void client.experimental.tasks
        .cancelTask(mcpTaskId)
        .catch(error =>
          logForDebugging(`mcp task ${mcpTaskId} cancel after kill: ${error}`),
        )
      void removeMetadata(id)
      return
    }
    if (status === 'completed') {
      logFeatureOk('mcp_task_complete')
    } else if (status === 'cancelled') {
      logFeatureBad('mcp_task_complete', 'cancelled_by_server')
    } else {
      logFeatureBad('mcp_task_complete', failureCode ?? 'failed')
    }
    taskRegistry.update<McpTaskState>(id, task => ({
      ...task,
      status: status === 'completed' ? 'completed' : 'failed',
      mcpStatus: status,
      statusMessage,
      endTime: Date.now(),
      notified: true,
    }))
    void removeMetadata(id)
    enqueuePendingNotification({
      value: buildMcpTaskNotification({
        registryId: id,
        mcpTaskId,
        serverName,
        toolName,
        status,
        resultText,
        statusMessage,
      }),
      mode: 'task-notification',
      priority: 'next',
    })
  } finally {
    unsubscribe()
  }
}

/**
 * Re-register the MCP tasks of a resumed session and go on polling them once
 * their servers are connected.
 */
export async function restoreMcpTasks(
  options: RestoreMcpTasksOptions,
): Promise<void> {
  if (!isMcpTasksEnabled()) return
  let metadata: McpTaskMetadata[]
  try {
    metadata = await listMcpTaskMetadata()
  } catch (error) {
    logFeatureBad('mcp_task_restore', 'list_failed')
    logForDebugging(`restoreMcpTasks list failed: ${String(error)}`)
    return
  }
  for (const meta of metadata) {
    void resumeMcpTask(meta, options).catch(error =>
      logForDebugging(`restoreMcpTasks ${meta.taskId}: ${String(error)}`),
    )
  }
  logFeatureOk('mcp_task_restore')
}

async function resumeMcpTask(
  metadata: McpTaskMetadata,
  { taskRegistry, getMcpClients }: RestoreMcpTasksOptions,
): Promise<void> {
  const taskState: McpTaskState = {
    ...createTaskStateBase(
      metadata.taskId,
      'mcp_task',
      `${metadata.serverName}/${metadata.toolName}`,
      metadata.toolUseId,
    ),
    type: 'mcp_task',
    status: 'running',
    serverName: metadata.serverName,
    toolName: metadata.toolName,
    mcpTaskId: metadata.mcpTaskId,
    mcpStatus: 'working',
    statusMessage: 'reconnecting…',
    pollIntervalMs: metadata.pollIntervalMs,
    startTime: metadata.spawnedAt,
  }
  taskRegistry.register(taskState)

  const deadline = Date.now() + RECONNECT_TIMEOUT_MS
  let client: Client | undefined
  let failureReason: string | undefined
  while (Date.now() < deadline) {
    if (taskRegistry.get(metadata.taskId)?.status === 'killed') {
      void removeMetadata(metadata.taskId)
      return
    }
    const connection = getMcpClients().find(c => c.name === metadata.serverName)
    if (connection?.type === 'connected') {
      client = connection.client
      break
    }
    if (
      connection?.type === 'failed' ||
      connection?.type === 'disabled' ||
      connection?.type === 'needs-auth'
    ) {
      failureReason = `server '${metadata.serverName}' is ${connection.type}`
      break
    }
    await sleep(500)
  }

  if (!client) {
    failureReason ??= `server '${metadata.serverName}' did not connect within ${RECONNECT_TIMEOUT_MS / 1000}s`
    taskRegistry.update<McpTaskState>(metadata.taskId, task => ({
      ...task,
      status: 'failed',
      mcpStatus: 'failed',
      statusMessage: failureReason,
      endTime: Date.now(),
      notified: true,
    }))
    void removeMetadata(metadata.taskId)
    enqueuePendingNotification({
      value: buildMcpTaskNotification({
        registryId: metadata.taskId,
        mcpTaskId: metadata.mcpTaskId,
        serverName: metadata.serverName,
        toolName: metadata.toolName,
        status: 'failed',
        statusMessage: `Could not reconnect after resume: ${failureReason}`,
      }),
      mode: 'task-notification',
      priority: 'next',
    })
    return
  }

  void runMcpTaskPolling({
    client,
    taskRegistry,
    taskState,
    pollIntervalMs: metadata.pollIntervalMs,
  })
}
