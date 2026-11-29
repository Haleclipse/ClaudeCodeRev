import { randomUUID } from 'crypto'
import { getSessionId } from '../../bootstrap/state.js'
import type { SDKMemoryRecallMessage } from '../../entrypoints/agentSdkTypes.js'
import { memoryScopeForPath } from '../memoryFileDetection.js'

/**
 * SDK system/memory_recall message for a relevant_memories attachment.
 * Synthesized results carry a `<synthesis:DIR>` path and their content;
 * selected memory files carry only the path.
 */

const SYNTHESIS_PATH_PREFIX = '<synthesis:'

/** The DIR inside a `<synthesis:DIR>` path; undefined for other paths. */
function getSynthesisDir(path: string): string | undefined {
  return path.startsWith(SYNTHESIS_PATH_PREFIX)
    ? path.slice(SYNTHESIS_PATH_PREFIX.length, -1)
    : undefined
}

/** Undefined for an empty list. */
export function buildMemoryRecallMessage(
  memories: ReadonlyArray<{ path: string; content: string }>,
): SDKMemoryRecallMessage | undefined {
  if (memories.length === 0) return undefined
  const synthesize = getSynthesisDir(memories[0]!.path) !== undefined
  return {
    type: 'system',
    subtype: 'memory_recall',
    mode: synthesize ? 'synthesize' : 'select',
    memories: memories.map(m => {
      const synthesisDir = getSynthesisDir(m.path)
      return {
        path: m.path,
        scope: memoryScopeForPath(synthesisDir ?? m.path) ?? 'personal',
        ...(synthesize && { content: m.content }),
      }
    }),
    uuid: randomUUID(),
    session_id: getSessionId(),
  }
}
