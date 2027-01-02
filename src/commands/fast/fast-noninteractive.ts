import type {
  LocalCommandResult,
  LocalJSXCommandContext,
} from '../../types/command.js'
import {
  getFastModeUnavailableReason,
  isFastModeEnabled,
  prefetchFastModeStatus,
} from '../../utils/fastMode.js'
import { handleFastModeShortcut } from './fastModeShortcut.js'

export async function call(
  args: string,
  context: LocalJSXCommandContext,
): Promise<LocalCommandResult> {
  if (!isFastModeEnabled()) {
    return {
      type: 'text',
      value: getFastModeUnavailableReason() ?? 'Fast mode is not available',
    }
  }

  await prefetchFastModeStatus()

  const arg = args.trim().toLowerCase()
  let enable: boolean
  if (arg === 'on') enable = true
  else if (arg === 'off') enable = false
  else if (arg === '') enable = !context.options.fastMode
  else {
    return {
      type: 'text',
      value: `Unknown argument "${arg}". Use: /fast [on|off]`,
    }
  }
  return {
    type: 'text',
    value: await handleFastModeShortcut(
      enable,
      context.getAppState,
      context.setAppState,
      'bridge',
    ),
  }
}
