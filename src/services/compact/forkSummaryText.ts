import type { AssistantMessage, Message } from '../../types/message.js'

/**
 * The assistant message that holds a forked summarizer's summary: the last one
 * that is not an API error and has a text block with `<summary>`, else the last
 * one that is not an API error and has a text block.
 */
export function getForkSummaryMessage(
  messages: Message[],
): AssistantMessage | undefined {
  const isTextReply = (message: Message): message is AssistantMessage =>
    message.type === 'assistant' &&
    !message.isApiErrorMessage &&
    message.message.content.some(block => block.type === 'text')
  return (
    messages.findLast(
      (message): message is AssistantMessage =>
        isTextReply(message) &&
        message.message.content.some(
          block => block.type === 'text' && block.text.includes('<summary>'),
        ),
    ) ?? messages.findLast(isTextReply)
  )
}

/** The trimmed first text block of that message; null if empty or absent. */
export function getForkSummaryText(messages: Message[]): string | null {
  return (
    getForkSummaryMessage(messages)
      ?.message.content.find(block => block.type === 'text')
      ?.text.trim() || null
  )
}
