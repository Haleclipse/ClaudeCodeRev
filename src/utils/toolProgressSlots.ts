import type { ToolProgressEvent } from '../Tool.js'

/**
 * Reducer for REPL's tool progress slots (one slot per toolUseId; REPL calls
 * it from emitToolProgress). `clear` removes the slot. A background_hint for
 * a tool use that already shows one is a no-op; every other kind replaces the
 * slot with the newest event.
 */
export function reduceToolProgressSlots(
  prev: Map<string, ToolProgressEvent>,
  event: ToolProgressEvent,
): Map<string, ToolProgressEvent> {
  if (event.kind === 'clear') {
    if (!prev.has(event.toolUseId)) return prev
    const next = new Map(prev)
    next.delete(event.toolUseId)
    return next
  }
  const current = prev.get(event.toolUseId)
  if (event.kind === 'background_hint' && current?.kind === event.kind) {
    return prev
  }
  const next = new Map(prev)
  next.set(event.toolUseId, event)
  return next
}

/**
 * Drops the slots of the tool uses in `resolvedIds`, for tools that finished
 * without a `clear` event. Returns `prev` when nothing is dropped.
 */
export function dropResolvedSlots(
  prev: Map<string, ToolProgressEvent>,
  resolvedIds: ReadonlySet<string>,
): Map<string, ToolProgressEvent> {
  if (prev.size === 0) return prev
  let next: Map<string, ToolProgressEvent> | null = null
  for (const toolUseId of prev.keys()) {
    if (resolvedIds.has(toolUseId)) {
      if (next === null) next = new Map(prev)
      next.delete(toolUseId)
    }
  }
  return next ?? prev
}
