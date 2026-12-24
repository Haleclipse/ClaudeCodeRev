import { readdir, stat } from 'fs/promises'
import { extname, join } from 'path'
import { isFsInaccessible } from './errors.js'
import { readFileLines } from './fsOperations.js'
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

/** A subagent, skill or plugin and its percentage of the total cost */
export type UsageShare = {
  name: string
  pct: number
}

export type UsageSummary = {
  totalCost: number
  requestCount: number
  sessionCount: number
  behaviors: BehaviorStat[]
  agents: UsageShare[]
  skills: UsageShare[]
  plugins: UsageShare[]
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
  attributionAgent?: string
  attributionSkill?: string
  attributionPlugin?: string
}

type UsageAccumulator = {
  totalCost: number
  requestCount: number
  cacheMissCost: number
  cacheMissCount: number
  longCtxCost: number
  longCtxCount: number
  sessions: Map<
    string,
    { cost: number; subCost: number; subCount: number; hours: Set<number> }
  >
  buckets: Map<number, { sids: Set<string>; cost: number; count: number }>
  byAgent: Map<string, number>
  bySkill: Map<string, number>
  byPlugin: Map<string, number>
}

// Session files above this size are not read; they are reported instead
const MAX_SESSION_FILE_BYTES = 209715200
// Files read in parallel per batch
const FILE_READ_CONCURRENCY = 4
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
// Line pre-filters and field keys, matched against the bytes of each line
const encoder = new TextEncoder()
const ASSISTANT_LINE_MARKER = encoder.encode('"type":"assistant"')
const USAGE_MARKER = encoder.encode('"usage":{')
const TIMESTAMP_KEY = encoder.encode('"timestamp":"')
const SESSION_ID_KEY = encoder.encode('"sessionId":"')
const MODEL_KEY = encoder.encode('"model":"')
const REQUEST_ID_KEY = encoder.encode('"requestId":"')
const ID_KEY = encoder.encode('"id":"')
const MESSAGE_ID_PREFIX = encoder.encode('msg_')
const UUID_KEY = encoder.encode('"uuid":"')
const INPUT_TOKENS_KEY = encoder.encode('"input_tokens":')
const OUTPUT_TOKENS_KEY = encoder.encode('"output_tokens":')
const CACHE_CREATION_KEY = encoder.encode('"cache_creation_input_tokens":')
const CACHE_READ_KEY = encoder.encode('"cache_read_input_tokens":')
const SIDECHAIN_MARKER = encoder.encode('"isSidechain":true')
const SIDECHAIN_MARKER_SPACED = encoder.encode('"isSidechain": true')
const ATTRIBUTION_MARKER = encoder.encode('"attribution')
const ATTRIBUTION_AGENT_KEY = encoder.encode('"attributionAgent":"')
const ATTRIBUTION_SKILL_KEY = encoder.encode('"attributionSkill":"')
const ATTRIBUTION_PLUGIN_KEY = encoder.encode('"attributionPlugin":"')
// '"', '0' and '9'
const QUOTE_BYTE = 34
const DIGIT_ZERO_BYTE = 48
const DIGIT_NINE_BYTE = 57

/** Index of `needle` within [from, to) of `line`, or -1. */
function indexOfInRange(
  line: Buffer,
  needle: Uint8Array,
  from: number,
  to: number,
): number {
  const index = line.subarray(from, to).indexOf(needle)
  return index < 0 ? -1 : from + index
}

/** The string value that follows `key`, up to the next quote. */
function getStringField(
  line: Buffer,
  key: Uint8Array,
  from: number,
  to: number,
): string | undefined {
  const index = indexOfInRange(line, key, from, to)
  if (index < 0) return
  const start = index + key.length
  let end = start
  while (end < to && line[end] !== QUOTE_BYTE) end++
  return line.toString('utf8', start, end)
}

/** The first `"id"` value that starts with `msg_`. */
function getMessageId(
  line: Buffer,
  from: number,
  to: number,
): string | undefined {
  let pos = from
  while (true) {
    pos = indexOfInRange(line, ID_KEY, pos, to)
    if (pos < 0) return
    const start = pos + ID_KEY.length
    if (
      indexOfInRange(line, MESSAGE_ID_PREFIX, start, start + 4) === start
    ) {
      let end = start
      while (end < to && line[end] !== QUOTE_BYTE) end++
      return line.toString('utf8', start, end)
    }
    pos = start
  }
}

/** The decimal integer that follows `key`, or 0 when the key is absent. */
function getNumberField(
  line: Buffer,
  key: Uint8Array,
  from: number,
  to: number,
): number {
  const index = indexOfInRange(line, key, from, to)
  if (index < 0) return 0
  let pos = index + key.length
  let value = 0
  while (
    pos < to &&
    line[pos]! >= DIGIT_ZERO_BYTE &&
    line[pos]! <= DIGIT_NINE_BYTE
  ) {
    value = value * 10 + (line[pos]! - DIGIT_ZERO_BYTE)
    pos++
  }
  return value
}

function getModelTier(model: string | undefined): number {
  if (!model) return 3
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
  const weekStart = Date.now() - 7 * 24 * 60 * 60 * 1000
  const dayStart = Date.now() - 86400000
  const projectsDir = getProjectsDir()
  let projectDirs: string[]
  try {
    projectDirs = await readdir(projectsDir)
  } catch (error) {
    if (isFsInaccessible(error)) {
      return { day: emptySummary(), week: emptySummary(), oversizedFiles: [] }
    }
    throw error
  }
  const fileLists = await Promise.all(
    projectDirs.map(dir => listSessionFiles(join(projectsDir, dir))),
  )
  const files = fileLists.flat()
  const day = createAccumulator()
  const week = createAccumulator()
  const seen = new Set<string>()
  const oversizedFiles: string[] = []
  for (let i = 0; i < files.length; i += FILE_READ_CONCURRENCY) {
    const batch = files.slice(i, i + FILE_READ_CONCURRENCY)
    const results = await Promise.all(
      batch.map(file => readSessionFile(file, weekStart)),
    )
    for (let j = 0; j < results.length; j++) {
      const result = results[j]!
      if (result === 'oversized') {
        oversizedFiles.push(batch[j]!)
        continue
      }
      for (const rec of result) {
        if (rec.uuid) {
          if (seen.has(rec.uuid)) continue
          seen.add(rec.uuid)
        }
        addRecord(week, rec)
        if (rec.ts >= dayStart) addRecord(day, rec)
      }
    }
  }
  return { day: summarize(day), week: summarize(week), oversizedFiles }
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
  const records: UsageRecord[] = []
  try {
    for await (const line of readFileLines(file)) {
      const rec = parseUsageLine(line, 0, line.length, sinceMs)
      if (rec) records.push(rec)
    }
  } catch (error) {
    if (isFsInaccessible(error)) return records
    throw error
  }
  return records
}

/** The usage record of one transcript line, if it carries one in range. */
function parseUsageLine(
  line: Buffer,
  from: number,
  to: number,
  sinceMs: number,
): UsageRecord | undefined {
  if (indexOfInRange(line, ASSISTANT_LINE_MARKER, from, to) < 0) return
  if (indexOfInRange(line, USAGE_MARKER, from, to) < 0) return
  const timestamp = getStringField(line, TIMESTAMP_KEY, from, to)
  const sessionId = getStringField(line, SESSION_ID_KEY, from, to)
  if (!timestamp || !sessionId) return
  const ts = Date.parse(timestamp)
  if (Number.isNaN(ts) || ts < sinceMs) return
  const uncached = getNumberField(line, INPUT_TOKENS_KEY, from, to)
  const output = getNumberField(line, OUTPUT_TOKENS_KEY, from, to)
  const cacheCreate = getNumberField(line, CACHE_CREATION_KEY, from, to)
  const cached = getNumberField(line, CACHE_READ_KEY, from, to)
  if (uncached + output + cacheCreate + cached === 0) return
  const hasAttribution =
    indexOfInRange(line, ATTRIBUTION_MARKER, from, to) >= 0
  return {
    ts,
    sessionId,
    cached,
    cacheCreate,
    uncached,
    output,
    isSubagent:
      indexOfInRange(line, SIDECHAIN_MARKER, from, to) >= 0 ||
      indexOfInRange(line, SIDECHAIN_MARKER_SPACED, from, to) >= 0,
    modelTier: getModelTier(getStringField(line, MODEL_KEY, from, to)),
    uuid:
      getStringField(line, REQUEST_ID_KEY, from, to) ??
      getMessageId(line, from, to) ??
      getStringField(line, UUID_KEY, from, to) ??
      '',
    ...(hasAttribution && {
      attributionAgent: getStringField(line, ATTRIBUTION_AGENT_KEY, from, to),
      attributionSkill: getStringField(line, ATTRIBUTION_SKILL_KEY, from, to),
      attributionPlugin: getStringField(line, ATTRIBUTION_PLUGIN_KEY, from, to),
    }),
  }
}

function createAccumulator(): UsageAccumulator {
  return {
    totalCost: 0,
    requestCount: 0,
    cacheMissCost: 0,
    cacheMissCount: 0,
    longCtxCost: 0,
    longCtxCount: 0,
    sessions: new Map(),
    buckets: new Map(),
    byAgent: new Map(),
    bySkill: new Map(),
    byPlugin: new Map(),
  }
}

function addCost(
  costs: Map<string, number>,
  name: string | undefined,
  cost: number,
): void {
  if (name) costs.set(name, (costs.get(name) ?? 0) + cost)
}

function addRecord(acc: UsageAccumulator, rec: UsageRecord): void {
  const cost = getRequestCost(rec)
  acc.totalCost += cost
  acc.requestCount++
  if (rec.attributionAgent) {
    addCost(acc.byAgent, rec.attributionSkill ?? rec.attributionAgent, cost)
  } else {
    addCost(acc.bySkill, rec.attributionSkill, cost)
  }
  addCost(acc.byPlugin, rec.attributionPlugin, cost)
  const totalInput = rec.cached + rec.cacheCreate + rec.uncached
  if (rec.uncached > CACHE_MISS_UNCACHED_THRESHOLD) {
    acc.cacheMissCost += cost
    acc.cacheMissCount++
  }
  if (totalInput > LONG_CONTEXT_THRESHOLD) {
    acc.longCtxCost += cost
    acc.longCtxCount++
  }
  let session = acc.sessions.get(rec.sessionId)
  if (!session) {
    session = { cost: 0, subCost: 0, subCount: 0, hours: new Set() }
    acc.sessions.set(rec.sessionId, session)
  }
  session.cost += cost
  if (rec.isSubagent) {
    session.subCost += cost
    session.subCount++
  }
  session.hours.add(Math.floor(rec.ts / 3600000))
  const bucketKey = Math.floor(rec.ts / PARALLEL_WINDOW_MS)
  let bucket = acc.buckets.get(bucketKey)
  if (!bucket) {
    bucket = { sids: new Set(), cost: 0, count: 0 }
    acc.buckets.set(bucketKey, bucket)
  }
  bucket.sids.add(rec.sessionId)
  bucket.cost += cost
  bucket.count++
}

function summarize(acc: UsageAccumulator): UsageSummary {
  let parallelCost = 0
  let parallelCount = 0
  for (const bucket of acc.buckets.values()) {
    if (bucket.sids.size >= HIGH_PARALLEL_SESSIONS) {
      parallelCost += bucket.cost
      parallelCount += bucket.count
    }
  }
  let subagentCost = 0
  let subagentSessions = 0
  let cronCost = 0
  let cronSessions = 0
  for (const session of acc.sessions.values()) {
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
    { key: 'cache_miss', cost: acc.cacheMissCost, count: acc.cacheMissCount },
    { key: 'long_context', cost: acc.longCtxCost, count: acc.longCtxCount },
    { key: 'subagent_heavy', cost: subagentCost, count: subagentSessions },
    { key: 'high_parallel', cost: parallelCost, count: parallelCount },
    { key: 'cron', cost: cronCost, count: cronSessions },
  ]
  behaviors.sort((a, b) => b.cost - a.cost)
  return {
    totalCost: acc.totalCost,
    requestCount: acc.requestCount,
    sessionCount: acc.sessions.size,
    behaviors,
    agents: toShares(acc.byAgent, acc.totalCost),
    skills: toShares(acc.bySkill, acc.totalCost),
    plugins: toShares(acc.byPlugin, acc.totalCost),
  }
}

function emptySummary(): UsageSummary {
  return summarize(createAccumulator())
}

/** Percentages of the total cost, largest first; entries at 0% are dropped. */
function toShares(
  costs: Map<string, number>,
  totalCost: number,
): UsageShare[] {
  if (costs.size === 0 || totalCost === 0) return []
  return [...costs.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([name, cost]) => ({
      name,
      pct: Math.round((cost / totalCost) * 100),
    }))
    .filter(share => share.pct > 0)
}
