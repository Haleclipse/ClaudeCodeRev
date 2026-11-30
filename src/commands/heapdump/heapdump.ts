import {
  type MemoryDiagnostics,
  performHeapDump,
} from '../../utils/heapDumpService.js'

export async function call(): Promise<{ type: 'text'; value: string }> {
  const result = await performHeapDump()

  if (!result.success || !result.heapPath || !result.diagPath) {
    return {
      type: 'text',
      value: `Failed to create heap dump: ${result.error}`,
    }
  }

  const lines = [result.heapPath, result.diagPath]
  if (result.diagnostics) {
    lines.push('', formatDiagnosticsSummary(result.diagnostics))
  }
  lines.push(
    '',
    'Open the .heapsnapshot in Chrome DevTools → Memory → Load to inspect retainers.',
  )

  return {
    type: 'text',
    value: lines.join('\n'),
  }
}

function formatDiagnosticsSummary(diagnostics: MemoryDiagnostics): string {
  const { memoryUsage, resourceUsage, analysis } = diagnostics
  const otherExternal = memoryUsage.external - memoryUsage.arrayBuffers
  const unaccounted = Math.max(
    0,
    memoryUsage.rss - memoryUsage.heapTotal - memoryUsage.external,
  )
  const verdict =
    memoryUsage.heapTotal > memoryUsage.external + unaccounted
      ? '— most memory is JS heap (inspect the .heapsnapshot)'
      : '— most memory is native (NOT in the .heapsnapshot)'
  const leaks = analysis.potentialLeaks.length
    ? analysis.potentialLeaks.map(leak => `  ⚠ ${leak}`).join('\n')
    : '  (no obvious leak indicators)'
  return [
    `RSS ${formatGB(memoryUsage.rss)} (peak ${formatGB(resourceUsage.maxRSS)}) ${verdict}`,
    `  JS heap        ${formatGB(memoryUsage.heapTotal).padStart(8)}  in snapshot`,
    `  array buffers  ${formatGB(memoryUsage.arrayBuffers).padStart(8)}  not in snapshot`,
    `  other external ${formatGB(otherExternal).padStart(8)}  not in snapshot`,
    `  unaccounted    ${formatGB(unaccounted).padStart(8)}  not in snapshot (code/JIT/stacks/allocator)`,
    leaks,
  ].join('\n')
}

function formatGB(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`
}
