import { readFileSync } from 'fs'
import { logEvent } from '../services/analytics/index.js'
import { registerCleanup } from './cleanupRegistry.js'
import { isSdkEntrypoint } from './entrypoint.js'
import { isBareMode } from './envUtils.js'

/**
 * Memory accounting for SDK and `-p` sessions: the peaks of this process, the
 * resident size of the children it started and what the registered owners say
 * they hold, reported once as `tengu_sdk_memory_summary` on exit.
 */

/** Highest values seen for this process. */
export type MemoryPeaks = {
  rss: number
  heapUsed: number
  external: number
}

type MemoryAttribution = () => { entries: number; bytes?: number }

const attributionProviders = new Map<string, MemoryAttribution>()

/** Reports `provider()` with the summary under `name`; a later call replaces it. */
export function registerMemoryAttribution(
  name: string,
  provider: MemoryAttribution,
): void {
  attributionProviders.set(name, provider)
}

/** Drops the registration under `name` if `provider` still holds it. */
export function unregisterMemoryAttribution(
  name: string,
  provider: MemoryAttribution,
): void {
  if (attributionProviders.get(name) === provider) {
    attributionProviders.delete(name)
  }
}

const CHILD_KINDS = ['bash_shell', 'mcp_stdio', 'lsp', 'other'] as const
type ChildKind = (typeof CHILD_KINDS)[number]

const childProcesses = new Map<
  number,
  { kind: ChildKind; peakRssBytes: number; dead: boolean }
>()
let childCount = 0
let pageSizeBytes: number | undefined
let cleanupRegistered = false
let summarySent = false
let unregisterCleanup: (() => void) | undefined

export function trackChildProcess(kind: ChildKind, pid: number): void {
  if (!isSdkEntrypoint() || isBareMode()) return
  if (!Number.isFinite(pid) || pid <= 0) return
  const child = childProcesses.get(pid)
  if (child && !child.dead) return
  childCount++
  childProcesses.set(pid, {
    kind,
    peakRssBytes: readChildRssBytes(pid) ?? 0,
    dead: false,
  })
}

export function markChildProcessExited(pid: number): void {
  const child = childProcesses.get(pid)
  if (child) child.dead = true
}

/** Raises the peaks of the live children; one that can't be read is dead. */
export function sampleChildProcessRss(): void {
  if (childProcesses.size === 0) return
  for (const [pid, child] of childProcesses) {
    if (child.dead) continue
    const rss = readChildRssBytes(pid)
    if (rss === undefined) child.dead = true
    else if (rss > child.peakRssBytes) child.peakRssBytes = rss
  }
}

function readChildRssBytes(_pid: number): number | undefined {
  if (process.platform !== 'linux') return undefined
  // Linux only; contents not visible.
  getPageSizeBytes()
  return undefined
}

/** Page size, derived from /proc/self/statm and the current resident size. */
function getPageSizeBytes(): number {
  if (pageSizeBytes !== undefined) return pageSizeBytes
  try {
    const statm = readFileSync('/proc/self/statm', 'utf8')
    const residentPages = Number(statm.split(' ')[1])
    pageSizeBytes =
      residentPages > 0
        ? Math.round(process.memoryUsage().rss / residentPages)
        : 4096
  } catch {
    pageSizeBytes = 4096
  }
  return pageSizeBytes
}

function buildMemorySummary(
  peaks: MemoryPeaks,
): Record<string, number | undefined> {
  const usage = process.memoryUsage()
  const summary: Record<string, number | undefined> = {
    uptime_s: Math.round(process.uptime()),
    final_rss_bytes: usage.rss,
    final_heap_used_bytes: usage.heapUsed,
    final_external_bytes: usage.external,
    final_array_buffers_bytes: usage.arrayBuffers,
    peak_rss_bytes: Math.max(peaks.rss, usage.rss),
    peak_heap_used_bytes: Math.max(peaks.heapUsed, usage.heapUsed),
    peak_external_bytes: Math.max(peaks.external, usage.external),
    constrained_memory_bytes: process.constrainedMemory?.() || undefined,
  }
  for (const [name, provider] of attributionProviders) {
    try {
      const attribution = provider()
      summary[`attr_${name}_entries`] = attribution.entries
      if (attribution.bytes !== undefined) {
        summary[`attr_${name}_bytes`] = attribution.bytes
      }
    } catch {}
  }
  sampleChildProcessRss()
  let childRssBytes = 0
  const rssByKind: Partial<Record<ChildKind, number>> = {}
  for (const child of childProcesses.values()) {
    childRssBytes += child.peakRssBytes
    rssByKind[child.kind] = (rssByKind[child.kind] ?? 0) + child.peakRssBytes
  }
  summary.child_count = childCount
  summary.child_rss_bytes_total = childRssBytes
  for (const kind of CHILD_KINDS) {
    if (rssByKind[kind] !== undefined) {
      summary[`child_${kind}_rss_bytes`] = rssByKind[kind]
    }
  }
  return summary
}

function sendMemorySummary(getPeaks: () => MemoryPeaks): void {
  if (summarySent) return
  summarySent = true
  try {
    logEvent('tengu_sdk_memory_summary', buildMemorySummary(getPeaks()))
  } catch {}
}

export function registerMemorySummaryOnExit(
  getPeaks: () => MemoryPeaks,
): void {
  if (cleanupRegistered) return
  cleanupRegistered = true
  unregisterCleanup = registerCleanup(
    () => sendMemorySummary(getPeaks) as unknown as Promise<void>,
  )
}
