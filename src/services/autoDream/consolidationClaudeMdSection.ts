// Gated; holds its initial value.
const CLAUDE_MD_SECTION_LINES: string[] = []

// Gated; always false.
function isClaudeMdSectionEnabled(): boolean {
  return false
}

/**
 * Extra section spliced into the dream consolidation prompt, after the
 * CLAUDE.md reconciliation section (Phase 4). Empty string when the section is
 * off.
 */
export function buildClaudeMdGatedSection(): string {
  if (!isClaudeMdSectionEnabled()) return ''
  return `
${CLAUDE_MD_SECTION_LINES.join('\n')}
`
}
