/**
 * User-Agent string helpers.
 *
 * Kept dependency-free so SDK-bundled code (bridge, cli/transports) can
 * import without pulling in auth.ts and its transitive dependency tree.
 */

export function getClaudeCodeUserAgent(): string {
  return `claude-code/${MACRO.VERSION}`
}

/** getClaudeCodeUserAgent() followed by `/<suffix>`. */
export function getClaudeCodeUserAgentWithSuffix(suffix: string): string {
  return `${getClaudeCodeUserAgent()}/${suffix}`
}

/**
 * Identify Claude Code to child processes through AI_AGENT. A value set by
 * someone else is kept.
 */
export function setAiAgentEnv(): void {
  if (
    !process.env.AI_AGENT ||
    process.env.AI_AGENT.startsWith('claude-code/')
  ) {
    process.env.AI_AGENT = getClaudeCodeUserAgentWithSuffix('harness')
  }
}
