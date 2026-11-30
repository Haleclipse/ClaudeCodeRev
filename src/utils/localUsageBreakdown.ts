import { readdir, readFile, stat } from 'fs/promises'
import { extname, join } from 'path'
import { isFsInaccessible } from './errors.js'
import { getProjectsDir } from './sessionStoragePortable.js'

export type BehaviorKey =
  | 'cache_miss'
  | 'long_context'
  | 'subagent_heavy'
  | 'high_parallel'
  | 'cron'

export type BehaviorStat = {
  key: BehaviorKey
  cost: number
  count: number
}

export type UsageSummary = {
  totalCost: number
  requestCount: number
  sessionCount: number
  behaviors: BehaviorStat[]
}

export type UsageScanResult = {
  day: UsageSummary
  week: UsageSummary
  oversizedFiles: string[]
}

type UsageRecord = {
  ts: number
  sessionId: string
  cached: number
  cacheCreate: number
  uncached: number
  output: number
  isSubagent: boolean
  modelTier: number
  uuid: string
}

function getModelTier(model: string): number {
  const lower = model.toLowerCase()
  if (lower.includes('opus')) return 5
  if (lower.includes('haiku')) return 1
  return 3
}

function getRequestCost(rec: UsageRecord): number {
  return (
    (rec.cached + rec.uncached * 10 + rec.cacheCreate * 12.5 + rec.output * 50) *
    rec.modelTier
  )
}

/**
 * Scan every project's session transcripts (including subagent transcripts)
 * from the last 7 days and aggregate them for the last 24h and the last 7d.
 */
export async function scanLocalUsage(): Promise<UsageScanResult> {
  const { records, oversizedFiles } = await collectRecords(7)
  const dayStart = Date.now() - 86400000
  return {
    day: aggregate(records.filter(rec => rec.ts >= dayStart)),
    week: aggregate(records),
    oversizedFiles,
  }
}

async function collectRecords(
  days: number,
): Promise<{ records: UsageRecord[]; oversizedFiles: string[] }> {
  const sinceMs = Date.now() - days * 24 * 60 * 60 * 1000
  const projectsDir = getProjectsDir()
  let projectDirs: string[]
  try {
    projectDirs = await readdir(projectsDir)
  } catch (error) {
    if (isFsInaccessible(error)) return { records: [], oversizedFiles: [] }
    throw error
  }
  const fileLists = await Promise.all(
    projectDirs.map(dir => listSessionFiles(join(projectsDir, dir))),
  )
  const files = fileLists.flat()
  const records: UsageRecord[] = []
  const oversizedFiles: string[] = []
  for (let i = 0; i < files.length; i += FILE_READ_CONCURRENCY) {
    const batch = files.slice(i, i + FILE_READ_CONCURRENCY)
    const results = await Promise.all(
      batch.map(file => readSessionFile(file, sinceMs)),
    )
    for (let j = 0; j < results.length; j++) {
      const result = results[j]!
      if (result === 'oversized') oversizedFiles.push(batch[j]!)
      else for (const rec of result) records.push(rec)
    }
  }
  return { records: dedupeByUuid(records), oversizedFiles }
}

async function listSessionFiles(projectDir: string): Promise<string[]> {
  let entries
  try {
    entries = await readdir(projectDir, { withFileTypes: true })
  } catch (error) {
    if (isFsInaccessible(error)) return []
    throw error
  }
  const files: string[] = []
  const sessionDirs: string[] = []
  for (const entry of entries) {
    if (entry.isFile() && extname(entry.name) === '.jsonl') {
      files.push(join(projectDir, entry.name))
    } else if (entry.isDirectory()) {
      sessionDirs.push(entry.name)
    }
  }
  const subagentFiles = await Promise.all(
    sessionDirs.map(async dir => {
      const subagentsDir = join(projectDir, dir, 'subagents')
      try {
        const entries = await readdir(subagentsDir, { recursive: true })
        return entries
          .filter(file => extname(file) === '.jsonl')
          .map(file => join(subagentsDir, file))
      } catch (error) {
        if (isFsInaccessible(error)) return []
        throw error
      }
    }),
  )
  for (const group of subagentFiles) {
    for (const file of group) files.push(file)
  }
  return files
}

async function readSessionFile(
  file: string,
  sinceMs: number,
): Promise<UsageRecord[] | 'oversized'> {
  let fileStat
  try {
    fileStat = await stat(file)
  } catch (error) {
    if (isFsInaccessible(error)) return []
    throw error
  }
  if (!fileStat.isFile() || fileStat.mtimeMs < sinceMs) return []
  if (fileStat.size > MAX_SESSION_FILE_BYTES) return 'oversized'
  let content: string
  try {
    content = await readFile(file, 'utf-8')
  } catch (error) {
    if (isFsInaccessible(error)) return []
    throw error
  }
  const records: UsageRecord[] = []
  let pos = 0
  while (pos < content.length) {
    let end = content.indexOf('\n', pos)
    if (end === -1) end = content.length
    const line = content.slice(pos, end)
    pos = end + 1
    if (!line.includes(ASSISTANT_LINE_MARKER) || !line.includes(USAGE_MARKER))
      continue
    const tsMatch = TIMESTAMP_RE.exec(line)
    const sessionIdMatch = SESSION_ID_RE.exec(line)
    if (!tsMatch || !sessionIdMatch) continue
    const ts = Date.parse(tsMatch[1]!)
    if (Number.isNaN(ts) || ts < sinceMs) continue
    const uncached = Number(INPUT_TOKENS_RE.exec(line)?.[1] ?? 0)
    const output = Number(OUTPUT_TOKENS_RE.exec(line)?.[1] ?? 0)
    const cacheCreate = Number(CACHE_CREATION_RE.exec(line)?.[1] ?? 0)
    const cached = Number(CACHE_READ_RE.exec(line)?.[1] ?? 0)
    if (uncached + output + cacheCreate + cached === 0) continue
    records.push({
      ts,
      sessionId: sessionIdMatch[1]!,
      cached,
      cacheCreate,
      uncached,
      output,
      isSubagent: isSubagentLine(line),
      modelTier: getModelTier(MODEL_RE.exec(line)?.[1] ?? ''),
      uuid:
        REQUEST_ID_RE.exec(line)?.[1] ??
        MESSAGE_ID_RE.exec(line)?.[1] ??
        UUID_RE.exec(line)?.[1] ??
        '',
    })
  }
  return records
}

function dedupeByUuid(records: UsageRecord[]): UsageRecord[] {
  const seen = new Set<string>()
  const result: UsageRecord[] = []
  for (const rec of records) {
    if (rec.uuid && seen.has(rec.uuid)) continue
    if (rec.uuid) seen.add(rec.uuid)
    result.push(rec)
  }
  return result
}

function isSubagentLine(line: string): boolean {
  return (
    line.includes('"isSidechain":true') || line.includes('"isSidechain": true')
  )
}

function aggregate(records: UsageRecord[]): UsageSummary {
  let totalCost = 0
  let cacheMissCost = 0
  let cacheMissCount = 0
  let longContextCost = 0
  let longContextCount = 0
  const sessions = new Map<
    string,
    { cost: number; subCost: number; subCount: number; hours: Set<number> }
  >()
  const windows = new Map<
    number,
    { sids: Set<string>; cost: number; count: number }
  >()
  for (const rec of records) {
    const cost = getRequestCost(rec)
    totalCost += cost
    const totalInput = rec.cached + rec.cacheCreate + rec.uncached
    if (rec.uncached > CACHE_MISS_UNCACHED_THRESHOLD) {
      cacheMissCost += cost
      cacheMissCount++
    }
    if (totalInput > LONG_CONTEXT_THRESHOLD) {
      longContextCost += cost
      longContextCount++
    }
    let session = sessions.get(rec.sessionId)
    if (!session) {
      session = { cost: 0, subCost: 0, subCount: 0, hours: new Set() }
      sessions.set(rec.sessionId, session)
    }
    session.cost += cost
    if (rec.isSubagent) {
      session.subCost += cost
      session.subCount++
    }
    session.hours.add(Math.floor(rec.ts / 3600000))
    const windowKey = Math.floor(rec.ts / PARALLEL_WINDOW_MS)
    let window = windows.get(windowKey)
    if (!window) {
      window = { sids: new Set(), cost: 0, count: 0 }
      windows.set(windowKey, window)
    }
    window.sids.add(rec.sessionId)
    window.cost += cost
    window.count++
  }
  let parallelCost = 0
  let parallelCount = 0
  for (const window of windows.values()) {
    if (window.sids.size >= HIGH_PARALLEL_SESSIONS) {
      parallelCost += window.cost
      parallelCount += window.count
    }
  }
  let subagentCost = 0
  let subagentSessions = 0
  let cronCost = 0
  let cronSessions = 0
  for (const session of sessions.values()) {
    if (
      session.subCount >= MIN_SUBAGENT_REQUESTS ||
      (session.cost > 0 && session.subCost / session.cost > SUBAGENT_COST_SHARE)
    ) {
      subagentCost += session.cost
      subagentSessions++
    }
    if (session.hours.size >= CRON_MIN_ACTIVE_HOURS) {
      cronCost += session.cost
      cronSessions++
    }
  }
  const behaviors: BehaviorStat[] = [
    { key: 'cache_miss', cost: cacheMissCost, count: cacheMissCount },
    { key: 'long_context', cost: longContextCost, count: longContextCount },
    { key: 'subagent_heavy', cost: subagentCost, count: subagentSessions },
    { key: 'high_parallel', cost: parallelCost, count: parallelCount },
    { key: 'cron', cost: cronCost, count: cronSessions },
  ]
  behaviors.sort((a, b) => b.cost - a.cost)
  return {
    totalCost,
    requestCount: records.length,
    sessionCount: sessions.size,
    behaviors,
  }
}

// Session files above this size are not read; they are reported instead
const MAX_SESSION_FILE_BYTES = 209715200
// Files read in parallel per batch
const FILE_READ_CONCURRENCY = 16
// cache_miss: uncached input of a single request above this
const CACHE_MISS_UNCACHED_THRESHOLD = 1e5
// long_context: total input (cached + cache-create + uncached) above this
const LONG_CONTEXT_THRESHOLD = 150000
// subagent_heavy: a session with at least this many subagent requests ...
const MIN_SUBAGENT_REQUESTS = 3
// ... or whose subagent share of the session's cost is above this
const SUBAGENT_COST_SHARE = 0.5
// high_parallel: requests are bucketed into windows of this length (5 min)
const PARALLEL_WINDOW_MS = 300000
// high_parallel: at least this many sessions in the same window
const HIGH_PARALLEL_SESSIONS = 4
// cron: a session active in at least this many distinct hours
const CRON_MIN_ACTIVE_HOURS = 8
// Line pre-filters before the per-field regexes run
const ASSISTANT_LINE_MARKER = '"type":"assistant"'
const USAGE_MARKER = '"usage":{'
const TIMESTAMP_RE = /"timestamp":"([^"]+)"/
const SESSION_ID_RE = /"sessionId":"([^"]+)"/
const MODEL_RE = /"model":"([^"]+)"/
const REQUEST_ID_RE = /"requestId":"([^"]+)"/
const MESSAGE_ID_RE = /"id":"(msg_[^"]+)"/
const UUID_RE = /"uuid":"([^"]+)"/
const INPUT_TOKENS_RE = /"input_tokens":(\d+)/
const OUTPUT_TOKENS_RE = /"output_tokens":(\d+)/
const CACHE_CREATION_RE = /"cache_creation_input_tokens":(\d+)/
const CACHE_READ_RE = /"cache_read_input_tokens":(\d+)/
