import { COMMON_HELP_ARGS } from '../../constants/xml.js'
import { getEffortValue } from '../../utils/contextLayers.js'
import type {
  LocalCommandResult,
  LocalJSXCommandContext,
} from '../../types/command.js'
import {
  getDefaultMainLoopModelSetting,
  parseUserSpecifiedModel,
} from '../../utils/model/model.js'
import {
  EFFORT_HELP_TEXT,
  executeEffort,
  showCurrentEffort,
} from './effort.js'

export async function call(
  args: string,
  context: LocalJSXCommandContext,
): Promise<LocalCommandResult> {
  const arg = args.trim()
  if (COMMON_HELP_ARGS.includes(arg)) {
    return { type: 'text', value: EFFORT_HELP_TEXT }
  }
  if (arg === 'current' || arg === 'status') {
    const appState = context.getAppState()
    const model = parseUserSpecifiedModel(
      appState.mainLoopModelForSession ??
        appState.mainLoopModel ??
        getDefaultMainLoopModelSetting(),
    )
    const { message } = showCurrentEffort(getEffortValue(context), model)
    return { type: 'text', value: message }
  }
  if (!arg) {
    return {
      type: 'text',
      value: 'Usage: /effort <low|medium|high|xhigh|max|auto>',
    }
  }
  const result = executeEffort(arg)
  if (result.effortUpdate) {
    const value = result.effortUpdate.value
    context.setAppState(prev =>
      prev.effortValue === value ? prev : { ...prev, effortValue: value },
    )
  }
  return { type: 'text', value: result.message }
}
