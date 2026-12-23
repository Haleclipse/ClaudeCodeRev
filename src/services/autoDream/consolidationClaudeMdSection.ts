// Gated; holds its initial value in this build.
const GATED_SECTION_LINES: string[] = []

// Gated; always false in this build.
function isGatedSectionEnabled(): boolean {
  return false
}

/**
 * Extra section spliced into the dream consolidation prompt, after the
 * CLAUDE.md reconciliation section (Phase 4). Empty string when the section is
 * off.
 */
export function buildClaudeMdGatedSection(): string {
  if (!isGatedSectionEnabled()) return ''
  return `
${GATED_SECTION_LINES.join('\n')}
`
}
