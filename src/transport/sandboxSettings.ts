/**
 * Folds the SDK `sandbox` option into the `--settings` argument passed to the
 * CLI subprocess.
 */

import type { SandboxSettings } from '@anthropic-ai/claude-agent-sdk'
import { jsonParse, jsonStringify } from '../utils/slowOperations.js'

/** Whether a settings value is an inline JSON object rather than a path. */
function isInlineSettingsJson(settings: string): boolean {
  const trimmed = settings.trim()
  return trimmed.startsWith('{') && trimmed.endsWith('}')
}

export function applySandboxToSettings(
  extraArgs: Record<string, string | null>,
  sandbox: SandboxSettings | undefined,
): Record<string, string | null> {
  const args = { ...extraArgs }
  if (sandbox) {
    // An enabled sandbox must not silently fall back to unsandboxed execution
    const sandboxConfig =
      sandbox.enabled === true && sandbox.failIfUnavailable === undefined
        ? { ...sandbox, failIfUnavailable: true }
        : sandbox
    const settings = args.settings
    if (settings && !isInlineSettingsJson(settings)) {
      throw new Error(
        'Cannot use both a settings file path and the sandbox option. Include the sandbox configuration in your settings file instead.',
      )
    }
    let merged: Record<string, unknown> = { sandbox: sandboxConfig }
    if (settings) {
      try {
        merged = {
          ...(jsonParse(settings) as Record<string, unknown>),
          sandbox: sandboxConfig,
        }
      } catch {}
    }
    args.settings = jsonStringify(merged)
  }
  return args
}
