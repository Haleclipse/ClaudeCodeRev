import type {
  LocalCommandResult,
  LocalJSXCommandContext,
} from '../../types/command.js'
import { performRename } from './rename.js'

export async function call(
  args: string,
  context: LocalJSXCommandContext,
): Promise<LocalCommandResult> {
  return { type: 'text', value: await performRename(args, context) }
}
