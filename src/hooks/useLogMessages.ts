import { feature } from 'bun:bundle'
import type { UUID } from 'crypto'
import { useEffect, useRef } from 'react'
import { getCaps } from '../bootstrap/state.js'
import { useAppState } from '../state/appStoreContext.js'
import type { Message } from '../types/message.js'
import { isAgentSwarmsEnabled } from '../utils/agentSwarmsEnabled.js'
import {
  cleanMessagesForLogging,
  collectReplIds,
  isChainParticipant,
  isLoggableMessage,
  recordTranscript,
  transcriptCursorEnd,
} from '../utils/sessionStorage.js'
/* eslint-disable @typescript-eslint/no-require-imports */
const skillPrefetch = feature('EXPERIMENTAL_SKILL_SEARCH')
  ? (require('../services/skillSearch/prefetch.js') as typeof import('../services/skillSearch/prefetch.js'))
  : null
/* eslint-enable @typescript-eslint/no-require-imports */

/**
 * Hook that logs messages to the transcript
 * conversation ID that only changes when a new conversation is started.
 *
 * @param messages The current conversation messages
 * @param ignore When true, messages will not be recorded to the transcript
 * @param isLoading When true, messages are recorded only up to the first
 *   assistant message whose stop_reason is still null
 */
export function useLogMessages(
  messages: Message[],
  ignore: boolean = false,
  isLoading: boolean = false,
) {
  const teamContext = useAppState(s => s.teamContext)

  // messages is append-only between compactions, so track where we left off
  // and only pass the new tail to recordTranscript. Avoids O(n) filter+scan
  // on every setMessages (~20x/turn, so n=3000 was ~120k wasted iterations).
  const lastRecordedLengthRef = useRef(0)
  const lastParentUuidRef = useRef<UUID | undefined>(undefined)
  // First-uuid change = compaction or /clear rebuilt the array; length alone
  // can't detect this since post-compact [CB,summary,...keep,new] may be longer.
  const firstMessageUuidRef = useRef<UUID | undefined>(undefined)
  // The message the recorded prefix ended with, and whether it is one the
  // transcript records
  const lastRecordedTailUuidRef = useRef<string | undefined>(undefined)
  const isRecordedTailLoggableRef = useRef(true)
  // Guard against stale async .then() overwriting a fresher sync update when
  // an incremental render fires before the compaction .then() resolves.
  const callSeqRef = useRef(0)
  // REPL tool_use ids seen so far, accumulated slice by slice. REPL tool_use
  // and its tool_result land in separate render cycles, so the transform
  // needs ids from earlier slices; rescanning the full array each render
  // would defeat the incremental slicing above.
  const replIdsRef = useRef(new Set<string>())
  const scannedLengthRef = useRef(0)

  useEffect(() => {
    skillPrefetch?.initSessionLog()
  }, [])

  useEffect(() => {
    // The transcript of an attached cloud session is not written locally
    if (getCaps().transcriptSource === 'ccr-api') return
    if (ignore) {
      scannedLengthRef.current = messages.length
      return
    }

    const currentFirstUuid = messages[0]?.uuid as UUID | undefined
    const prevLength = lastRecordedLengthRef.current

    // First-render: firstMessageUuidRef is undefined. Compaction: first uuid changes.
    // Both are !isIncremental, but first-render sync-walk is safe (no messagesToKeep).
    const wasFirstRender = firstMessageUuidRef.current === undefined
    // The recorded prefix must still end with the same message, unless that
    // message is not recorded and nothing was added
    const isSameTail =
      prevLength === 0 ||
      messages[prevLength - 1]?.uuid === lastRecordedTailUuidRef.current ||
      (!isRecordedTailLoggableRef.current && prevLength === messages.length)
    const isIncremental =
      currentFirstUuid !== undefined &&
      !wasFirstRender &&
      currentFirstUuid === firstMessageUuidRef.current &&
      prevLength <= messages.length &&
      isSameTail
    // Same-head shrink: tombstone filter, rewind, snip, partial-compact.
    // Distinguished from compaction (first uuid changes) because the tail
    // is either an existing on-disk message or a fresh message that this
    // same effect's recordTranscript(fullArray) will write — see sync-walk
    // guard below.
    const isSameHeadShrink =
      currentFirstUuid !== undefined &&
      !wasFirstRender &&
      currentFirstUuid === firstMessageUuidRef.current &&
      prevLength > messages.length

    const startIndex = isIncremental ? prevLength : 0
    const scanFrom =
      isIncremental || wasFirstRender ? scannedLengthRef.current : startIndex
    const endIndex = transcriptCursorEnd(
      messages,
      Math.max(startIndex, scanFrom),
      isLoading,
    )
    if (!isIncremental) scannedLengthRef.current = endIndex
    const tail = messages[endIndex - 1]
    lastRecordedTailUuidRef.current = tail?.uuid
    isRecordedTailLoggableRef.current =
      tail === undefined || isLoggableMessage(tail)
    if (endIndex === startIndex) return

    // Full array on first call + after compaction: recordTranscript's own
    // O(n) dedup loop handles messagesToKeep interleaving correctly there.
    const slice =
      startIndex === 0 && endIndex === messages.length
        ? messages
        : messages.slice(startIndex, endIndex)
    const parentHint = isIncremental ? lastParentUuidRef.current : undefined
    // Full-array pass (first render / compaction / shrink) rebuilds the set.
    if (startIndex === 0) replIdsRef.current.clear()
    collectReplIds(slice, replIdsRef.current)

    // Fire and forget - we don't want to block the UI.
    const seq = ++callSeqRef.current
    void recordTranscript(
      slice,
      isAgentSwarmsEnabled()
        ? {
            teamName: teamContext?.teamName,
            agentName: teamContext?.selfAgentName,
          }
        : {},
      parentHint,
      replIdsRef.current,
    ).then(lastRecordedUuid => {
      // For compaction/full array case (!isIncremental): use the async return
      // value. After compaction, messagesToKeep in the array are skipped
      // (already in transcript), so the sync loop would find a wrong UUID.
      // Skip if a newer effect already ran (stale closure would overwrite the
      // fresher sync update from the subsequent incremental render).
      if (seq !== callSeqRef.current) return
      if (lastRecordedUuid && !isIncremental) {
        lastParentUuidRef.current = lastRecordedUuid
      }
    })

    // Sync-walk safe for: incremental (pure new-tail slice), first-render
    // (no messagesToKeep interleaving), and same-head shrink. Shrink is the
    // subtle one: the picked uuid is either already on disk (tombstone/rewind
    // — survivors were written before) or is being written by THIS effect's
    // recordTranscript(fullArray) call (snip boundary / partial-compact tail
    // — enqueueWrite ordering guarantees it lands before any later write that
    // chains to it). Without this, the ref stays stale at a tombstoned uuid:
    // the async .then() correction is raced out by the next effect's seq bump
    // on large sessions where recordTranscript(fullArray) is slow. Only the
    // compaction case (first uuid changed) remains unsafe — tail may be
    // messagesToKeep whose last-actually-recorded uuid differs. A same-head
    // array whose recorded tail was replaced also waits for the async value.
    if (isIncremental || wasFirstRender || isSameHeadShrink) {
      // Match EXACTLY what recordTranscript persists: cleanMessagesForLogging
      // applies both the isLoggableMessage filter and (for external users) the
      // REPL-strip + isVirtual-promote transform. Using the raw predicate here
      // would pick a UUID that the transform drops, leaving the parent hint
      // pointing at a message that never reached disk. Pass the accumulated
      // replId set as context — REPL tool_use and its tool_result land in
      // separate render cycles, so the slice alone can't pair them.
      const last = cleanMessagesForLogging(slice, replIdsRef.current).findLast(
        isChainParticipant,
      )
      if (last) lastParentUuidRef.current = last.uuid as UUID
    }

    lastRecordedLengthRef.current = endIndex
    firstMessageUuidRef.current = currentFirstUuid
  }, [
    messages,
    ignore,
    isLoading,
    teamContext?.teamName,
    teamContext?.selfAgentName,
  ])
}
