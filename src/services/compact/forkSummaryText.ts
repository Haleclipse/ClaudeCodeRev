import type { AssistantMessage, Message } from '../../types/message.js'

/**
 * The assistant message that holds the summary in a summarizer's replies
 * (forked or streamed): the last one that is not an API error and has a text
 * block with `<summary>`, else the last one that is not an API error and has a
 * text block.
 */
export function getForkSummaryMessage(
  messages: Message[],
): AssistantMessage | undefined {
  const isTextReply = (message: Message): message is AssistantMessage =>
    message.type === 'assistant' &&
    !message.isApiErrorMessage &&
    message.message.content.some(block => block.type === 'text')
  const taggedReply = messages.findLast(
    (message): message is AssistantMessage =>
      isTextReply(message) &&
      message.message.content.some(
        block => block.type === 'text' && block.text.includes('<summary>'),
      ),
  )
  return taggedReply ?? messages.findLast(isTextReply)
}

/** The trimmed first text block of that message; null if empty or absent. */
export function getForkSummaryText(messages: Message[]): string | null {
  const reply = getForkSummaryMessage(messages)
  const text = reply?.message.content
    .find(block => block.type === 'text')
    ?.text.trim()
  return text || null
}
