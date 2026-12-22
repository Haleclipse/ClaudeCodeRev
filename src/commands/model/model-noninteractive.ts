import { COMMON_HELP_ARGS, COMMON_INFO_ARGS } from '../../constants/xml.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import type {
  LocalCommandResult,
  LocalJSXCommandContext,
} from '../../types/command.js'
import { MODEL_ALIASES } from '../../utils/model/aliases.js'
import { formatCurrentModelMessage, setModelFromArg } from './setModel.js'

const USAGE = `Usage: /model <name>. Available: ${MODEL_ALIASES.join(', ')}, default, or a full model ID.`

export async function call(
  args: string,
  context: LocalJSXCommandContext,
): Promise<LocalCommandResult> {
  const trimmed = args.trim()
  if (!trimmed || COMMON_INFO_ARGS.includes(trimmed)) {
    const appState = context.getAppState()
    return {
      type: 'text',
      value: `${formatCurrentModelMessage(appState)}\n${USAGE}`,
    }
  }
  if (COMMON_HELP_ARGS.includes(trimmed)) {
    return { type: 'text', value: USAGE }
  }
  logEvent('tengu_model_command_inline', {
    args: trimmed as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
  const result = await setModelFromArg(
    trimmed,
    context.getAppState,
    context.setAppState,
  )
  return { type: 'text', value: result.message }
}
