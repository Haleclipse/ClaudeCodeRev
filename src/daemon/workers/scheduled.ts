// The `scheduled` daemon worker and its section of daemon.json.

import { readFile } from 'fs/promises'
import { join } from 'path'
import { z } from 'zod/v4'
import { withFeatureHealth } from '../../services/analytics/featureHealth.js'
import { atomicWriteFile } from '../../utils/atomicWrite.js'
import { parseCronExpression } from '../../utils/cron.js'
import {
  DEFAULT_CRON_JITTER_CONFIG,
  jitteredNextCronRunMs,
} from '../../utils/cronTasks.js'
import { getClaudeConfigHomeDir } from '../../utils/envUtils.js'
import {
  getCurrentProcessStartToken,
  isSameProcessStart,
} from '../../utils/genericProcessUtils.js'
import { safeParseJSON } from '../../utils/json.js'
import { lazySchema } from '../../utils/lazySchema.js'
import { jsonStringify } from '../../utils/slowOperations.js'
import { WORKLOAD_CRON } from '../../utils/workloadContext.js'
import { readDaemonJson, writeDaemonJson } from '../daemonJson.js'
import type { DaemonWorkerRun } from '../workerRegistry.js'

/** What `daemon.scheduled.status.json` records about each task. */
export type ScheduledTaskStatus = { running: boolean; lastFiredAt?: number }

/** How often due tasks are looked for. */
const CHECK_INTERVAL_MS = 1000

/** Upper bound of `runTimeoutMinutes`: seven days. */
export const MAX_RUN_TIMEOUT_MINUTES = 10080

export const SCHEDULED_PERMISSION_MODES = [
  'dontAsk',
  'auto',
  'default',
  'acceptEdits',
  'plan',
  'bypassPermissions',
] as const

export const scheduledTaskSchema = lazySchema(() =>
  z
    .object({
      id: z.string().min(1),
      cron: z.string().refine(cron => parseCronExpression(cron) !== null, {
        message: 'invalid 5-field cron expression',
      }),
      prompt: z.string().min(1),
      directory: z.string().min(1),
      enabled: z.boolean().default(true),
      permissionMode: z.enum(SCHEDULED_PERMISSION_MODES).default('dontAsk'),
      model: z.string().optional(),
      runTimeoutMinutes: z
        .number()
        .positive()
        .max(MAX_RUN_TIMEOUT_MINUTES)
        .default(30),
      maxQueued: z.number().int().positive().default(1),
    })
    .strict(),
)

export type ScheduledTask = z.infer<ReturnType<typeof scheduledTaskSchema>>

export const scheduledSectionSchema = lazySchema(() =>
  z
    .object({
      tasks: z
        .array(scheduledTaskSchema())
        .default([])
        .refine(
          tasks => new Set(tasks.map(task => task.id)).size === tasks.length,
          { message: 'task ids must be unique' },
        ),
      maxConcurrent: z.number().int().positive().default(1),
    })
    .strict(),
)

function getScheduledStatusPath(): string {
  return join(getClaudeConfigHomeDir(), 'daemon.scheduled.status.json')
}

async function writeScheduledStatus(
  tasks: Record<string, ScheduledTaskStatus>,
): Promise<void> {
  const status = {
    workerPid: process.pid,
    workerProcStart: getCurrentProcessStartToken(),
    writtenAt: Date.now(),
    tasks,
  }
  try {
    await atomicWriteFile(getScheduledStatusPath(), jsonStringify(status))
  } catch {}
}

/** The status file of a running scheduled worker, or null. */
export async function readScheduledWorkerStatus(): Promise<{
  workerPid: number
  writtenAt: number
  tasks: Record<string, ScheduledTaskStatus>
} | null> {
  let raw: string
  try {
    raw = await readFile(getScheduledStatusPath(), 'utf8')
  } catch {
    return null
  }
  const parsed = safeParseJSON(raw, false)
  if (!parsed || typeof parsed !== 'object') return null
  const status = parsed as Record<string, unknown>
  if (
    typeof status.workerPid !== 'number' ||
    typeof status.tasks !== 'object' ||
    status.tasks === null
  ) {
    return null
  }
  try {
    process.kill(status.workerPid, 0)
  } catch {
    return null
  }
  if (
    !(await isSameProcessStart(
      status.workerPid,
      status.workerProcStart as string | undefined,
    ))
  ) {
    return null
  }
  return parsed as any
}

/**
 * The `scheduled` section, whether written as an object or as an array whose
 * first entry holds it.
 */
function getScheduledSection(config: Record<string, any>) {
  const scheduled = config.scheduled
  let section: Record<string, any> = {}
  if (
    Array.isArray(scheduled) &&
    scheduled.length > 0 &&
    typeof scheduled[0] === 'object'
  ) {
    section = scheduled[0] ?? {}
  } else if (
    scheduled &&
    typeof scheduled === 'object' &&
    !Array.isArray(scheduled)
  ) {
    section = scheduled
  }
  const tasks: any[] = Array.isArray(section.tasks) ? section.tasks : []
  return { ...section, tasks }
}

function setScheduledSection(
  config: Record<string, any>,
  section: Record<string, any>,
): void {
  const scheduled = config.scheduled
  if (Array.isArray(scheduled)) {
    const entries = scheduled.slice()
    entries[0] = section
    config.scheduled = entries
  } else {
    config.scheduled = section
  }
}

/** Add a task, replacing the one with the same id. */
export async function upsertScheduledTask(
  task: ScheduledTask,
  configPath?: string,
): Promise<void> {
  return withFeatureHealth('daemon_scheduled_add', async () => {
    scheduledTaskSchema().parse(task)
    await writeDaemonJson(config => {
      const section = getScheduledSection(config)
      const tasks = section.tasks.filter(
        other => !(other && typeof other === 'object' && other.id === task.id),
      )
      tasks.push(task)
      setScheduledSection(config, { ...section, tasks })
    }, configPath)
  })
}

/** Delete a task; false when there is none with this id. */
export async function removeScheduledTask(
  id: string,
  configPath?: string,
): Promise<boolean> {
  return withFeatureHealth('daemon_scheduled_remove', async () => {
    let removed = false
    await writeDaemonJson(config => {
      if (!('scheduled' in config)) return false
      const section = getScheduledSection(config)
      const tasks = section.tasks.filter(
        other => !(other && typeof other === 'object' && other.id === id),
      )
      if (tasks.length === section.tasks.length) return false
      if (tasks.length === 0) {
        const scheduled = config.scheduled
        if (Array.isArray(scheduled) && scheduled.length > 1) {
          config.scheduled = scheduled.slice(1)
        } else {
          delete config.scheduled
        }
      } else {
        setScheduledSection(config, { ...section, tasks })
      }
      removed = true
    }, configPath)
    return removed
  })
}

/** The tasks that pass the schema. */
export async function listScheduledTasks(
  configPath?: string,
): Promise<ScheduledTask[]> {
  const config = await readDaemonJson(configPath)
  if (!('scheduled' in config)) return []
  const section = getScheduledSection(config)
  const tasks: ScheduledTask[] = []
  for (const entry of section.tasks) {
    const parsed = scheduledTaskSchema().safeParse(entry)
    if (parsed.success) tasks.push(parsed.data)
  }
  return tasks
}

/** Run the scheduled tasks of daemon.json through the Agent SDK. */
export const runScheduledWorker: DaemonWorkerRun = async (
  config,
  signal,
  log,
  auth,
) => {
  const { tasks, maxConcurrent } = scheduledSectionSchema().parse(config)
  const { enableConfigs } = await import('../../utils/config.js')
  enableConfigs()
  const { initializeErrorLogSink } = await import('../../utils/errorLogSink.js')
  const { initializeAnalyticsSink } = await import(
    '../../services/analytics/sink.js'
  )
  initializeErrorLogSink()
  initializeAnalyticsSink()
  if (!auth.getAccessToken()) {
    log('scheduled worker: not authed — run `claude auth login`')
    process.exit(1)
  }
  const { query } = await import('../../entrypoints/agentSdk.js')
  log(
    `scheduled worker started tasks=${tasks.length} maxConcurrent=${maxConcurrent}`,
  )
  if (tasks.length === 0) {
    // Stay alive until told to stop
    const keepAlive = setInterval(() => {}, 60000)
    await new Promise<void>(resolve => {
      if (signal.aborted) {
        resolve()
        return
      }
      signal.addEventListener('abort', () => resolve(), { once: true })
    })
    clearInterval(keepAlive)
    return
  }

  const queue: { task: ScheduledTask }[] = []
  const controllers = new Set<AbortController>()
  let wake: (() => void) | null = null

  function enqueueTask(task: ScheduledTask) {
    const queued = queue.reduce(
      (count, item) => (item.task.id === task.id ? count + 1 : count),
      0,
    )
    if (queued >= task.maxQueued) {
      log(`task=${task.id} dropped (queue full: ${queued}/${task.maxQueued})`)
      return
    }
    queue.push({ task })
    wake?.()
    wake = null
  }

  const lastFiredAt = new Map<string, number>()
  const running = new Set<string>()
  const startedAt = Date.now()

  function publishStatus() {
    const status: Record<string, ScheduledTaskStatus> = {}
    for (const task of tasks) {
      const firedAt = lastFiredAt.get(task.id)
      status[task.id] = {
        running: running.has(task.id),
        ...(firedAt !== undefined && { lastFiredAt: firedAt }),
      }
    }
    void writeScheduledStatus(status)
  }
  publishStatus()

  function nextRunAt(task: ScheduledTask) {
    const anchor = lastFiredAt.get(task.id) ?? startedAt
    return jitteredNextCronRunMs(
      task.cron,
      anchor,
      task.id,
      DEFAULT_CRON_JITTER_CONFIG,
    )
  }

  const timer = setInterval(
    (
      allTasks: ScheduledTask[],
      dueAt: typeof nextRunAt,
      firedAt: Map<string, number>,
      fire: typeof enqueueTask,
    ) => {
      const now = Date.now()
      for (const task of allTasks) {
        if (!task.enabled) continue
        const due = dueAt(task)
        if (due === null) continue
        if (due <= now) {
          firedAt.set(task.id, now)
          fire(task)
        }
      }
    },
    CHECK_INTERVAL_MS,
    tasks,
    nextRunAt,
    lastFiredAt,
    enqueueTask,
  )
  signal.addEventListener('abort', () => {
    clearInterval(timer)
    for (const controller of controllers) controller.abort()
    wake?.()
    wake = null
  })

  const inFlight = new Set<Promise<void>>()

  async function runTask(item: { task: ScheduledTask }) {
    const { task } = item
    const controller = new AbortController()
    controllers.add(controller)
    running.add(task.id)
    publishStatus()
    const timeout = setTimeout(
      (abort: AbortController) => abort.abort(),
      Math.min(task.runTimeoutMinutes, MAX_RUN_TIMEOUT_MINUTES) * 60000,
      controller,
    )
    log(`task=${task.id} start cron='${task.cron}' dir='${task.directory}'`)
    try {
      const messages = query({
        prompt: task.prompt,
        options: {
          cwd: task.directory,
          permissionMode: task.permissionMode,
          ...(task.permissionMode === 'bypassPermissions' && {
            allowDangerouslySkipPermissions: true,
          }),
          ...(task.model && { model: task.model }),
          systemPrompt: { type: 'preset', preset: 'claude_code' },
          settingSources: ['user', 'project', 'local'],
          pathToClaudeCodeExecutable: process.execPath,
          abortController: controller,
          stderr: (data: string) => log(`[${task.id}] ${data.trimEnd()}`),
          workload: WORKLOAD_CRON,
        },
      })
      for await (const message of messages) {
        if (message.type === 'result') {
          log(
            `task=${task.id} result subtype=${message.subtype} duration=${message.duration_ms}ms cost=$${message.total_cost_usd.toFixed(4)}`,
          )
        }
      }
    } catch (error) {
      log(`task=${task.id} threw: ${error}`)
    } finally {
      clearTimeout(timeout)
      controllers.delete(controller)
      running.delete(task.id)
      publishStatus()
    }
  }

  while (!signal.aborted) {
    while (inFlight.size < maxConcurrent && queue.length > 0 && !signal.aborted) {
      const item = queue.shift()!
      const run = runTask(item).finally(() => {
        inFlight.delete(run)
        wake?.()
        wake = null
      })
      inFlight.add(run)
    }
    if (signal.aborted) break
    if (queue.length === 0 || inFlight.size >= maxConcurrent) {
      await new Promise<void>(resolve => {
        wake = resolve
      })
    }
  }
  await Promise.allSettled(Array.from(inFlight))
}
