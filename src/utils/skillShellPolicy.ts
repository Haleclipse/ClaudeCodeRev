import { isEnvTruthy } from './envUtils.js'
import { maskInlineCode } from './maskInlineCode.js'
import { getSettings_DEPRECATED, getSettingsForSource } from './settings/settings.js'

// Same block / inline syntax promptShellExecution executes, without the
// capture groups.
const BLOCK_PATTERN = /```!\s*\n?[\s\S]*?\n?```/g
const INLINE_PATTERN = /(?<=^|\s)!`[^`]+`/gm

export const SHELL_EXECUTION_DISABLED_PLACEHOLDER =
  '[shell command execution disabled by policy]'

/**
 * Always disabled in Cowork. Otherwise disableSkillShellExecution: managed
 * (policySettings) value first, then the merged settings.
 */
export function isSkillShellExecutionDisabled(): boolean {
  if (isEnvTruthy(process.env.CLAUDE_CODE_IS_COWORK)) {
    return true
  }
  if (getSettingsForSource('policySettings')?.disableSkillShellExecution === true) {
    return true
  }
  return getSettings_DEPRECATED().disableSkillShellExecution === true
}

/** Replace ```! blocks and !`…` inline commands with the placeholder. */
export function replaceShellCommandsWithPlaceholder(content: string): string {
  let result = content.replace(BLOCK_PATTERN, SHELL_EXECUTION_DISABLED_PLACEHOLDER)
  if (result.includes('!`')) {
    // Matched with inline code spans blanked, replaced from the last match so
    // that earlier indexes stay valid
    const masked = maskInlineCode(result)
    for (const match of [...masked.matchAll(INLINE_PATTERN)].reverse()) {
      result =
        result.slice(0, match.index) +
        SHELL_EXECUTION_DISABLED_PLACEHOLDER +
        result.slice(match.index + match[0].length)
    }
  }
  return result
}
