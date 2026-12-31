/**
 * Replaces images and PDF documents the API could not process with a text
 * placeholder, so a request rejected over one of them can be retried.
 */

import type {
  BetaContentBlockParam,
  BetaToolResultBlockParam,
} from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import type { AssistantMessage, UserMessage } from '../../types/message.js'

type MediaBlockKind = 'image' | 'document'

type ContentBlock = BetaContentBlockParam

/** A content block, or a block inside a tool result */
type AnyBlock = { type: string }

/** The text that takes a removed block's place, with the API's error summary */
function getRemovedBlockText(
  kind: MediaBlockKind,
  apiErrorMessage: string,
): string {
  const label = kind === 'document' ? 'Document' : 'Image'
  // Without the request path the API put in front and the JSON tail
  const summary = apiErrorMessage
    .replace(/.*messages[.[]\d+[\].]+content[.[]\d+[\].]+\S*:?\s*/, '')
    .replace(/["}]+\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200)
  const detail = summary.length > 0 ? ` (${summary})` : ''
  return `[${label} removed: the API could not process this ${kind}${detail}. Re-read the original file if you need its contents.]`
}

/**
 * Replaces a matching block, or the matching blocks inside a tool result;
 * returns the block itself when nothing matches
 */
function replaceMatchingBlock(
  block: ContentBlock,
  isTarget: (block: AnyBlock) => boolean,
  replacement: ContentBlock,
): ContentBlock {
  if (isTarget(block)) return replacement
  if (
    block.type === 'tool_result' &&
    'content' in block &&
    Array.isArray(block.content) &&
    block.content.some(isTarget)
  ) {
    return {
      ...block,
      content: block.content.map(inner =>
        isTarget(inner) ? replacement : inner,
      ) as BetaToolResultBlockParam['content'],
    }
  }
  return block
}

/**
 * Replaces the media of the given kind in the block at a position the API
 * named; returns `messages` unchanged when there is none there
 */
export function removeOversizedImage(
  messages: (UserMessage | AssistantMessage)[],
  position: { messageIdx: number; contentIdx: number; kind: MediaBlockKind },
  apiErrorMessage: string,
): (UserMessage | AssistantMessage)[] {
  const message = messages[position.messageIdx]
  if (message?.type !== 'user' || !Array.isArray(message.message.content)) {
    return messages
  }
  const block = message.message.content[position.contentIdx]
  if (!block) return messages
  const replaced = replaceMatchingBlock(
    block as ContentBlock,
    candidate => candidate.type === position.kind,
    {
      type: 'text',
      text: getRemovedBlockText(position.kind, apiErrorMessage),
    },
  )
  if (replaced === block) return messages
  const stripped = {
    ...message,
    message: {
      ...message.message,
      content: message.message.content.map((c, i) =>
        i === position.contentIdx ? replaced : c,
      ),
    },
  }
  return messages.map((m, i) => (i === position.messageIdx ? stripped : m))
}

/** Whether a block is an image or document sent as base64 data */
function isBase64Block(block: AnyBlock, kind: MediaBlockKind): boolean {
  if (block.type !== kind || !('source' in block)) return false
  const source = block.source
  return (
    typeof source === 'object' &&
    source !== null &&
    'type' in source &&
    source.type === 'base64'
  )
}

/** Replaces the matching blocks of a user message, or returns it unchanged */
function replaceBlocksInMessage(
  message: UserMessage | AssistantMessage,
  isTarget: (block: AnyBlock) => boolean,
  replacement: ContentBlock,
): UserMessage | AssistantMessage {
  if (message.type !== 'user' || !Array.isArray(message.message.content)) {
    return message
  }
  let changed = false
  const content = message.message.content.map(block => {
    const replaced = replaceMatchingBlock(
      block as ContentBlock,
      isTarget,
      replacement,
    )
    if (replaced !== block) changed = true
    return replaced
  })
  return changed
    ? { ...message, message: { ...message.message, content } }
    : message
}

/**
 * Fallback for an error that names no usable position: every base64 block of
 * the kind in the last user message that has one is replaced
 */
export function removeLatestBase64Blocks(
  messages: (UserMessage | AssistantMessage)[],
  kind: MediaBlockKind,
  apiErrorMessage: string,
):
  | { messages: (UserMessage | AssistantMessage)[]; carrierIdx: number }
  | undefined {
  const replacement: ContentBlock = {
    type: 'text',
    text: getRemovedBlockText(kind, apiErrorMessage),
  }
  const isTarget = (block: AnyBlock) => isBase64Block(block, kind)
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (!message) continue
    const stripped = replaceBlocksInMessage(message, isTarget, replacement)
    if (stripped !== message) {
      return {
        messages: messages.map((m, j) => (j === i ? stripped : m)),
        carrierIdx: i,
      }
    }
  }
  return
}
