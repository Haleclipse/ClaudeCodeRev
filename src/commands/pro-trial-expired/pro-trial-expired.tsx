import * as React from 'react'
import { ProTrialExpiredDialog } from '../../components/ProTrialExpiredDialog.js'
import type { ToolUseContext } from '../../Tool.js'
import type {
  LocalJSXCommandContext,
  LocalJSXCommandOnDone,
} from '../../types/command.js'

export async function call(
  onDone: LocalJSXCommandOnDone,
  context: ToolUseContext & LocalJSXCommandContext,
): Promise<React.ReactNode> {
  return <ProTrialExpiredDialog onDone={onDone} context={context} />
}
