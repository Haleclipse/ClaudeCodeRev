// Side-effect import; no visible usage in this build.
import '../analytics/growthbook.js'

// Gated; holds its initial value in this build.
const GATED_SECTION_LINES: string[] = []

// Gated; always false in this build.
function isGatedSectionEnabled(): boolean {
  return false
}

/**
 * Extra section spliced into the dream consolidation prompt (Phase 2).
 * Empty string when the section is off.
 */
export function buildGatedConsolidationSection(): string {
  if (!isGatedSectionEnabled()) return ''
  return `
${GATED_SECTION_LINES.join('\n')}
`
}
