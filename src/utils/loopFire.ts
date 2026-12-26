// /loop sentinel expansion. CronCreate and ScheduleWakeup tasks created by
// /loop carry one of four sentinels as their prompt; when the task fires,
// resolveLoopDefaultFire() turns the sentinel back into instructions:
//   - <<autonomous-loop>> / <<autonomous-loop-dynamic>>: the autonomous-loop
//     preamble on first delivery, a short tick afterwards.
//   - <<loop.md>> / <<loop.md-dynamic>>: the contents of loop.md, re-delivered
//     whenever they change, a short tick otherwise.
// Gated on tengu_kairos_loop_prompt; with the gate off the prompt passes
// through unchanged.
// The preamble has a persistent variant (CLAUDE_CODE_LOOP_PERSISTENT or
// tengu_kairos_loop_persistent).

import { readFileSync } from 'fs'
import { join } from 'path'
import { getProjectRoot } from '../bootstrap/state.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'
import { logEvent } from '../services/analytics/index.js'
import autonomousLoopMd from '../skills/bundled/loop/autonomous-loop.md'
import autonomousLoopPersistentMd from '../skills/bundled/loop/autonomous-loop-persistent.md'
import { MONITOR_TOOL_NAME } from '../tools/MonitorTool/prompt.js'
import {
  isAgentPushEnabled,
  PUSH_NOTIFICATION_TOOL_NAME,
} from '../tools/PushNotificationTool/prompt.js'
import {
  AUTONOMOUS_LOOP_DYNAMIC_SENTINEL,
  AUTONOMOUS_LOOP_SENTINEL,
  SCHEDULE_WAKEUP_TOOL_NAME,
} from '../tools/ScheduleWakeupTool/prompt.js'
import { TASK_LIST_TOOL_NAME } from '../tools/TaskListTool/constants.js'
import { TASK_STOP_TOOL_NAME } from '../tools/TaskStopTool/prompt.js'
import { getClaudeConfigHomeDir, isEnvTruthy } from './envUtils.js'
import { getErrnoCode, isFsInaccessible } from './errors.js'

export const AUTONOMOUS_LOOP_PREAMBLE: string = autonomousLoopMd

export function isLoopPersistentPreambleEnabled(): boolean {
  if (isEnvTruthy(process.env.CLAUDE_CODE_LOOP_PERSISTENT)) return true
  return getFeatureValue_CACHED_MAY_BE_STALE(
    'tengu_kairos_loop_persistent',
    false,
  )
}

export function getAutonomousLoopPreamble(): string {
  return isLoopPersistentPreambleEnabled()
    ? autonomousLoopPersistentMd
    : autonomousLoopMd
}

export function logAutonomousLoopActivation(): void {
  logEvent('tengu_kairos_loop_persistent_activated', {
    variant: isLoopPersistentPreambleEnabled(),
  })
}

// Suffix appended to every tick text. In persistent mode an idle streak is not
// a reason to end the loop, unless keepIdleStop is set (loop.md task ticks).
function getTickSuffix(keepIdleStop = false): string {
  if (!isAgentPushEnabled()) return ''
  const dropIdle = !keepIdleStop && isLoopPersistentPreambleEnabled()
  const reasons = dropIdle
      ? "newly blocked on a decision you won't make alone, you're ending the loop"
      : "newly blocked on a decision you won't make alone, third straight tick with nothing to do, you're ending the loop"
  return `

Use ${PUSH_NOTIFICATION_TOOL_NAME} when the loop can't move further without the user, or when something landed that they'd want to act on now: ${reasons}, or a major update arrived (CI went red, a review changes the plan). Progress you made yourself isn't a trigger — the transcript covers that. One ping per state, not per tick.`
}

function getAutonomousTick(): string {
  return `# Autonomous loop tick

Run the autonomous check using the loop instructions established earlier in this conversation. If you cannot find them, treat this as a no-op tick. The recurring cron will fire the next tick automatically — do not call ${SCHEDULE_WAKEUP_TOOL_NAME} from this tick.${getTickSuffix()}`
}

const DYNAMIC_MONITOR_HINT = `

If a ${MONITOR_TOOL_NAME} is armed (check ${TASK_LIST_TOOL_NAME}), keep \`delaySeconds\` at 1200–1800s — the ${MONITOR_TOOL_NAME} is the wake signal and this is only the fallback heartbeat. If you were woken by a \`<task-notification>\`, handle the event before rescheduling. To stop the loop, also ${TASK_STOP_TOOL_NAME} the monitor (use ${TASK_LIST_TOOL_NAME} to find its task ID if no longer in context).`

function getAutonomousTickDynamic(): string {
  return `# Autonomous loop tick (dynamic pacing)

Run the autonomous check using the loop instructions established earlier in this conversation. If you cannot find them, treat this as a no-op tick.

You scheduled this tick via the ${SCHEDULE_WAKEUP_TOOL_NAME} tool (not a recurring cron). To keep the loop alive, call ${SCHEDULE_WAKEUP_TOOL_NAME} again at the end of this turn with \`prompt\` set to the literal sentinel \`${AUTONOMOUS_LOOP_DYNAMIC_SENTINEL}\` — otherwise the loop ends after this tick.${DYNAMIC_MONITOR_HINT}${getTickSuffix()}`
}

// Whether the autonomous-loop preamble has been delivered, and the last long
// text (loop.md contents, or a marker for the preamble) delivered by
// resolveLoopFileFire.
// Reset by resetAutonomousLoopDelivered() after main-thread compaction.
let autonomousPreambleDelivered = false
let lastDeliveredLoopContent: string | null = null
// Stands for the preamble, whose text depends on the persistent setting
const AUTONOMOUS_PREAMBLE_MARKER = '__autonomous_preamble__'

export function isLoopDefaultPromptEnabled(): boolean {
  return getFeatureValue_CACHED_MAY_BE_STALE('tengu_kairos_loop_prompt', false)
}

export function isAutonomousLoopSentinel(prompt: string): boolean {
  return (
    prompt === AUTONOMOUS_LOOP_SENTINEL ||
    prompt === AUTONOMOUS_LOOP_DYNAMIC_SENTINEL
  )
}

export function resolveAutonomousLoopFire(prompt: string): string | null {
  if (!isAutonomousLoopSentinel(prompt)) return null
  if (!isLoopDefaultPromptEnabled()) return null
  logAutonomousLoopActivation()
  const tick =
    prompt === AUTONOMOUS_LOOP_DYNAMIC_SENTINEL
      ? getAutonomousTickDynamic()
      : getAutonomousTick()
  if (autonomousPreambleDelivered || lastDeliveredLoopContent !== null) {
    return tick
  }
  autonomousPreambleDelivered = true
  return `${getAutonomousLoopPreamble()}

---

${tick}`
}

export const LOOP_FILE_SENTINEL = '<<loop.md>>'
export const LOOP_FILE_DYNAMIC_SENTINEL = '<<loop.md-dynamic>>'

function getLoopFileTick(): string {
  return `# /loop tick — loop.md tasks

Work the tasks from the loop.md contents established earlier in this conversation. If you cannot find them, treat this as a no-op tick. The recurring cron will fire the next tick automatically — do not call ${SCHEDULE_WAKEUP_TOOL_NAME} from this tick.${getTickSuffix(true)}`
}

function getLoopFileTickDynamic(): string {
  return `# /loop tick — loop.md tasks (dynamic pacing)

Work the tasks from the loop.md contents established earlier in this conversation. If you cannot find them, treat this as a no-op tick.

You scheduled this tick via the ${SCHEDULE_WAKEUP_TOOL_NAME} tool (not a recurring cron). To keep the loop alive, call ${SCHEDULE_WAKEUP_TOOL_NAME} again at the end of this turn with \`prompt\` set to the literal sentinel \`${LOOP_FILE_DYNAMIC_SENTINEL}\` — otherwise the loop ends after this tick.${DYNAMIC_MONITOR_HINT}${getTickSuffix(true)}`
}

function getLoopFileAbsentTickDynamic(): string {
  return `# /loop tick — loop.md absent (dynamic pacing)

loop.md is not currently present. Run the autonomous check using the loop instructions established earlier in this conversation.

You scheduled this tick via the ${SCHEDULE_WAKEUP_TOOL_NAME} tool (not a recurring cron). To keep the loop alive — and to pick up loop.md if it is recreated — call ${SCHEDULE_WAKEUP_TOOL_NAME} again at the end of this turn with \`prompt\` set to the literal sentinel \`${LOOP_FILE_DYNAMIC_SENTINEL}\` — otherwise the loop ends after this tick.${DYNAMIC_MONITOR_HINT}${getTickSuffix()}`
}

const MAX_LOOP_FILE_CHARS = 25_000

function truncateLoopFile(content: string): string {
  if (content.length <= MAX_LOOP_FILE_CHARS) return content
  const cut = content.lastIndexOf('\n', MAX_LOOP_FILE_CHARS)
  return `${content.slice(0, cut > 0 ? cut : MAX_LOOP_FILE_CHARS)}

> WARNING: loop.md was truncated to ${MAX_LOOP_FILE_CHARS} bytes. Keep the task list concise.`
}

/**
 * Read loop.md from <project>/.claude/loop.md, then <config home>/loop.md.
 * The first file with non-blank contents wins. Missing or inaccessible
 * files and directories are skipped; other read errors propagate.
 */
export function readLoopFile(): { path: string; content: string } | null {
  const candidates = [
    join(getProjectRoot(), '.claude', 'loop.md'),
    join(getClaudeConfigHomeDir(), 'loop.md'),
  ]
  for (const path of candidates) {
    let raw: string
    try {
      // eslint-disable-next-line custom-rules/no-sync-fs -- called from the /loop skill and on cron fire
      raw = readFileSync(path, 'utf-8')
    } catch (e: unknown) {
      if (isFsInaccessible(e) || getErrnoCode(e) === 'EISDIR') continue
      throw e
    }
    const content = raw.trim()
    if (content.length === 0) continue
    return { path, content: truncateLoopFile(content) }
  }
  return null
}

export function isLoopFileSentinel(prompt: string): boolean {
  return prompt === LOOP_FILE_SENTINEL || prompt === LOOP_FILE_DYNAMIC_SENTINEL
}

export function resolveLoopFileFire(prompt: string): string | null {
  if (!isLoopFileSentinel(prompt)) return null
  if (!isLoopDefaultPromptEnabled()) return null
  const dynamic = prompt === LOOP_FILE_DYNAMIC_SENTINEL
  const loopFile = readLoopFile()
  if (loopFile) {
    const reminder = dynamic ? getLoopFileTickDynamic() : getLoopFileTick()
    if (lastDeliveredLoopContent === loopFile.content) return reminder
    lastDeliveredLoopContent = loopFile.content
    return `# /loop tick — tasks from ${loopFile.path}

The user configured a loop-tasks file. Work through the tasks defined below; these are the instructions for this tick and every subsequent tick (the reminder on later fires refers back to this message).

---

${loopFile.content}

---

${reminder}`
  }
  // loop.md is absent: fall back to the autonomous default.
  logAutonomousLoopActivation()
  const tick = dynamic ? getLoopFileAbsentTickDynamic() : getAutonomousTick()
  if (
    lastDeliveredLoopContent === AUTONOMOUS_PREAMBLE_MARKER ||
    autonomousPreambleDelivered
  ) {
    return tick
  }
  lastDeliveredLoopContent = AUTONOMOUS_PREAMBLE_MARKER
  autonomousPreambleDelivered = true
  return `${getAutonomousLoopPreamble()}

---

${tick}`
}

export function isLoopDefaultSentinel(prompt: string): boolean {
  return isAutonomousLoopSentinel(prompt) || isLoopFileSentinel(prompt)
}

/** Expand a /loop sentinel into its instructions; other prompts pass through. */
export function resolveLoopDefaultFire(prompt: string): string {
  return (
    resolveAutonomousLoopFire(prompt) ?? resolveLoopFileFire(prompt) ?? prompt
  )
}

export function resetAutonomousLoopDelivered(): void {
  autonomousPreambleDelivered = false
  lastDeliveredLoopContent = null
}
