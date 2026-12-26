import { getIsNonInteractiveSession } from '../../bootstrap/state.js'
import {
  logFeatureBad,
  logFeatureOk,
  logFeatureSad,
} from '../../services/analytics/featureHealth.js'
import { expandEnvVarsInString } from '../../services/mcp/envExpansion.js'
import type { TaskContext } from '../../Task.js'
import { spawnShellTask } from '../../tasks/LocalShellTask/LocalShellTask.js'
import {
  createLineBatcher,
  createTokenBucket,
  EVENT_BUCKET_CAPACITY,
  EVENT_REFILL_INTERVAL_MS,
  enqueueMonitorEvent,
  type TokenBucket,
} from '../../tools/MonitorTool/monitorEvents.js'
import { isMonitorToolEnabled } from '../../tools/MonitorTool/prompt.js'
import type { LoadedPlugin } from '../../types/plugin.js'
import { logForDebugging } from '../debug.js'
import { shouldDisableAllHooksIncludingManaged } from '../hooks/hooksConfigSnapshot.js'
import { shouldSkipHookDueToTrust } from '../hooks.js'
import { exec } from '../Shell.js'
import { getDefaultShell } from '../shell/shellToolUtils.js'
import {
  getPluginStorageId,
  loadPluginOptions,
  substitutePluginVariables,
  substituteUserConfigVariables,
} from './pluginOptionsStorage.js'
import type { PluginMonitor } from './schemas.js'

/**
 * Plugin monitors: persistent background commands declared in a plugin's
 * manifest (`monitors`). Each one runs as a background task in the default
 * shell (kind "monitor"); its stdout lines are delivered to the model as
 * monitor events.
 */

export type ResolvedPluginMonitor = {
  name: string
  command: string
  description: string
  when: PluginMonitor['when']
  pluginName: string
  pluginRoot: string
}

// Substitute ${CLAUDE_PLUGIN_ROOT} / ${CLAUDE_PLUGIN_DATA}, ${user_config.*}
// (when the manifest declares userConfig) and ${ENV_VAR} in the command.
function resolvePluginMonitor(
  monitor: PluginMonitor,
  plugin: LoadedPlugin,
): ResolvedPluginMonitor {
  const options = plugin.manifest.userConfig
    ? loadPluginOptions(getPluginStorageId(plugin))
    : undefined
  const substitute = (value: string): string => {
    let out = substitutePluginVariables(value, plugin)
    if (options) out = substituteUserConfigVariables(out, options)
    return expandEnvVarsInString(out).expanded
  }
  return {
    name: monitor.name,
    command: substitute(monitor.command),
    description: monitor.description,
    when: monitor.when,
    pluginName: plugin.name,
    pluginRoot: plugin.path,
  }
}

function collectPluginMonitors(
  plugins: LoadedPlugin[],
): ResolvedPluginMonitor[] {
  const monitors: ResolvedPluginMonitor[] = []
  let resolveFailed = false
  for (const plugin of plugins) {
    const declared = plugin.monitors
    if (!declared) continue
    for (const monitor of declared) {
      try {
        monitors.push(resolvePluginMonitor(monitor, plugin))
      } catch (error) {
        resolveFailed = true
        logForDebugging(
          `plugin ${plugin.name}: failed to resolve monitor "${monitor.name}": ${error}`,
          { level: 'error' },
        )
      }
    }
  }
  if (resolveFailed) {
    logFeatureBad(
      'plugin_load_monitors',
      'plugin_load_monitors_resolve_failed',
    )
  } else {
    logFeatureOk('plugin_load_monitors')
  }
  return monitors
}

/**
 * Delivers a monitor's output batches as monitor events, rate-limited by a
 * token bucket. Batches dropped for lack of a token are counted and reported
 * in one notice before the next delivered batch, or on exit.
 */
function createPluginMonitorEventSink(
  monitor: ResolvedPluginMonitor,
  taskRef: { id?: string },
  enqueue = enqueueMonitorEvent,
  bucket: TokenBucket = createTokenBucket(
    EVENT_BUCKET_CAPACITY,
    EVENT_REFILL_INTERVAL_MS,
  ),
): { onBatch: (batch: string) => void; onExit: () => void } {
  let suppressed = 0
  function flushSuppressed(): void {
    if (suppressed === 0) return
    enqueue(
      monitor.description,
      `[plugin monitor "${monitor.name}" suppressed ${suppressed} events — output rate exceeded]`,
      taskRef.id,
    )
    suppressed = 0
  }
  return {
    onBatch: batch => {
      if (!bucket.tryConsume()) {
        suppressed++
        return
      }
      flushSuppressed()
      enqueue(monitor.description, batch, taskRef.id)
    },
    onExit: flushSuppressed,
  }
}

/**
 * Start one monitor as a background shell task. Returns its task ID, or
 * undefined when hooks are disabled or the workspace isn't trusted.
 */
async function spawnPluginMonitor(
  monitor: ResolvedPluginMonitor,
  context: TaskContext,
): Promise<string | undefined> {
  if (shouldDisableAllHooksIncludingManaged()) return undefined
  if (shouldSkipHookDueToTrust()) {
    logForDebugging(
      `Skipping plugin monitor ${monitor.pluginName}:${monitor.name} - workspace trust not accepted`,
    )
    return undefined
  }
  const taskRef: { id?: string } = {}
  const sink = createPluginMonitorEventSink(monitor, taskRef)
  const batcher = createLineBatcher(sink.onBatch)
  const shellCommand = await exec(
    monitor.command,
    context.abortController.signal,
    getDefaultShell(),
    {
      preventCwdChanges: true,
      shouldUseSandbox: false,
      onStdout: batcher.onData,
    },
  )
  taskRef.id = shellCommand.taskOutput.taskId
  await spawnShellTask(
    {
      command: monitor.command,
      description: monitor.description,
      shellCommand,
      toolUseId: undefined,
      agentId: undefined,
      kind: 'monitor',
    },
    context,
  )
  void shellCommand.result.then(() => {
    batcher.flush(true)
    sink.onExit()
  })
  return taskRef.id
}

/**
 * Arm the plugins' monitors that pass `filter` (by `when`). Only when the
 * Monitor tool is enabled and the session is interactive. Each monitor is
 * armed at most once per "<plugin>:<name>"; a spawn that returns undefined
 * or throws is removed from the armed set so it can be retried.
 */
export async function armPluginMonitors(
  plugins: LoadedPlugin[],
  filter: (monitor: ResolvedPluginMonitor) => boolean,
  context: TaskContext,
  spawn = spawnPluginMonitor,
  armed: Set<string> = armedPluginMonitors,
): Promise<void> {
  if (!isMonitorToolEnabled()) return
  if (getIsNonInteractiveSession()) return
  let armFailed = false
  for (const monitor of collectPluginMonitors(plugins)) {
    if (!filter(monitor)) continue
    const key = `${monitor.pluginName}:${monitor.name}`
    if (armed.has(key)) continue
    armed.add(key)
    try {
      if ((await spawn(monitor, context)) === undefined) armed.delete(key)
    } catch (error) {
      armed.delete(key)
      armFailed = true
      logForDebugging(`plugin monitor ${key}: failed to arm: ${error}`, {
        level: 'error',
      })
    }
  }
  if (armFailed) {
    logFeatureSad('plugin_arm_monitor', 'plugin_arm_monitor_failed')
  } else {
    logFeatureOk('plugin_arm_monitor')
  }
}

const armedPluginMonitors = new Set<string>()
