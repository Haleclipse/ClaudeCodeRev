import type { BetaMessageStreamParams } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import type { AssistantMessage } from 'src/types/message.js'
import { isEnvTruthy } from '../envUtils.js'
import { jsonStringify } from '../slowOperations.js'
import { logOTelEvent } from './events.js'

const MAX_RAW_API_BODY_CHARS = 61440

function isRawApiBodyLoggingEnabled(): boolean {
  return isEnvTruthy(process.env.OTEL_LOG_RAW_API_BODIES)
}

function logRawApiBody(
  eventName: string,
  body: unknown,
  attributes: { [key: string]: string | undefined },
): void {
  const serialized = jsonStringify(body)
  const truncated = serialized.length > MAX_RAW_API_BODY_CHARS
  void logOTelEvent(eventName, {
    body: truncated
      ? serialized.slice(0, MAX_RAW_API_BODY_CHARS) +
        '\n\n[TRUNCATED - Content exceeds 60KB limit]'
      : serialized,
    body_length: String(serialized.length),
    ...(truncated && { body_truncated: 'true' }),
    ...attributes,
  })
}

function redactThinkingBlocks(blocks: Array<{ type: string }>) {
  return blocks.map(block => {
    if (block.type === 'thinking') {
      return { ...block, thinking: '<REDACTED>' }
    }
    if (block.type === 'redacted_thinking') {
      return { ...block, data: '<REDACTED>' }
    }
    return block
  })
}

function redactRequestThinking(request: BetaMessageStreamParams) {
  return {
    ...request,
    messages: request.messages.map(message =>
      message.role === 'assistant' && Array.isArray(message.content)
        ? { ...message, content: redactThinkingBlocks(message.content) }
        : message,
    ),
  }
}

export function logRawApiRequestBody(
  request: BetaMessageStreamParams,
  querySource: string | undefined,
): void {
  if (!isRawApiBodyLoggingEnabled()) return
  const redactedRequest = redactRequestThinking(request)
  logRawApiBody('api_request_body', redactedRequest, {
    model: request.model,
    query_source: querySource,
  })
}

export function logRawApiResponseBody(
  messages: AssistantMessage[],
  {
    model,
    querySource,
    requestId,
  }: {
    model: string
    querySource: string
    requestId: string | null
  },
): void {
  if (!isRawApiBodyLoggingEnabled() || messages.length === 0) return
  const lastMessage = messages.at(-1)!
  const content = messages.flatMap(m => m.message.content)
  const body = {
    ...lastMessage.message,
    content: redactThinkingBlocks(content),
  }
  logRawApiBody('api_response_body', body, {
    model,
    query_source: querySource,
    request_id: requestId ?? undefined,
  })
}
