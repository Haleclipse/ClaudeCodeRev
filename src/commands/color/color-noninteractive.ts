import type {
  LocalCommandResult,
  LocalJSXCommandContext,
} from '../../types/command.js'
import { performSetColor } from './color.js'

export async function call(
  args: string,
  context: LocalJSXCommandContext,
): Promise<LocalCommandResult> {
  return { type: 'text', value: await performSetColor(args, context) }
}
