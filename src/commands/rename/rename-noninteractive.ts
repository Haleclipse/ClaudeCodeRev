import type {
  LocalCommandResult,
  LocalJSXCommandContext,
} from '../../types/command.js'
import { performRename } from './rename.js'

export async function call(
  args: string,
  context: LocalJSXCommandContext,
): Promise<LocalCommandResult> {
  const { message } = await performRename(args, context)
  return { type: 'text', value: message }
}
