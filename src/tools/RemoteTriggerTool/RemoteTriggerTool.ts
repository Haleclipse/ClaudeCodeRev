import axios from 'axios'
import { z } from 'zod/v4'
import { getOauthConfig } from '../../constants/oauth.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import { getOrganizationUUID } from '../../services/oauth/client.js'
import { isPolicyAllowed } from '../../services/policyLimits/index.js'
import type { ToolUseContext } from '../../Tool.js'
import { buildTool, type ToolDef } from '../../Tool.js'
import {
  checkAndRefreshOAuthTokenIfNeeded,
  getClaudeAIOAuthTokens,
  isClaudeAISubscriber,
} from '../../utils/auth.js'
import { isEnvTruthy } from '../../utils/envUtils.js'
import { formatRelativeTime } from '../../utils/format.js'
import { getClientPlatform } from '../../utils/http.js'
import { lazySchema } from '../../utils/lazySchema.js'
import { isFirstPartyProvider } from '../../utils/model/providers.js'
import { jsonStringify } from '../../utils/slowOperations.js'
import { DESCRIPTION, PROMPT, REMOTE_TRIGGER_TOOL_NAME } from './prompt.js'
import { renderToolResultMessage, renderToolUseMessage } from './UI.js'

const inputSchema = lazySchema(() =>
  z.strictObject({
    action: z.enum(['list', 'get', 'create', 'update', 'run']),
    trigger_id: z
      .string()
      .regex(/^[\w-]+$/)
      .optional()
      .describe('Required for get, update, and run'),
    body: z
      .record(z.string(), z.unknown())
      .optional()
      .describe('Required for create and update; optional for run'),
  }),
)
type InputSchema = ReturnType<typeof inputSchema>
export type Input = z.infer<InputSchema>

const outputSchema = lazySchema(() =>
  z.object({
    status: z.number(),
    json: z.string(),
    summary: z.string().optional(),
  }),
)
type OutputSchema = ReturnType<typeof outputSchema>
export type Output = z.infer<OutputSchema>

const TRIGGERS_BETA = 'ccr-triggers-2026-01-30'

// The fields of a routine that the schedule summary reads; empty strings count
// as absent
export const triggerResponseSchema = lazySchema(() => {
  const optionalString = z.string().transform(value => value || undefined)
  return z
    .object({
      id: z.coerce.string(),
      enabled: z.boolean(),
      next_run_at: z.string(),
      cron_expression: optionalString,
      run_once_at: optionalString,
    })
    .partial()
})
type TriggerResponse = z.infer<ReturnType<typeof triggerResponseSchema>>

/**
 * Lines describing when a created or updated routine runs next and where to
 * manage it, or undefined when there is nothing to show.
 */
export function buildScheduleSummary(
  routine: TriggerResponse,
  now = new Date(),
): string | undefined {
  const enabled = routine.enabled ?? true
  const lines: string[] = []
  const nextRun = routine.next_run_at
    ? new Date(routine.next_run_at)
    : undefined
  if (nextRun && !Number.isNaN(nextRun.getTime())) {
    const relative = formatRelativeTime(nextRun, { now })
    const iso = nextRun.toISOString().replace(/\.\d{3}Z$/, 'Z')
    const schedule = routine.run_once_at
      ? 'runs once'
      : routine.cron_expression
        ? `next run (cron ${routine.cron_expression})`
        : 'next run'
    if (enabled) {
      lines.push(`→ Scheduled: ${schedule} ${relative} (${iso} UTC)`)
      if (routine.run_once_at && nextRun.getTime() < now.getTime()) {
        lines.push(
          '⚠ next_run_at is in the past — confirm the date/timezone is intended.',
        )
      }
    } else {
      lines.push(`→ Disabled (next run would be ${relative}, ${iso} UTC)`)
    }
  }
  if (routine.id) {
    lines.push(
      `→ View/manage: ${getOauthConfig().CLAUDE_AI_ORIGIN}/code/routines/${routine.id}`,
    )
  }
  return lines.length ? lines.join('\n') : undefined
}

export const RemoteTriggerTool = buildTool({
  name: REMOTE_TRIGGER_TOOL_NAME,
  searchHint: 'manage scheduled remote agent routines',
  maxResultSizeChars: 100_000,
  shouldDefer: true,
  get inputSchema(): InputSchema {
    return inputSchema()
  },
  get outputSchema(): OutputSchema {
    return outputSchema()
  },
  isEnabled() {
    return (
      isFirstPartyProvider() &&
      isClaudeAISubscriber() &&
      !isEnvTruthy(process.env.CLAUDE_CODE_REMOTE) &&
      getFeatureValue_CACHED_MAY_BE_STALE('tengu_surreal_dali', false) &&
      isPolicyAllowed('allow_remote_sessions')
    )
  },
  isConcurrencySafe() {
    return true
  },
  isReadOnly(input: Input) {
    return input.action === 'list' || input.action === 'get'
  },
  toAutoClassifierInput(input: Input) {
    return `RemoteTrigger ${input.action}${input.trigger_id ? ` ${input.trigger_id}` : ''}`
  },
  async description() {
    return DESCRIPTION
  },
  async prompt() {
    return PROMPT
  },
  async call(input: Input, context: ToolUseContext) {
    await checkAndRefreshOAuthTokenIfNeeded()
    const accessToken = getClaudeAIOAuthTokens()?.accessToken
    if (!accessToken) {
      throw new Error(
        'Not authenticated with a claude.ai account. Run /login and try again.',
      )
    }
    const orgUUID = await getOrganizationUUID()
    if (!orgUUID) {
      throw new Error('Unable to resolve organization UUID.')
    }

    const base = `${getOauthConfig().BASE_API_URL}/v1/code/triggers`
    const headers = {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      'anthropic-version': '2023-06-01',
      'anthropic-beta': TRIGGERS_BETA,
      'anthropic-client-platform': getClientPlatform(),
      'x-organization-uuid': orgUUID,
    }

    const { action, trigger_id, body } = input
    let method: 'GET' | 'POST'
    let url: string
    let data: unknown
    switch (action) {
      case 'list':
        method = 'GET'
        url = base
        break
      case 'get':
        if (!trigger_id) throw new Error('get requires trigger_id')
        method = 'GET'
        url = `${base}/${trigger_id}`
        break
      case 'create':
        if (!body) throw new Error('create requires body')
        method = 'POST'
        url = base
        data = body
        break
      case 'update':
        if (!trigger_id) throw new Error('update requires trigger_id')
        if (!body) throw new Error('update requires body')
        method = 'POST'
        url = `${base}/${trigger_id}`
        data = body
        break
      case 'run': {
        if (!trigger_id) throw new Error('run requires trigger_id')
        method = 'POST'
        url = `${base}/${trigger_id}/run`
        // The routine is named by the URL, so a trigger_id in the body is
        // dropped
        const { trigger_id: _bodyTriggerId, ...runBody } = body ?? {}
        data = runBody
        break
      }
    }

    const res = await axios.request({
      method,
      url,
      headers,
      data,
      timeout: 20_000,
      signal: context.abortController.signal,
      validateStatus: () => true,
    })

    let summary: string | undefined
    if (action === 'create' || action === 'update') {
      const success = res.status >= 200 && res.status < 300
      logEvent('tengu_remote_trigger', {
        action:
          action as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        has_run_once_at:
          typeof body?.run_once_at === 'string' && body.run_once_at !== '',
        has_cron:
          typeof body?.cron_expression === 'string' &&
          body.cron_expression !== '',
        success,
      })
      if (success) {
        const parsed = triggerResponseSchema().safeParse(res.data)
        summary = parsed.success ? buildScheduleSummary(parsed.data) : undefined
      }
    }

    return {
      data: {
        status: res.status,
        json: jsonStringify(res.data),
        summary,
      },
    }
  },
  mapToolResultToToolResultBlockParam(output, toolUseID) {
    const content = output.summary
      ? `HTTP ${output.status}\n${output.json}\n\n${output.summary}`
      : `HTTP ${output.status}\n${output.json}`
    return {
      tool_use_id: toolUseID,
      type: 'tool_result',
      content,
    }
  },
  renderToolUseMessage,
  renderToolResultMessage,
} satisfies ToolDef<InputSchema, Output>)
