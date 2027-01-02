/**
 * CancelRequestHandler component for handling cancel/escape keybinding.
 *
 * Must be rendered inside KeybindingSetup to have access to the keybinding context.
 * This component renders nothing - it just registers the cancel keybinding handler.
 */
import { feature } from 'bun:bundle'
import { useCallback, useRef, useState } from 'react'
import { logEvent } from 'src/services/analytics/index.js'
import type { AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS } from 'src/services/analytics/metadata.js'
import {
  useAppState,
  useAppStateStore,
  useSetAppState,
} from 'src/state/appStoreContext.js'
import { useTaskRegistry } from 'src/state/useTaskRegistry.js'
import { getSupportedEffortLevel } from 'src/utils/effort.js'
import { getMainLoopModel } from 'src/utils/model/model.js'
import { spinnerStore } from '../components/Spinner/spinnerStore.js'
import { useNotifications } from '../context/notifications.js'
import { useIsOverlayActive } from '../context/overlayContext.js'
import { useCommandQueue } from '../hooks/useCommandQueue.js'
import { getShortcutDisplay } from '../keybindings/shortcutFormat.js'
import { useKeybinding } from '../keybindings/useKeybinding.js'
import {
  cancelAllPendingLoopSessionCrons,
  hasPendingLoopWakeup,
} from '../utils/loopWakeup.js'
import type { Screen } from '../screens/REPL.js'
import type { ConnectionSummary } from '../services/api/connectionStatus.js'
import { exitTeammateView } from '../state/teammateViewHelpers.js'
import {
  killAllRunningAgentTasks,
  markAgentsNotified,
} from '../tasks/LocalAgentTask/LocalAgentTask.js'
import type { PromptInputMode } from '../types/textInputTypes.js'
import {
  clearCommandQueue,
  enqueuePendingNotification,
  hasCommandsInQueue,
} from '../utils/messageQueueManager.js'
import { emitTaskTerminatedSdk } from '../utils/sdkEventQueue.js'

/** Time window in ms during which a second press kills all background agents. */
const KILL_AGENTS_CONFIRM_WINDOW_MS = 3000

type CancelRequestHandlerProps = {
  onCancel: () => void
  onAgentsKilled: () => void
  isMessageSelectorVisible: boolean
  screen: Screen
  abortSignal?: AbortSignal
  /** A turn that abortSignal does not track is running (remote session). */
  isExternalLoading?: boolean
  popCommandFromQueue?: () => void
  isLocalJSXCommand?: boolean
  /**
   * History search or help menu is active in PromptInput (reported via
   * PromptInput's onInputOverlayActiveChange).
   */
  isInputOverlayActive?: boolean
  /**
   * Vim is editing in PromptInput (any mode but NORMAL), so Escape leaves the
   * mode instead of cancelling; Ctrl+C still interrupts.
   */
  isVimEditing?: boolean
  inputMode?: PromptInputMode
  isInputEmpty?: boolean
  /** API connection timings of the current query, added to tengu_cancel. */
  getConnectionSummary?: () => ConnectionSummary | undefined
  /** Message id of the response streaming now, added to tengu_cancel. */
  getInFlightMessageId?: () => string | undefined
}

/**
 * Component that handles cancel requests via keybinding.
 * Renders null but registers the 'chat:cancel' keybinding handler.
 */
export function CancelRequestHandler(props: CancelRequestHandlerProps): null {
  const {
    onCancel,
    onAgentsKilled,
    isMessageSelectorVisible,
    screen,
    abortSignal,
    isExternalLoading = false,
    popCommandFromQueue,
    isLocalJSXCommand,
    isInputOverlayActive,
    isVimEditing,
    inputMode,
    isInputEmpty,
    getConnectionSummary,
    getInFlightMessageId,
  } = props
  const store = useAppStateStore()
  const setAppState = useSetAppState()
  const taskRegistry = useTaskRegistry()
  const queuedCommandsLength = useCommandQueue().length
  const { addNotification, removeNotification } = useNotifications()
  const lastKillAgentsPressRef = useRef<number>(0)
  const viewSelectionMode = useAppState(s => s.viewSelectionMode)
  const effortValue = useAppState(s => s.effortValue)
  // Only a re-render trigger: cancelling wakeups changes nothing else that
  // this component reads through state
  const [, setCancelledWakeupRuns] = useState(0)
  const hasPendingWakeup = hasPendingLoopWakeup()

  const handleCancel = useCallback(() => {
    const effortLevel = getSupportedEffortLevel(getMainLoopModel(), effortValue)
    const messageId = getInFlightMessageId?.()
    const cancelProps = {
      source:
        'escape' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      streamMode: spinnerStore.getState()
        .mode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      ...(effortLevel && {
        effort_level:
          effortLevel as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
      ...(messageId && {
        message_id:
          messageId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
      ...(getConnectionSummary?.() ?? {}),
    }

    // Any cancel also drops the pending /loop wakeups.
    if (feature('LOOP_DYNAMIC') && cancelAllPendingLoopSessionCrons() > 0) {
      setCancelledWakeupRuns(runs => runs + 1)
    }

    // Priority 1: If there's an active task running, cancel it first
    // This takes precedence over queue management so users can always interrupt Claude
    if (
      (abortSignal !== undefined && !abortSignal.aborted) ||
      isExternalLoading
    ) {
      logEvent('tengu_cancel', cancelProps)
      onCancel()
      return
    }

    // Priority 2: Pop queue when Claude is idle (no running task to cancel)
    if (hasCommandsInQueue()) {
      if (popCommandFromQueue) {
        popCommandFromQueue()
        return
      }
    }

    // Fallback: nothing to cancel or pop (shouldn't reach here if isActive is correct)
    logEvent('tengu_cancel', cancelProps)
    onCancel()
  }, [
    abortSignal,
    isExternalLoading,
    popCommandFromQueue,
    onCancel,
    getConnectionSummary,
    getInFlightMessageId,
    effortValue,
  ])

  // Determine if this handler should be active
  // Other contexts (Transcript, HistorySearch, Help) have their own escape handlers
  // Overlays (ModelPicker, ThinkingToggle, etc.) register themselves via useRegisterOverlay
  // Local JSX commands (like /model, /btw) handle their own input
  const isOverlayActive = useIsOverlayActive()
  const canCancelRunningTask =
    (abortSignal !== undefined && !abortSignal.aborted) || isExternalLoading
  const hasQueuedCommands = queuedCommandsLength > 0
  // When in bash/background mode with empty input, escape should exit the mode
  // rather than cancel the request. Let PromptInput handle mode exit.
  // This only applies to Escape, not Ctrl+C which should always cancel.
  const isInSpecialModeWithEmptyInput =
    inputMode !== undefined && inputMode !== 'prompt' && isInputEmpty
  // When viewing a teammate's transcript, let useBackgroundTaskNavigation handle Escape
  const isViewingTeammate = viewSelectionMode === 'viewing-agent'
  // Context guards: other screens/overlays handle their own cancel
  const isContextActive =
    screen !== 'transcript' &&
    !isMessageSelectorVisible &&
    !isLocalJSXCommand &&
    !isOverlayActive &&
    !isInputOverlayActive

  // Escape (chat:cancel) defers to mode-exit when in special mode with empty
  // input or when vim is editing, and to useBackgroundTaskNavigation when
  // viewing a teammate
  const isEscapeActive =
    isContextActive &&
    (canCancelRunningTask || hasQueuedCommands || hasPendingWakeup) &&
    !isInSpecialModeWithEmptyInput &&
    !isVimEditing &&
    !isViewingTeammate

  // Ctrl+C (app:interrupt): when viewing a teammate, stops everything and
  // returns to main thread. Otherwise just handleCancel. Must NOT claim
  // ctrl+c when main is idle at the prompt — that blocks the copy-selection
  // handler and double-press-to-exit from ever seeing the keypress.
  const isCtrlCActive =
    isContextActive &&
    (canCancelRunningTask ||
      hasQueuedCommands ||
      hasPendingWakeup ||
      isViewingTeammate)

  useKeybinding('chat:cancel', handleCancel, {
    context: 'Chat',
    isActive: isEscapeActive,
  })

  // Shared kill path: stop all agents, suppress per-agent notifications,
  // emit SDK events, enqueue a single aggregate model-facing notification.
  // Returns true if anything was killed.
  const killAllAgentsAndNotify = useCallback((): boolean => {
    const tasks = store.getState().tasks
    const running = Object.entries(tasks).filter(
      ([, t]) => t.type === 'local_agent' && t.status === 'running',
    )
    if (running.length === 0) return false
    killAllRunningAgentTasks(tasks, taskRegistry)
    const descriptions: string[] = []
    for (const [taskId, task] of running) {
      markAgentsNotified(taskId, taskRegistry)
      descriptions.push(task.description)
      emitTaskTerminatedSdk(taskId, 'stopped', {
        toolUseId: task.toolUseId,
        summary: task.description,
      })
    }
    const summary =
      descriptions.length === 1
        ? `Background agent "${descriptions[0]}" was stopped by the user.`
        : `${descriptions.length} background agents were stopped by the user: ${descriptions.map(d => `"${d}"`).join(', ')}.`
    enqueuePendingNotification({ value: summary, mode: 'task-notification' })
    onAgentsKilled()
    return true
  }, [store, onAgentsKilled, taskRegistry])

  // Ctrl+C (app:interrupt). Scoped to teammate-view: killing agents from the
  // main prompt stays a deliberate gesture (chat:killAgents), not a
  // side-effect of cancelling a turn.
  const handleInterrupt = useCallback(() => {
    if (isViewingTeammate) {
      killAllAgentsAndNotify()
      exitTeammateView(setAppState)
    }
    if (canCancelRunningTask || hasQueuedCommands || hasPendingWakeup) {
      handleCancel()
    }
  }, [
    isViewingTeammate,
    killAllAgentsAndNotify,
    setAppState,
    canCancelRunningTask,
    hasQueuedCommands,
    hasPendingWakeup,
    handleCancel,
  ])

  useKeybinding('app:interrupt', handleInterrupt, {
    context: 'Global',
    isActive: isCtrlCActive,
  })

  // chat:killAgents uses a two-press pattern: first press shows a
  // confirmation hint, second press within the window actually kills all
  // agents. Reads tasks from the store directly to avoid stale closures.
  const handleKillAgents = useCallback(() => {
    const tasks = store.getState().tasks
    const hasRunningAgents = Object.values(tasks).some(
      t => t.type === 'local_agent' && t.status === 'running',
    )
    if (!hasRunningAgents) {
      addNotification({
        key: 'kill-agents-none',
        text: 'No background agents running',
        priority: 'immediate',
        timeoutMs: 2000,
      })
      return
    }
    const now = Date.now()
    const elapsed = now - lastKillAgentsPressRef.current
    if (elapsed <= KILL_AGENTS_CONFIRM_WINDOW_MS) {
      // Second press within window -- kill all background agents
      lastKillAgentsPressRef.current = 0
      removeNotification('kill-agents-confirm')
      const effortLevel = getSupportedEffortLevel(
        getMainLoopModel(),
        effortValue,
      )
      logEvent('tengu_cancel', {
        source:
          'kill_agents' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        ...(effortLevel && {
          effort_level:
            effortLevel as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        }),
        ...(getConnectionSummary?.() ?? {}),
      })
      clearCommandQueue()
      killAllAgentsAndNotify()
      return
    }
    // First press -- show confirmation hint in status bar
    lastKillAgentsPressRef.current = now
    const shortcut = getShortcutDisplay(
      'chat:killAgents',
      'Chat',
      'ctrl+x ctrl+k',
    )
    addNotification({
      key: 'kill-agents-confirm',
      text: `Press ${shortcut} again to stop background agents`,
      priority: 'immediate',
      timeoutMs: KILL_AGENTS_CONFIRM_WINDOW_MS,
    })
  }, [
    store,
    addNotification,
    removeNotification,
    killAllAgentsAndNotify,
    getConnectionSummary,
    effortValue,
  ])

  // Must stay always-active: ctrl+x is consumed as a chord prefix regardless
  // of isActive (because ctrl+x ctrl+e is always live), so an inactive handler
  // here would leak ctrl+k to readline kill-line. Handler gates internally.
  useKeybinding('chat:killAgents', handleKillAgents, {
    context: 'Chat',
  })

  return null
}
