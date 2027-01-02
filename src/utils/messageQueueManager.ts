import { feature } from 'bun:bundle'
import type { ContentBlockParam } from '@anthropic-ai/sdk/resources/messages.mjs'
import type { Permutations } from 'src/types/utils.js'
import { getSessionId } from '../bootstrap/state.js'
import type { AppState } from '../state/AppStateStore.js'
import type {
  QueueOperation,
  QueueOperationMessage,
} from '../types/messageQueueTypes.js'
import type {
  EditablePromptInputMode,
  PromptInputMode,
  QueuedCommand,
  QueuePriority,
} from '../types/textInputTypes.js'
import { count } from './array.js'
import type { PastedContent } from './config.js'
import { logForDebugging } from './debug.js'
import { extractTextContent } from './messages.js'
import { objectGroupBy } from './objectGroupBy.js'
import { setSlashCommandSubmitCallback } from './promptSlashSubmit.js'
import { recordQueueOperation } from './sessionStorage.js'
import { createSignal } from './signal.js'

export type SetAppState = (f: (prev: AppState) => AppState) => void

// ============================================================================
// Logging helper
// ============================================================================

function logOperation(operation: QueueOperation, content?: string): void {
  const sessionId = getSessionId()
  const queueOp: QueueOperationMessage = {
    type: 'queue-operation',
    operation,
    timestamp: new Date().toISOString(),
    sessionId,
    ...(content !== undefined && { content }),
  }
  void recordQueueOperation(queueOp)
}

// ============================================================================
// Unified command queue (independent of React state)
//
// All commands — user input, task notifications, orphaned permissions — go
// through this single queue. React components subscribe via
// useSyncExternalStore (subscribeToCommandQueue / getCommandQueueSnapshot).
// Non-React code (print.ts streaming loop) reads directly via
// getCommandQueue() / getMainThreadQueueLength().
//
// Priority determines dequeue order: 'now' > 'next' > 'later'.
// Within the same priority, commands are processed FIFO.
//
// createMessageQueue() builds the queue; the module keeps one instance and
// its exports are the methods of that instance.
// ============================================================================

const PRIORITY_ORDER: Record<QueuePriority, number> = {
  now: 0,
  next: 1,
  later: 2,
}

const NON_EDITABLE_MODES = new Set<PromptInputMode>([
  'task-notification',
] satisfies Permutations<Exclude<PromptInputMode, EditablePromptInputMode>>)

// ============================================================================
// Editable mode helpers
// ============================================================================

export function isPromptInputModeEditable(
  mode: PromptInputMode,
): mode is EditablePromptInputMode {
  return !NON_EDITABLE_MODES.has(mode)
}

/**
 * Whether this queued command can be pulled into the input buffer via UP/ESC.
 * System-generated commands (proactive ticks, scheduled tasks, plan
 * verification, channel messages) contain raw XML and must not leak into
 * the user's input.
 */
export function isQueuedCommandEditable(cmd: QueuedCommand): boolean {
  return isPromptInputModeEditable(cmd.mode) && !cmd.isMeta
}

/**
 * Whether this queued command should render in the queue preview under the
 * prompt. Superset of editable — channel messages show (so the keyboard user
 * sees what arrived) but stay non-editable (raw XML).
 */
export function isQueuedCommandVisible(cmd: QueuedCommand): boolean {
  if (
    (feature('KAIROS') || feature('KAIROS_CHANNELS')) &&
    cmd.origin?.kind === 'channel'
  )
    return true
  return isQueuedCommandEditable(cmd)
}

/**
 * Returns true if the command is a slash command that should be routed through
 * processSlashCommand rather than sent to the model as text.
 *
 * Commands with `skipSlashCommands` (e.g. bridge/CCR messages) are NOT treated
 * as slash commands — their text is meant for the model.
 */
export function isSlashCommand(cmd: QueuedCommand): boolean {
  return (
    typeof cmd.value === 'string' &&
    cmd.value.trim().startsWith('/') &&
    !cmd.skipSlashCommands
  )
}

/**
 * Extract text from a queued command value.
 * For strings, returns the string.
 * For ContentBlockParam[], extracts text from text blocks.
 */
function extractTextFromValue(value: string | ContentBlockParam[]): string {
  return typeof value === 'string' ? value : extractTextContent(value, '\n')
}

/**
 * Extract images from ContentBlockParam[] and convert to PastedContent format.
 * Returns empty array for string values or if no images found.
 */
function extractImagesFromValue(
  value: string | ContentBlockParam[],
  startId: number,
): PastedContent[] {
  if (typeof value === 'string') {
    return []
  }

  const images: PastedContent[] = []
  let imageIndex = 0
  for (const block of value) {
    if (block.type === 'image' && block.source.type === 'base64') {
      images.push({
        id: startId + imageIndex,
        type: 'image',
        content: block.source.data,
        mediaType: block.source.media_type,
        filename: `image${imageIndex + 1}`,
      })
      imageIndex++
    }
  }
  return images
}

export type PopAllEditableResult = {
  text: string
  cursorOffset: number
  images: PastedContent[]
}

function createMessageQueue() {
  const commandQueue: QueuedCommand[] = []
  /** Frozen snapshot — recreated on every mutation for useSyncExternalStore. */
  let snapshot: readonly QueuedCommand[] = Object.freeze([])
  const queueChanged = createSignal()
  // uuids of commands that finished elsewhere before being dequeued (e.g. a
  // cancel_async_message that found nothing in the queue)
  const completedCommandUuids = new Set<string>()

  function notifySubscribers(): void {
    snapshot = Object.freeze([...commandQueue])
    queueChanged.emit()
  }

  function markCancelPending(uuid: string): void {
    completedCommandUuids.add(uuid)
  }

  /** True (and forgets the uuid) when the command already completed. */
  function consumeCancelPending(uuid: string): boolean {
    return completedCommandUuids.delete(uuid)
  }

  // ==========================================================================
  // useSyncExternalStore interface
  // ==========================================================================

  /**
   * Get current snapshot of the command queue.
   * Compatible with React's useSyncExternalStore.
   * Returns a frozen array that only changes reference on mutation.
   */
  function getCommandQueueSnapshot(): readonly QueuedCommand[] {
    return snapshot
  }

  // ==========================================================================
  // Read operations (for non-React code)
  // ==========================================================================

  /**
   * Get a mutable copy of the current queue.
   * Use for one-off reads where you need the actual commands.
   */
  function getCommandQueue(): QueuedCommand[] {
    return [...commandQueue]
  }

  /**
   * Number of queued commands.
   */
  function getCommandQueueLength(): number {
    return commandQueue.length
  }

  /**
   * Number of queued commands for the main thread (those without an agentId).
   */
  function getMainThreadQueueLength(): number {
    return count(commandQueue, cmd => cmd.agentId === undefined)
  }

  /**
   * Check if there are commands in the queue.
   */
  function hasCommandsInQueue(): boolean {
    return commandQueue.length > 0
  }

  /**
   * Trigger a re-check by notifying subscribers.
   * Use after async processing completes to ensure remaining commands
   * are picked up by useSyncExternalStore consumers.
   */
  function recheckCommandQueue(): void {
    if (commandQueue.length > 0) {
      notifySubscribers()
    }
  }

  // ==========================================================================
  // Write operations
  // ==========================================================================

  /**
   * Add a command to the queue.
   * Used for user-initiated commands (prompt, bash, orphaned-permission).
   * Defaults priority to 'next' (processed before task notifications).
   */
  function enqueue(command: QueuedCommand): void {
    commandQueue.push({ ...command, priority: command.priority ?? 'next' })
    notifySubscribers()
    logOperation(
      'enqueue',
      typeof command.value === 'string' ? command.value : undefined,
    )
  }

  /**
   * Add a task notification to the queue.
   * Convenience wrapper that defaults priority to 'later' so user input
   * is never starved by system messages.
   */
  function enqueuePendingNotification(command: QueuedCommand): void {
    commandQueue.push({ ...command, priority: command.priority ?? 'later' })
    notifySubscribers()
    logOperation(
      'enqueue',
      typeof command.value === 'string' ? command.value : undefined,
    )
  }

  /**
   * Remove and return the highest-priority command, or undefined if empty.
   * Within the same priority level, commands are dequeued FIFO.
   *
   * An optional `filter` narrows the candidates: only commands for which the
   * predicate returns `true` are considered. Non-matching commands stay in the
   * queue untouched. This lets between-turn drains (SDK, REPL) restrict to
   * main-thread commands (`cmd.agentId === undefined`) without restructuring
   * the existing while-loop patterns.
   */
  function dequeue(
    filter?: (cmd: QueuedCommand) => boolean,
  ): QueuedCommand | undefined {
    if (commandQueue.length === 0) {
      return undefined
    }

    // Find the first command with the highest priority (respecting filter)
    let bestIdx = -1
    let bestPriority = Infinity
    for (let i = 0; i < commandQueue.length; i++) {
      const cmd = commandQueue[i]!
      if (filter && !filter(cmd)) continue
      const priority = PRIORITY_ORDER[cmd.priority ?? 'next']
      if (priority < bestPriority) {
        bestIdx = i
        bestPriority = priority
      }
    }

    if (bestIdx === -1) return undefined

    const [dequeued] = commandQueue.splice(bestIdx, 1)
    notifySubscribers()
    logOperation('dequeue')
    return dequeued
  }

  /**
   * Remove and return all commands from the queue.
   * Logs a dequeue operation for each command.
   */
  function dequeueAll(): QueuedCommand[] {
    if (commandQueue.length === 0) {
      return []
    }

    const commands = [...commandQueue]
    commandQueue.length = 0
    notifySubscribers()

    for (const _cmd of commands) {
      logOperation('dequeue')
    }

    return commands
  }

  /**
   * Return the highest-priority command without removing it, or undefined if empty.
   * Accepts an optional `filter` — only commands passing the predicate are considered.
   */
  function peek(
    filter?: (cmd: QueuedCommand) => boolean,
  ): QueuedCommand | undefined {
    if (commandQueue.length === 0) {
      return undefined
    }
    let bestIdx = -1
    let bestPriority = Infinity
    for (let i = 0; i < commandQueue.length; i++) {
      const cmd = commandQueue[i]!
      if (filter && !filter(cmd)) continue
      const priority = PRIORITY_ORDER[cmd.priority ?? 'next']
      if (priority < bestPriority) {
        bestIdx = i
        bestPriority = priority
      }
    }
    if (bestIdx === -1) return undefined
    return commandQueue[bestIdx]
  }

  /**
   * Remove and return all commands matching a predicate, preserving priority order.
   * Non-matching commands stay in the queue.
   */
  function dequeueAllMatching(
    predicate: (cmd: QueuedCommand) => boolean,
  ): QueuedCommand[] {
    const matched: QueuedCommand[] = []
    const remaining: QueuedCommand[] = []
    for (const cmd of commandQueue) {
      if (predicate(cmd)) {
        matched.push(cmd)
      } else {
        remaining.push(cmd)
      }
    }
    if (matched.length === 0) {
      return []
    }
    commandQueue.length = 0
    commandQueue.push(...remaining)
    notifySubscribers()
    for (const _cmd of matched) {
      logOperation('dequeue')
    }
    return matched
  }

  /**
   * Remove specific commands from the queue by reference identity.
   * Callers must pass the same object references that are in the queue
   * (e.g. from getCommandsByMaxPriority). Logs a 'remove' operation for each.
   */
  function remove(commandsToRemove: QueuedCommand[]): void {
    if (commandsToRemove.length === 0) {
      return
    }

    const before = commandQueue.length
    for (let i = commandQueue.length - 1; i >= 0; i--) {
      if (commandsToRemove.includes(commandQueue[i]!)) {
        commandQueue.splice(i, 1)
      }
    }

    if (commandQueue.length !== before) {
      notifySubscribers()
    }

    for (const _cmd of commandsToRemove) {
      logOperation('remove')
    }
  }

  /**
   * Remove commands matching a predicate.
   * Returns the removed commands.
   */
  function removeByFilter(
    predicate: (cmd: QueuedCommand) => boolean,
  ): QueuedCommand[] {
    const removed: QueuedCommand[] = []
    for (let i = commandQueue.length - 1; i >= 0; i--) {
      if (predicate(commandQueue[i]!)) {
        removed.unshift(commandQueue.splice(i, 1)[0]!)
      }
    }

    if (removed.length > 0) {
      notifySubscribers()
      for (const _cmd of removed) {
        logOperation('remove')
      }
    }

    return removed
  }

  /**
   * Clear all commands from the queue.
   * Used by ESC cancellation to discard queued notifications.
   */
  function clearCommandQueue(): void {
    if (commandQueue.length === 0) {
      return
    }
    const byMode = objectGroupBy(commandQueue, command => command.mode)
    logForDebugging(
      `[clearCommandQueue] dropping ${commandQueue.length} queued command(s): ${Object.entries(
        byMode,
      )
        .map(([mode, commands]) => `${mode}=${commands!.length}`)
        .join(' ')}`,
      { level: 'warn' },
    )
    commandQueue.length = 0
    notifySubscribers()
  }

  /**
   * Clear all commands, the snapshot and the completed uuids.
   * Used for test cleanup.
   */
  function resetCommandQueue(): void {
    commandQueue.length = 0
    snapshot = Object.freeze([])
    completedCommandUuids.clear()
  }

  /**
   * Pop all editable commands and combine them with current input for editing.
   * Notification modes (task-notification) are left in the queue
   * to be auto-processed later.
   * Returns object with combined text, cursor offset, and images to restore.
   * Returns undefined if no editable commands in queue.
   */
  function popAllEditable(
    currentInput: string,
    currentCursorOffset: number,
  ): PopAllEditableResult | undefined {
    if (commandQueue.length === 0) {
      return undefined
    }

    const { editable = [], nonEditable = [] } = objectGroupBy(
      [...commandQueue],
      cmd => (isQueuedCommandEditable(cmd) ? 'editable' : 'nonEditable'),
    )

    if (editable.length === 0) {
      return undefined
    }

    // Extract text from queued commands (handles both strings and ContentBlockParam[])
    const queuedTexts = editable.map(cmd => extractTextFromValue(cmd.value))
    const newInput = [...queuedTexts, currentInput].filter(Boolean).join('\n')

    // Calculate cursor offset: length of joined queued commands + 1 + current cursor offset
    const cursorOffset = queuedTexts.join('\n').length + 1 + currentCursorOffset

    // Extract images from queued commands
    const images: PastedContent[] = []
    let nextImageId = Date.now() // Use timestamp as base for unique IDs
    for (const cmd of editable) {
      // handlePromptSubmit queues images in pastedContents (value is a string).
      // Preserve the original PastedContent id so imageStore lookups still work.
      if (cmd.pastedContents) {
        for (const content of Object.values(cmd.pastedContents)) {
          if (content.type === 'image') {
            images.push(content)
          }
        }
      }
      // Bridge/remote commands may embed images directly in ContentBlockParam[].
      const cmdImages = extractImagesFromValue(cmd.value, nextImageId)
      images.push(...cmdImages)
      nextImageId += cmdImages.length
    }

    for (const command of editable) {
      logOperation(
        'popAll',
        typeof command.value === 'string' ? command.value : undefined,
      )
    }

    // Replace queue contents with only the non-editable commands
    commandQueue.length = 0
    commandQueue.push(...nonEditable)
    notifySubscribers()

    return { text: newInput, cursorOffset, images }
  }

  /**
   * Get commands at or above a given priority level without removing them.
   * Useful for mid-chain draining where only urgent items should be processed.
   *
   * Priority order: 'now' (0) > 'next' (1) > 'later' (2).
   * Passing 'now' returns only now-priority commands; 'later' returns everything.
   */
  function getCommandsByMaxPriority(
    maxPriority: QueuePriority,
  ): QueuedCommand[] {
    const threshold = PRIORITY_ORDER[maxPriority]
    return commandQueue.filter(
      cmd => PRIORITY_ORDER[cmd.priority ?? 'next'] <= threshold,
    )
  }

  return {
    subscribe: queueChanged.subscribe,
    getCommandQueueSnapshot,
    getCommandQueue,
    getCommandQueueLength,
    getMainThreadQueueLength,
    hasCommandsInQueue,
    recheckCommandQueue,
    enqueue,
    enqueuePendingNotification,
    dequeue,
    dequeueAll,
    peek,
    dequeueAllMatching,
    remove,
    removeByFilter,
    clearCommandQueue,
    resetCommandQueue,
    popAllEditable,
    getCommandsByMaxPriority,
    markCancelPending,
    consumeCancelPending,
  }
}

export type MessageQueue = ReturnType<typeof createMessageQueue>

export const messageQueue: MessageQueue = createMessageQueue()
export const markCancelPending = messageQueue.markCancelPending
export const consumeCancelPending = messageQueue.consumeCancelPending
export const subscribeToCommandQueue = messageQueue.subscribe
export const getCommandQueueSnapshot = messageQueue.getCommandQueueSnapshot
export const getCommandQueue = messageQueue.getCommandQueue
export const getCommandQueueLength = messageQueue.getCommandQueueLength
export const getMainThreadQueueLength = messageQueue.getMainThreadQueueLength
export const hasCommandsInQueue = messageQueue.hasCommandsInQueue
export const recheckCommandQueue = messageQueue.recheckCommandQueue
export const enqueue = messageQueue.enqueue
export const enqueuePendingNotification = messageQueue.enqueuePendingNotification
export const dequeue = messageQueue.dequeue
export const dequeueAll = messageQueue.dequeueAll
export const peek = messageQueue.peek
export const dequeueAllMatching = messageQueue.dequeueAllMatching
export const remove = messageQueue.remove
export const removeByFilter = messageQueue.removeByFilter
export const clearCommandQueue = messageQueue.clearCommandQueue
export const resetCommandQueue = messageQueue.resetCommandQueue
export const popAllEditable = messageQueue.popAllEditable
export const getCommandsByMaxPriority = messageQueue.getCommandsByMaxPriority

// Callback that queues a submitted slash command name as a prompt.
setSlashCommandSubmitCallback(commandName =>
  enqueue({ mode: 'prompt', value: `/${commandName}` }),
)

// ============================================================================
// Backward-compatible aliases (deprecated — prefer new names)
// ============================================================================

/** @deprecated Use subscribeToCommandQueue */
export const subscribeToPendingNotifications = subscribeToCommandQueue

/** @deprecated Use getCommandQueueSnapshot */
export const getPendingNotificationsSnapshot = getCommandQueueSnapshot

/** @deprecated Use hasCommandsInQueue */
export const hasPendingNotifications = hasCommandsInQueue

/** @deprecated Use recheckCommandQueue */
export const recheckPendingNotifications = recheckCommandQueue

/** @deprecated Use dequeue */
export function dequeuePendingNotification(): QueuedCommand | undefined {
  return dequeue()
}

/** @deprecated Use resetCommandQueue */
export const resetPendingNotifications = resetCommandQueue

/** @deprecated Use clearCommandQueue */
export const clearPendingNotifications = clearCommandQueue
