import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import {
  isAutoCompactEnabled,
  parseAutoCompactWindow,
  resolveAutoCompactWindow,
} from '../../services/compact/autoCompact.js'
import type {
  LocalCommandCall,
  LocalJSXCommandContext,
} from '../../types/command.js'
import { formatTokens } from '../../utils/format.js'
import {
  getInitialSettings,
  updateSettingsForSource,
} from '../../utils/settings/settings.js'

/** `/autocompact` with no argument: current window, where it comes from, and what it means. */
function describeAutoCompactWindow(
  model: string,
  autoCompactWindow: number | undefined,
): string {
  const { window, configured, source } = resolveAutoCompactWindow(
    model,
    autoCompactWindow,
  )
  const cappedNote =
    configured > window ? ` · capped to ${formatTokens(window)} by model` : ''
  const windowText =
    source === 'auto'
      ? 'auto'
      : source === 'env'
        ? `${formatTokens(configured)} tokens (from CLAUDE_CODE_AUTO_COMPACT_WINDOW)${cappedNote}`
        : `${formatTokens(configured)} tokens (from settings)${cappedNote}`
  const lines = [`Auto-compact window: ${windowText}`]
  if (!isAutoCompactEnabled()) {
    lines.push('Auto-compact is currently disabled (see /config)')
  }
  lines.push(
    "Auto-compact summarizes the conversation when context usage approaches this limit. The actual threshold is the minimum of this setting and your model's maximum context window.",
  )
  lines.push(
    'The auto setting picks a window tuned for your model and is strongly recommended for the best cost and performance.',
  )
  if (source !== 'auto') {
    lines.push(
      'Overriding auto may result in high token usage, especially when resuming long sessions.',
    )
  }
  return lines.join('\n')
}

/**
 * Applies a `/autocompact <arg>` value: a window size ("500k", "200000",
 * "200") or auto (also reset/unset/default). Writes
 * userSettings.autoCompactWindow, mirrors the effective value into AppState,
 * and returns the message to show. Refuses while
 * CLAUDE_CODE_AUTO_COMPACT_WINDOW decides the window, since that would win
 * anyway.
 */
export function applyAutoCompactWindow(
  arg: string,
  context: LocalJSXCommandContext,
): string {
  const model = context.options.mainLoopModel
  if (resolveAutoCompactWindow(model, undefined).source === 'env') {
    return 'CLAUDE_CODE_AUTO_COMPACT_WINDOW is set and takes precedence. Unset it to change this setting.'
  }
  const normalized = arg.trim().toLowerCase()
  const isReset =
    normalized === 'reset' || normalized === 'unset' || normalized === 'default'
  const requested = isReset ? 'auto' : parseAutoCompactWindow(normalized)
  if (requested === undefined) {
    return `Couldn't parse '${arg}'. Expected 'auto' or 100k–1M tokens (e.g. 500k, 200000, or 200 as shorthand)`
  }

  const tokens = requested === 'auto' ? undefined : requested
  const { error } = updateSettingsForSource('userSettings', {
    autoCompactWindow: tokens,
  })
  if (error) {
    return `Couldn't save setting: ${error.message}`
  }

  // A higher-priority settings source (or the env var) may still override
  // what we just wrote to userSettings
  const effectiveSetting = getInitialSettings().autoCompactWindow
  const { window, source } = resolveAutoCompactWindow(model, effectiveSetting)
  const overridden = source === 'env' || effectiveSetting !== tokens
  const nextSetting = overridden ? effectiveSetting : tokens
  context.setAppState(prev =>
    prev.autoCompactWindow === nextSetting
      ? prev
      : { ...prev, autoCompactWindow: nextSetting },
  )
  logEvent('tengu_autocompact_command', {
    action: (requested === 'auto'
      ? 'auto'
      : 'set') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    ...(tokens !== undefined && { tokens }),
  })

  if (requested === 'auto') {
    return overridden
      ? `Auto-compact window set to auto in settings, but a higher-priority override is active (${formatTokens(window)} tokens)`
      : 'Auto-compact window set to auto'
  }
  let note = ''
  if (overridden) {
    note = `, but a higher-priority override is active (${formatTokens(window)} tokens)`
  } else if (window < requested) {
    note = ` (capped to model limit of ${formatTokens(window)})`
  }
  return `Auto-compact window set to ${formatTokens(requested)} tokens${note}`
}

export const call: LocalCommandCall = async (args, context) => {
  const trimmed = args.trim()
  if (!trimmed) {
    return {
      type: 'text',
      value: describeAutoCompactWindow(
        context.options.mainLoopModel,
        context.getAppState().autoCompactWindow,
      ),
    }
  }
  return { type: 'text', value: applyAutoCompactWindow(trimmed, context) }
}
