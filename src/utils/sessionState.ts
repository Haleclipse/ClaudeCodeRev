export type SessionStateValue = 'idle' | 'running' | 'requires_action'

/**
 * Context carried with requires_action transitions so downstream
 * surfaces (CCR sidebar, push notifications) can show what the
 * session is blocked on, not just that it's blocked.
 *
 * Two delivery paths:
 * - tool_name + action_description → RequiresActionDetails proto
 *   (webhook payload, typed, logged in Datadog)
 * - full object → external_metadata.pending_action (queryable JSON
 *   on the Session, lets the frontend iterate on shape without
 *   proto round-trips)
 */
export type RequiresActionDetails = {
  tool_name: string
  /** Display label, e.g. "Question", "Plan", or the tool's display name */
  display_tool_name?: string
  /** Human-readable summary, e.g. "Editing src/foo.ts", "Running npm test" */
  action_description: string
  /** Bash / PowerShell command text */
  raw_command?: string
  tool_use_id: string
  request_id: string
  /** Raw tool input — the frontend reads from external_metadata.pending_action.input
   * to parse question options / plan content without scanning the event stream. */
  input?: Record<string, unknown>
}

import { isEnvTruthy } from './envUtils.js'
import type { PermissionMode } from './permissions/PermissionMode.js'
import { enqueueSdkEvent } from './sdkEventQueue.js'

// CCR external_metadata keys — push in onChangeAppState, restore in
// externalMetadataToAppState.
export type SessionExternalMetadata = {
  permission_mode?: string | null
  is_ultraplan_mode?: boolean | null
  model?: string | null
  effort_level?: string | null
  pending_action?: RequiresActionDetails | null
  // Opaque
  post_turn_summary?: unknown
  // Mid-turn progress line from the forked-agent summarizer — fires every
  // ~5 steps / 2min so long-running turns still surface "what's happening
  // right now".
  task_summary?: string | null
  // Current branch of each repo checkout (CLAUDE_CODE_REPO_CHECKOUTS), keyed
  // by checkout name
  current_branches?: Record<string, string | null>
}

// CCR internal_metadata keys — push in onChangeAppState, restore in
// internalMetadataToAppState (the tasks become a reminder instead).
export type SessionInternalMetadata = {
  // Session-level allow rules, without the mcp__ ones
  session_allow_rules?: string[] | null
  // Running shell and monitor tasks, which a worker restart stops
  running_background_tasks?: { task_id: string; description: string }[]
}

type SessionStateChangedListener = (
  state: SessionStateValue,
  details?: RequiresActionDetails,
) => void
type SessionMetadataChangedListener = (
  metadata: SessionExternalMetadata,
) => void
type SessionInternalMetadataChangedListener = (
  metadata: SessionInternalMetadata,
) => void
type PermissionModeChangedListener = (mode: PermissionMode) => void

/**
 * Session state tracker. main creates one per headless session (StructuredIO
 * creates its own when none is passed); it is handed to the AppState onChange
 * and RemoteIO.
 */
export class SessionState {
  onStateChanged?: SessionStateChangedListener
  onMetadataChanged?: SessionMetadataChangedListener
  onInternalMetadataChanged?: SessionInternalMetadataChangedListener
  /**
   * Listener for permission-mode changes from onChangeAppState.
   * Wired by print.ts to emit an SDK system:status message so CCR/IDE clients
   * see mode transitions in real time — regardless of which code path mutated
   * toolPermissionContext.mode (Shift+Tab, ExitPlanMode dialog, slash command,
   * bridge set_permission_mode, etc.).
   */
  onPermissionModeChanged?: PermissionModeChangedListener
  private currentState: SessionStateValue = 'idle'
  private hasPendingAction = false
  private hasTaskSummary = false

  getState(): SessionStateValue {
    return this.currentState
  }

  notifyStateChanged(
    state: SessionStateValue,
    details?: RequiresActionDetails,
  ): void {
    this.currentState = state
    this.onStateChanged?.(state, details)

    // Mirror details into external_metadata so GetSession carries the
    // pending-action context without proto changes. Cleared via RFC 7396
    // null on the next non-blocked transition.
    if (state === 'requires_action' && details) {
      this.hasPendingAction = true
      this.onMetadataChanged?.({
        pending_action: details,
      })
    } else if (this.hasPendingAction) {
      this.hasPendingAction = false
      this.onMetadataChanged?.({ pending_action: null })
    }

    // A new turn starts: drop the previous turn's summary.
    if (state === 'running') {
      this.onMetadataChanged?.({ post_turn_summary: null })
    }

    // The turn is over: drop the mid-turn progress line as well.
    if (state === 'idle' && this.hasTaskSummary) {
      this.hasTaskSummary = false
      this.notifyMetadataChanged({ task_summary: null })
    }

    // Mirror to the SDK event stream so non-CCR consumers (scmuxd, VS Code)
    // see the same authoritative idle/running signal the CCR bridge does.
    // 'idle' fires after heldBackResult flushes — lets scmuxd flip IDLE and
    // show the bg-task dot instead of a stuck generating spinner.
    //
    // Opt-in until CCR web + mobile clients learn to ignore this subtype in
    // their isWorking() last-message heuristics — the trailing idle event
    // currently pins them at "Running...".
    // https://anthropic.slack.com/archives/C093BJBD1CP/p1774152406752229
    if (isEnvTruthy(process.env.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS)) {
      enqueueSdkEvent({
        type: 'system',
        subtype: 'session_state_changed',
        state,
      })
    }
  }

  notifyMetadataChanged(metadata: SessionExternalMetadata): void {
    this.onMetadataChanged?.(metadata)
    // The mid-turn progress line also goes to SDK consumers
    if ('task_summary' in metadata) {
      if (metadata.task_summary != null) this.hasTaskSummary = true
      enqueueSdkEvent({
        type: 'system',
        subtype: 'task_summary',
        detail: metadata.task_summary ?? null,
      })
    }
  }

  /**
   * Fired by onChangeAppState when toolPermissionContext.mode changes.
   * Downstream listeners (CCR external_metadata PUT, SDK status stream) are
   * both wired through this single choke point so no mode-mutation path can
   * silently bypass them.
   */
  notifyPermissionModeChanged(mode: PermissionMode): void {
    this.onPermissionModeChanged?.(mode)
  }

  notifyInternalMetadataChanged(metadata: SessionInternalMetadata): void {
    this.onInternalMetadataChanged?.(metadata)
  }
}

/** Reminder about the background tasks that a container restart stopped. */
export function buildRestartedTasksReminder(
  tasks: NonNullable<SessionInternalMetadata['running_background_tasks']>,
): string {
  const lines = tasks
    .map(
      task =>
        `- ${task.description || '(no description)'} (task ${task.task_id})`,
    )
    .join('\n')
  return `<system-reminder>
The container was restarted. The following background tasks were running and are now stopped:
${lines}
Re-create them if still needed.
</system-reminder>`
}
