/**
 * User-Agent string helpers.
 *
 * Kept dependency-free so SDK-bundled code (bridge, cli/transports) can
 * import without pulling in auth.ts and its transitive dependency tree.
 */

export function getClaudeCodeUserAgent(): string {
  return `claude-code/${MACRO.VERSION}`
}

/** AI_AGENT value: `claude-code_<version, dots as dashes>_<suffix>` */
export function getAiAgentName(suffix: string): string {
  return `claude-code_${MACRO.VERSION.replace(/\./g, '-')}_${suffix}`
}

/**
 * Identify Claude Code to child processes through AI_AGENT. A value set by
 * someone else is kept.
 */
export function setAiAgentEnv(): void {
  // Values of our own, in this or the older slash format, are replaced
  if (
    !process.env.AI_AGENT ||
    process.env.AI_AGENT.startsWith('claude-code_') ||
    process.env.AI_AGENT.startsWith('claude-code/')
  ) {
    process.env.AI_AGENT = getAiAgentName('harness')
  }
}
