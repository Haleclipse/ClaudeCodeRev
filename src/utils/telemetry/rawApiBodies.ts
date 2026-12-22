import type { BetaMessageStreamParams } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import { randomUUID } from 'crypto'
import { mkdir, writeFile } from 'fs/promises'
import { join, resolve } from 'path'
import type { AssistantMessage } from 'src/types/message.js'
import { logForDebugging } from '../debug.js'
import { isEnvTruthy } from '../envUtils.js'
import { isENOENT } from '../errors.js'
import { jsonStringify } from '../slowOperations.js'
import { logOTelEvent } from './events.js'

const MAX_RAW_API_BODY_CHARS = 61440

/**
 * How OTEL_LOG_RAW_API_BODIES asks for raw bodies: a truthy value puts them
 * inline in the events, `file:<dir>` writes each one to a file under <dir>.
 */
type RawBodyConfig =
  | { mode: 'disabled' }
  | { mode: 'inline' }
  | { mode: 'file'; dir: string }

let cachedConfig:
  | { raw: string | undefined; config: RawBodyConfig }
  | undefined

function parseRawBodyConfig(value: string | undefined): RawBodyConfig {
  if (value?.startsWith('file:')) {
    const dir = value.slice(5)
    return dir ? { mode: 'file', dir: resolve(dir) } : { mode: 'disabled' }
  }
  return isEnvTruthy(value) ? { mode: 'inline' } : { mode: 'disabled' }
}

function getRawBodyConfig(): RawBodyConfig {
  const raw = process.env.OTEL_LOG_RAW_API_BODIES
  if (!cachedConfig || cachedConfig.raw !== raw) {
    cachedConfig = { raw, config: parseRawBodyConfig(raw) }
  }
  return cachedConfig.config
}

function isRawApiBodyLoggingEnabled(): boolean {
  return getRawBodyConfig().mode !== 'disabled'
}

async function writeBodyFile(
  dir: string,
  filePath: string,
  content: string,
): Promise<void> {
  try {
    await writeFile(filePath, content)
  } catch (error) {
    if (!isENOENT(error)) throw error
    await mkdir(dir, { recursive: true })
    await writeFile(filePath, content)
  }
}

function logRawApiBody(
  eventName: string,
  body: unknown,
  attributes: { [key: string]: string | undefined },
): void {
  const config = getRawBodyConfig()
  if (config.mode === 'disabled') return
  const serialized = jsonStringify(body)
  if (config.mode === 'file') {
    const kind = eventName === 'api_request_body' ? 'request' : 'response'
    const id = attributes.request_id ?? randomUUID()
    // The id becomes part of the file name
    const safeId = /^[A-Za-z0-9_-]+$/.test(id) ? id : randomUUID()
    const filePath = join(config.dir, `${safeId}.${kind}.json`)
    writeBodyFile(config.dir, filePath, serialized).catch(error =>
      logForDebugging(`OTEL raw body file write failed: ${error}`, {
        level: 'error',
      }),
    )
    void logOTelEvent(eventName, {
      body_ref: filePath,
      body_length: String(Buffer.byteLength(serialized)),
      ...attributes,
    })
    return
  }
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
  options: {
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
    model: options.model,
    query_source: options.querySource,
    request_id: options.requestId ?? undefined,
  })
}
