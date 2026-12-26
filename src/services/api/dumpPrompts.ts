import type { ClientOptions } from '@anthropic-ai/sdk'
import { createHash } from 'crypto'
import { promises as fs } from 'fs'
import { dirname, join } from 'path'
import { getSessionId } from 'src/bootstrap/state.js'
import { getClaudeConfigHomeDir } from '../../utils/envUtils.js'
import { jsonParse } from '../../utils/slowOperations.js'

function hashString(str: string): string {
  return createHash('sha256').update(str).digest('hex')
}

// Request body field names
const REQUEST_FIELDS = [
  'model',
  'system',
  'tools',
  'max_tokens',
  'thinking',
  'output_config',
  'context_management',
  'metadata',
]

// Cache last few API requests for ant users (e.g., for /issue command)
const MAX_CACHED_REQUESTS = 5
const cachedApiRequests: Array<{ timestamp: string; request: unknown }> = []

type DumpState = {
  initialized: boolean
  lastInitDataHash: string
  // Set while a deferred dump is pending; requests made meanwhile are skipped
  dumpInFlight: boolean
}

// Track state per session to avoid duplicating data
const dumpState = new Map<string, DumpState>()

export function getLastApiRequests(): Array<{
  timestamp: string
  request: unknown
}> {
  return [...cachedApiRequests]
}

export function clearApiRequestCache(): void {
  cachedApiRequests.length = 0
}

export function clearDumpState(agentIdOrSessionId: string): void {
  dumpState.delete(agentIdOrSessionId)
}

export function clearAllDumpState(): void {
  dumpState.clear()
}

export function addApiRequestToCache(requestData: unknown): void {
  if (process.env.USER_TYPE !== 'ant') return
  cachedApiRequests.push({
    timestamp: new Date().toISOString(),
    request: requestData,
  })
  if (cachedApiRequests.length > MAX_CACHED_REQUESTS) {
    cachedApiRequests.shift()
  }
}

export function getDumpPromptsPath(agentIdOrSessionId?: string): string {
  return join(
    getClaudeConfigHomeDir(),
    'dump-prompts',
    `${agentIdOrSessionId ?? getSessionId()}.jsonl`,
  )
}

function appendToFile(filePath: string, line: string): void {
  fs.mkdir(dirname(filePath), { recursive: true })
    .then(() => fs.appendFile(filePath, line + '\n'))
    .catch(() => {})
}

function dumpRequest(
  body: string,
  ts: string,
  state: DumpState,
  filePath: string,
): void {
  try {
    if (process.env.USER_TYPE !== 'ant') return
    const req = jsonParse(body) as Record<string, unknown>
    addApiRequestToCache(req)
    // Gated; contents not visible.
    void [hashString, appendToFile, REQUEST_FIELDS]
  } catch {
    // Ignore parsing errors
  } finally {
    state.dumpInFlight = false
  }
}

export function createDumpPromptsFetch(
  agentIdOrSessionId: string,
): ClientOptions['fetch'] {
  const filePath = getDumpPromptsPath(agentIdOrSessionId)

  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const state = dumpState.get(agentIdOrSessionId) ?? {
      initialized: false,
      lastInitDataHash: '',
      dumpInFlight: false,
    }
    dumpState.set(agentIdOrSessionId, state)

    if (init?.method === 'POST' && init.body && !state.dumpInFlight) {
      state.dumpInFlight = true
      const timestamp = new Date().toISOString()
      // Defer so the dump doesn't block the actual API call — this is debug
      // tooling for /issue, not on the critical path.
      setImmediate(dumpRequest, init.body as string, timestamp, state, filePath)
    }

    // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
    return globalThis.fetch(input, init)
  }
}
