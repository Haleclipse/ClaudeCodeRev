import { stat } from 'fs/promises'
import { getSessionId } from '../bootstrap/state.js'
import type { AgentId } from '../types/ids.js'
import { logForDebugging } from '../utils/debug.js'
import { isENOENT } from '../utils/errors.js'
import { readLinesReverse } from '../utils/fsOperations.js'
import { isCompactBoundaryMessage } from '../utils/messages.js'
import { getAgentTranscriptPath } from '../utils/sessionPaths.js'
import {
  getTranscriptPathForSession,
  isTranscriptMessage,
} from '../utils/sessionStorage.js'
import { SKIP_PRECOMPACT_THRESHOLD } from '../utils/sessionStoragePortable.js'
import { jsonParse } from '../utils/slowOperations.js'
import type { Entry } from '../types/logs.js'
import type { SystemCompactBoundaryMessage } from '../types/message.js'
import type {
  InternalEventReaders,
  InternalEventWriter,
} from './replBridgeTransport.js'

/**
 * Persistence sync for Remote Control session persistence.
 *
 * When a CCR v2 transport comes up, the server may be missing transcript
 * entries written locally while no internal-event writer was installed
 * (before the bridge connected, or across a reconnect). Before the writer is
 * installed, compare the server's internal events since the last compaction
 * with the local main-session and subagent transcripts and upload whatever
 * the server doesn't have yet.
 */

type UploadableEntry = Record<string, unknown> & { type: string; uuid: string }

// Most recently modified subagent transcripts synced per session.
const MAX_SYNCED_SUBAGENT_TRANSCRIPTS = 20

export async function syncTranscriptToServer(
  write: InternalEventWriter,
  readers: InternalEventReaders,
  subagentIds: string[],
): Promise<{ uploadedMain: number; uploadedSubagents: number }> {
  const [mainEvents, subagentEvents] = await Promise.all([
    readers.readMain(),
    readers.readSubagents(),
  ])
  const serverUuids = new Set<string>()
  for (const event of mainEvents ?? []) {
    const uuid = event.payload.uuid
    if (typeof uuid === 'string') serverUuids.add(uuid)
  }
  for (const event of subagentEvents ?? []) {
    const uuid = event.payload.uuid
    if (typeof uuid === 'string') serverUuids.add(uuid)
  }
  logForDebugging(
    `[persistence-sync] Server has ${serverUuids.size} events since compaction`,
  )

  // Fire-and-forget: the writer queues; a failed upload is only logged.
  const onWriteError = (err: unknown) => {
    logForDebugging(`[persistence-sync] Write failed: ${err}`)
  }

  const mainEntries = await readEntriesMissingOnServer(
    getTranscriptPathForSession(getSessionId()),
    serverUuids,
  )
  for (const entry of mainEntries) {
    write('transcript', entry, {
      ...(isCompactBoundaryMessage(entry as never) && {
        isCompaction: true,
        preservedEventIds: (entry as unknown as SystemCompactBoundaryMessage)
          .compactMetadata!.preservedMessages?.uuids,
      }),
    }).catch(onWriteError)
  }

  let uploadedSubagents = 0
  for (const { agentId, path } of await selectRecentSubagentTranscripts(
    subagentIds,
  )) {
    const entries = await readEntriesMissingOnServer(path, serverUuids)
    for (const entry of entries) {
      write('transcript', entry, {
        ...(isCompactBoundaryMessage(entry as never) && {
          isCompaction: true,
          preservedEventIds: (entry as unknown as SystemCompactBoundaryMessage)
            .compactMetadata!.preservedMessages?.uuids,
        }),
        agentId,
      }).catch(onWriteError)
    }
    uploadedSubagents += entries.length
  }

  logForDebugging(
    `[persistence-sync] Uploaded ${mainEntries.length} main + ${uploadedSubagents} subagent entries`,
  )
  return { uploadedMain: mainEntries.length, uploadedSubagents }
}

async function selectRecentSubagentTranscripts(agentIds: string[]) {
  const transcripts = await Promise.all(
    agentIds.map(async agentId => {
      const path = getAgentTranscriptPath(agentId as AgentId)
      try {
        const stats = await stat(path)
        return { agentId, path, size: stats.size, mtimeMs: stats.mtimeMs }
      } catch {
        return null
      }
    }),
  )
  return transcripts
    .filter(entry => entry !== null)
    .filter(entry => entry.size <= SKIP_PRECOMPACT_THRESHOLD)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, MAX_SYNCED_SUBAGENT_TRANSCRIPTS)
}

/**
 * Uploadable entries after the last compact boundary in a transcript file
 * whose uuid the server doesn't have, read backwards from the end of the file
 * up to that boundary. Missing files yield nothing.
 */
async function readEntriesMissingOnServer(
  path: string,
  serverUuids: Set<string>,
): Promise<UploadableEntry[]> {
  const entries: UploadableEntry[] = []
  try {
    for await (const line of readLinesReverse(path)) {
      let parsed: unknown
      try {
        parsed = jsonParse(line)
      } catch {
        continue
      }
      if (!isUploadableEntry(parsed)) continue
      if (isCompactBoundaryMessage(parsed as never)) break
      if (!serverUuids.has(parsed.uuid)) entries.push(parsed)
    }
  } catch (e) {
    if (isENOENT(e)) return []
    throw e
  }
  return entries.reverse()
}

// Transcript messages with a uuid are forwarded as internal events.
function isUploadableEntry(value: unknown): value is UploadableEntry {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    'uuid' in value &&
    typeof value.uuid === 'string' &&
    isTranscriptMessage(value as Entry)
  )
}
