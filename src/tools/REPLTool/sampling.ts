import { randomUUID } from 'crypto'
import { queryWithModel } from '../../services/api/claude.js'
import { startsWithApiErrorPrefix } from '../../services/api/errors.js'
import type { ToolUseContext } from '../../Tool.js'
import { stripCodeFence } from '../../utils/json.js'
import { extractTextContent } from '../../utils/messages.js'
import { getSmallFastModel } from '../../utils/model/model.js'
import { jsonParse, jsonStringify } from '../../utils/slowOperations.js'
import { asSystemPrompt } from '../../utils/systemPromptType.js'
import type { ReplProgressCallback } from './types.js'

type Sampler = (prompt: unknown, schema?: unknown) => Promise<unknown>

export function createSamplingFunctions(
  context: ToolUseContext,
  onProgress?: ReplProgressCallback,
): { haiku: Sampler; opus: Sampler; sonnet: Sampler } {
  function createSampler(name: string, getModel: () => string): Sampler {
    return async (prompt, schema) => {
      if (typeof prompt !== 'string') {
        throw new Error(`${name}: prompt must be a string`)
      }
      let outputSchema: Record<string, unknown> | undefined
      if (schema !== undefined) {
        let parsed: unknown
        try {
          parsed = jsonParse(jsonStringify(schema))
        } catch {
          throw new Error(`${name}: schema must be JSON-serializable`)
        }
        if (
          parsed === null ||
          typeof parsed !== 'object' ||
          Array.isArray(parsed)
        ) {
          throw new Error(`${name}: schema must be an object`)
        }
        outputSchema = addAdditionalPropertiesFalse(parsed) as Record<
          string,
          unknown
        >
      }
      const toolUseId = `repl_${randomUUID()}`
      const toolInput = { prompt: prompt.slice(0, 200) }
      onProgress?.({
        type: 'progress',
        toolUseID: toolUseId,
        data: {
          type: 'repl_tool_call',
          toolName: name,
          toolInput,
          toolUseId,
          phase: 'start',
        },
      })
      try {
        const response = await queryWithModel({
          systemPrompt: asSystemPrompt([]),
          userPrompt: prompt,
          outputFormat: outputSchema
            ? { type: 'json_schema', schema: outputSchema }
            : undefined,
          signal: context.abortController.signal,
          options: {
            model: getModel(),
            querySource: 'repl_sampling',
            agents: [],
            isNonInteractiveSession: context.options.isNonInteractiveSession,
            hasAppendSystemPrompt: false,
            mcpTools: [],
          },
        })
        const text = extractTextContent(response.message.content)
        if (startsWithApiErrorPrefix(text)) throw new Error(text)
        const result = outputSchema ? jsonParse(stripCodeFence(text)) : text
        onProgress?.({
          type: 'progress',
          toolUseID: toolUseId,
          data: {
            type: 'repl_tool_call',
            toolName: name,
            toolInput,
            toolUseId,
            phase: 'complete',
            result,
          },
        })
        return result
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        onProgress?.({
          type: 'progress',
          toolUseID: toolUseId,
          data: {
            type: 'repl_tool_call',
            toolName: name,
            toolInput,
            toolUseId,
            phase: 'error',
            error: message,
          },
        })
        throw error
      }
    }
  }

  const sampler = createSampler('haiku', getSmallFastModel)
  return { haiku: sampler, opus: sampler, sonnet: sampler }
}

/** Copy a JSON schema, adding `additionalProperties: false` to every object type that lacks it. */
function addAdditionalPropertiesFalse(schema: unknown): unknown {
  if (schema === null || typeof schema !== 'object') return schema
  if (Array.isArray(schema)) return schema.map(addAdditionalPropertiesFalse)
  const source = schema as Record<string, unknown>
  const copy: Record<string, unknown> = {}
  for (const key of Object.keys(source)) {
    copy[key] = addAdditionalPropertiesFalse(source[key])
  }
  if (copy.type === 'object' && !('additionalProperties' in copy)) {
    copy.additionalProperties = false
  }
  return copy
}
