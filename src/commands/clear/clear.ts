import type { LocalCommandCall } from '../../types/command.js'
import { clearConversation } from './conversation.js'

export const call: LocalCommandCall = async (args, context) => {
  const clearedSessionTitle = args.trim() || undefined
  for await (const event of clearConversation({
    ...context,
    clearedSessionTitle,
  })) {
    context.onQueryEvent?.(event)
  }
  return { type: 'text', value: '' }
}
