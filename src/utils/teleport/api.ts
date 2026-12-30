import axios, { type AxiosRequestConfig, type AxiosResponse } from 'axios'
import { randomUUID } from 'crypto'
import { getOauthConfig } from 'src/constants/oauth.js'
import { getOrganizationUUID } from 'src/services/oauth/client.js'
import { getClientPlatform } from 'src/utils/http.js'
import z from 'zod/v4'
import { withFeatureHealth } from '../../services/analytics/featureHealth.js'
import {
  checkAndRefreshOAuthTokenIfNeeded,
  getClaudeAIOAuthTokens,
} from '../auth.js'
import { logForDebugging } from '../debug.js'
import { parseGitHubRepository } from '../detectRepository.js'
import { errorMessage, isExpectedNetworkError, toError } from '../errors.js'
import { lazySchema } from '../lazySchema.js'
import { logError } from '../log.js'
import { sleep } from '../sleep.js'
import { jsonStringify } from '../slowOperations.js'

// Retry configuration for teleport API requests
const TELEPORT_RETRY_DELAYS = [2000, 4000, 8000, 16000] // 4 retries with exponential backoff
const MAX_TELEPORT_RETRIES = TELEPORT_RETRY_DELAYS.length

export const CCR_BYOC_BETA = 'ccr-byoc-2025-07-29'

/**
 * Checks if an axios error is a transient network error that should be retried
 */
export function isTransientNetworkError(error: unknown): boolean {
  if (!axios.isAxiosError(error)) {
    return false
  }

  // Retry on network errors (no response received)
  if (!error.response) {
    return true
  }

  // Retry on server errors (5xx)
  if (error.response.status >= 500) {
    return true
  }

  // Don't retry on client errors (4xx) - they're not transient
  return false
}

/**
 * Makes an axios GET request with automatic retry for transient network errors
 * Uses exponential backoff: 2s, 4s, 8s, 16s (4 retries = 5 total attempts)
 */
export async function axiosGetWithRetry<T>(
  url: string,
  config?: AxiosRequestConfig,
): Promise<AxiosResponse<T>> {
  let lastError: unknown

  for (let attempt = 0; attempt <= MAX_TELEPORT_RETRIES; attempt++) {
    try {
      return await axios.get<T>(url, config)
    } catch (error) {
      lastError = error

      // Don't retry if this isn't a transient error
      if (!isTransientNetworkError(error)) {
        throw error
      }

      // Don't retry if we've exhausted all retries
      if (attempt >= MAX_TELEPORT_RETRIES) {
        logForDebugging(
          `Teleport request failed after ${attempt + 1} attempts: ${errorMessage(error)}`,
        )
        throw error
      }

      const delay = TELEPORT_RETRY_DELAYS[attempt] ?? 2000
      logForDebugging(
        `Teleport request failed (attempt ${attempt + 1}/${MAX_TELEPORT_RETRIES + 1}), retrying in ${delay}ms: ${errorMessage(error)}`,
      )
      await sleep(delay)
    }
  }

  throw lastError
}

// Types matching the actual Sessions API response from api/schemas/sessions/sessions.py
export type SessionStatus = 'requires_action' | 'running' | 'idle' | 'archived'

export type GitSource = {
  type: 'git_repository'
  url: string
  revision?: string | null
  allow_unrestricted_git_push?: boolean
}

export type KnowledgeBaseSource = {
  type: 'knowledge_base'
  knowledge_base_id: string
}

export type SessionContextSource = GitSource | KnowledgeBaseSource

// Outcome types from api/schemas/sandbox.py
export type OutcomeGitInfo = {
  type: 'github'
  repo: string
  branches: string[]
}

export type GitRepositoryOutcome = {
  type: 'git_repository'
  git_info: OutcomeGitInfo
}

export type Outcome = GitRepositoryOutcome

export type SessionContext = {
  sources: SessionContextSource[]
  cwd: string
  outcomes: Outcome[] | null
  custom_system_prompt: string | null
  append_system_prompt: string | null
  model: string | null
  // Seed filesystem with a git bundle on Files API
  seed_bundle_file_id?: string
  github_pr?: { owner: string; repo: string; number: number }
  reuse_outcome_branches?: boolean
}

export type SessionResource = {
  type: 'session'
  id: string
  title: string | null
  session_status: SessionStatus
  environment_id: string
  created_at: string
  updated_at: string
  session_context: SessionContext
}

export type ListSessionsResponse = {
  data: SessionResource[]
  has_more: boolean
  first_id: string | null
  last_id: string | null
}

/** A session as the /v1/code/sessions endpoints return it. */
type CodeSessionRecord = {
  id: string
  title?: string | null
  status?: string
  worker_status?: SessionStatus
  environment_id: string
  created_at: string
  updated_at?: string
  last_event_at: string
  config?: {
    sources?: SessionContextSource[]
    outcomes?: Outcome[] | null
    model?: string | null
  }
}

export const CodeSessionSchema = lazySchema(() =>
  z.object({
    id: z.string(),
    title: z.string(),
    description: z.string(),
    status: z.enum([
      'idle',
      'working',
      'waiting',
      'completed',
      'archived',
      'cancelled',
      'rejected',
    ]),
    repo: z
      .object({
        name: z.string(),
        owner: z.object({
          login: z.string(),
        }),
        default_branch: z.string().optional(),
      })
      .nullable(),
    turns: z.array(z.string()),
    created_at: z.string(),
    updated_at: z.string(),
  }),
)

// Export the inferred type from the Zod schema
export type CodeSession = z.infer<ReturnType<typeof CodeSessionSchema>>

/** Converts a /v1/code/sessions record to the SessionResource shape. */
export function ccrSessionToResource(
  session: CodeSessionRecord,
): SessionResource {
  const status =
    session.status === 'archived'
      ? 'archived'
      : (session.worker_status ?? 'idle')
  return {
    type: 'session',
    id: session.id,
    title: session.title || null,
    session_status: status,
    environment_id: session.environment_id,
    created_at: session.created_at,
    updated_at:
      'updated_at' in session
        ? (session.updated_at as string)
        : session.last_event_at,
    session_context: {
      sources: session.config?.sources ?? [],
      outcomes: session.config?.outcomes ?? null,
      model: session.config?.model ?? null,
      cwd: '',
      custom_system_prompt: null,
      append_system_prompt: null,
    },
  }
}

/**
 * Validates and prepares for API requests
 * @returns Object containing access token and organization UUID
 */
export async function prepareApiRequest(): Promise<{
  accessToken: string
  orgUUID: string
}> {
  await checkAndRefreshOAuthTokenIfNeeded()
  const accessToken = getClaudeAIOAuthTokens()?.accessToken
  if (accessToken === undefined) {
    throw new Error(
      'Claude Code web sessions require authentication with a Claude.ai account. API key authentication is not sufficient. Please run /login to authenticate, or check your authentication status with /status.',
    )
  }

  const orgUUID = await getOrganizationUUID()
  if (!orgUUID) {
    throw new Error('Unable to get organization UUID')
  }

  return { accessToken, orgUUID }
}

/**
 * Fetches code sessions from the Sessions API (/v1/code/sessions)
 * @returns Array of code sessions
 */
export async function fetchCodeSessionsFromSessionsAPI(): Promise<
  CodeSession[]
> {
  return withFeatureHealth('teleport_sessions_list', async () => {
    const { accessToken } = await prepareApiRequest()

    const url = `${getOauthConfig().BASE_API_URL}/v1/code/sessions`

    try {
      const response = await axiosGetWithRetry<{ data: CodeSessionRecord[] }>(
        url,
        { headers: getOAuthHeaders(accessToken) },
      )

      if (response.status !== 200) {
        throw new Error(`Failed to fetch code sessions: ${response.statusText}`)
      }

      // Transform the records to CodeSession[] format
      const sessions: CodeSession[] = response.data.data.map(session => {
        // Extract repository info from git sources
        const gitSource = session.config?.sources?.find(
          (source): source is GitSource => source.type === 'git_repository',
        )

        let repo: CodeSession['repo'] = null
        if (gitSource?.url) {
          // Parse GitHub URL using the existing utility function
          const repoPath = parseGitHubRepository(gitSource.url)
          if (repoPath) {
            const [owner, name] = repoPath.split('/')
            if (owner && name) {
              repo = {
                name,
                owner: {
                  login: owner,
                },
                default_branch: gitSource.revision || undefined,
              }
            }
          }
        }

        return {
          id: session.id,
          title: session.title || 'Untitled',
          description: '', // The record doesn't have a description field
          status: (session.status === 'archived'
            ? 'archived'
            : (session.worker_status ?? 'idle')) as CodeSession['status'],
          repo,
          turns: [], // The record doesn't have a turns field
          created_at: session.created_at,
          updated_at: session.last_event_at,
        }
      })

      return sessions
    } catch (error) {
      const err = toError(error)
      if (isExpectedNetworkError(error)) {
        logForDebugging(`Failed to fetch code sessions: ${err.message}`, {
          level: 'error',
        })
      } else {
        logError(err)
      }
      throw error
    }
  })
}

/**
 * Creates OAuth headers for API requests
 * @param accessToken The OAuth access token
 * @returns Headers object with Authorization, Content-Type, and anthropic-version
 */
export function getOAuthHeaders(accessToken: string): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
    'anthropic-version': '2023-06-01',
    'anthropic-client-platform': getClientPlatform(),
  }
}

/**
 * Fetches a single session by ID from the Sessions API
 * @param sessionId The session ID to fetch
 * @param auth The access token to use, when the caller already has it
 * @returns The session resource
 */
export async function fetchSession(
  sessionId: string,
  auth?: Pick<Awaited<ReturnType<typeof prepareApiRequest>>, 'accessToken'>,
): Promise<SessionResource> {
  const { accessToken } = auth ?? (await prepareApiRequest())

  const url = `${getOauthConfig().BASE_API_URL}/v1/code/sessions/${sessionId}`
  const response = await axios.get<{
    response_shape?: CodeSessionRecord
    session?: CodeSessionRecord
  }>(url, {
    headers: getOAuthHeaders(accessToken),
    timeout: 15000,
    validateStatus: status => status < 500,
  })

  if (response.status !== 200) {
    // Extract error message from response if available
    const apiMessage = (response.data as { error?: { message?: string } })?.error
      ?.message

    if (response.status === 404) {
      throw new Error(`Session not found: ${sessionId}`)
    }

    if (response.status === 401) {
      throw new Error('Session expired. Please run /login to sign in again.')
    }

    throw new Error(
      apiMessage ||
        `Failed to fetch session: ${response.status} ${response.statusText}`,
    )
  }

  const session = response.data.response_shape ?? response.data.session
  if (!session?.id) {
    throw new Error(`Session not found: ${sessionId}`)
  }
  return ccrSessionToResource(session)
}

/**
 * Extracts the first branch name from a session's git repository outcomes
 * @param session The session resource to extract from
 * @returns The first branch name, or undefined if none found
 */
export function getBranchFromSession(
  session: SessionResource,
): string | undefined {
  const gitOutcome = session.session_context.outcomes?.find(
    (outcome): outcome is GitRepositoryOutcome =>
      outcome.type === 'git_repository',
  )
  return gitOutcome?.git_info?.branches[0]
}

/**
 * Content for a remote session message.
 * Accepts a plain string or an array of content blocks (text, image, etc.)
 * following the Anthropic API messages spec.
 */
export type RemoteMessageContent =
  | string
  | Array<{ type: string; [key: string]: unknown }>

/** Outcome of sending an event: a failure carries a readable reason */
export type SendEventResult = { ok: boolean; reason?: string }

/**
 * Posts one event to an existing remote session via the Sessions API
 * @param logTag Prefix for this call's debug log lines
 * @returns Whether the event was accepted, and why not otherwise
 */
async function postRemoteSessionEvent(
  sessionId: string,
  payload: Record<string, unknown>,
  logTag: string,
): Promise<SendEventResult> {
  try {
    const { accessToken } = await prepareApiRequest()

    const url = `${getOauthConfig().BASE_API_URL}/v1/code/sessions/${sessionId}/events`
    const headers = getOAuthHeaders(accessToken)

    logForDebugging(`${logTag} Sending event to session ${sessionId}`)
    // The endpoint may block until the CCR worker is ready. Observed ~2.6s
    // in normal cases; allow a generous margin for cold-start containers.
    const response = await axios.post(
      url,
      { events: [{ payload }] },
      {
        headers,
        validateStatus: status => status < 500,
        timeout: 30000,
      },
    )

    if (response.status === 200 || response.status === 201) {
      logForDebugging(
        `${logTag} Successfully sent event to session ${sessionId}`,
      )
      return { ok: true }
    }

    logForDebugging(
      `${logTag} Failed with status ${response.status}: ${jsonStringify(response.data)}`,
    )
    const apiMessage = (response.data as { error?: { message?: unknown } })
      ?.error?.message
    return {
      ok: false,
      reason:
        typeof apiMessage === 'string'
          ? `${apiMessage} (HTTP ${response.status})`
          : `HTTP ${response.status}`,
    }
  } catch (error) {
    logForDebugging(`${logTag} Error: ${errorMessage(error)}`)
    return { ok: false, reason: errorMessage(error) }
  }
}

/**
 * Sends a user message event to an existing remote session
 * @param sessionId The session ID to send the event to
 * @param messageContent The user message content (string or content blocks)
 * @param opts.uuid Optional UUID for the event — callers that added a local
 *   UserMessage first should pass its UUID so echo filtering can dedup
 * @returns Whether the event was accepted, and why not otherwise
 */
export async function sendEventToRemoteSession(
  sessionId: string,
  messageContent: RemoteMessageContent,
  opts?: { uuid?: string },
): Promise<SendEventResult> {
  return postRemoteSessionEvent(
    sessionId,
    {
      uuid: opts?.uuid ?? randomUUID(),
      session_id: sessionId,
      type: 'user',
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: messageContent,
      },
    },
    '[sendEventToRemoteSession]',
  )
}

/**
 * Sends a shell command for an existing remote session to run directly,
 * without a model turn
 * @param opts.uuid Optional UUID for the event
 * @returns Whether the event was accepted, and why not otherwise
 */
export async function sendBashCommandToRemoteSession(
  sessionId: string,
  input: { command: string; cwd?: string },
  opts?: { uuid?: string },
): Promise<SendEventResult> {
  return postRemoteSessionEvent(
    sessionId,
    {
      uuid: opts?.uuid ?? randomUUID(),
      session_id: sessionId,
      type: 'bash_command',
      command: input.command,
      ...(input.cwd !== undefined && { cwd: input.cwd }),
    },
    '[sendBashCommandToRemoteSession]',
  )
}

/**
 * Updates the title of an existing remote session via the Sessions API
 * @param sessionId The session ID to update
 * @param title The new title for the session
 * @returns Promise<boolean> True if successful, false otherwise
 */
export async function updateSessionTitle(
  sessionId: string,
  title: string,
): Promise<boolean> {
  try {
    const { accessToken } = await prepareApiRequest()

    const url = `${getOauthConfig().BASE_API_URL}/v1/code/sessions/${sessionId}`

    logForDebugging(
      `[updateSessionTitle] Updating title for session ${sessionId}: "${title}"`,
    )
    const response = await axios.put(
      url,
      { title },
      {
        headers: getOAuthHeaders(accessToken),
        validateStatus: status => status < 500,
      },
    )

    if (response.status === 200) {
      logForDebugging(
        `[updateSessionTitle] Successfully updated title for session ${sessionId}`,
      )
      return true
    }

    logForDebugging(
      `[updateSessionTitle] Failed with status ${response.status}: ${jsonStringify(response.data)}`,
    )
    return false
  } catch (error) {
    logForDebugging(`[updateSessionTitle] Error: ${errorMessage(error)}`)
    return false
  }
}

/**
 * Marks a session as read (POST /v1/code/sessions/{id}/mark_read), up to the
 * given event when one is passed. Failures are only logged.
 */
export async function markSessionRead(
  sessionId: string,
  eventId?: string,
): Promise<void> {
  try {
    const { accessToken } = await prepareApiRequest()
    const url = `${getOauthConfig().BASE_API_URL}/v1/code/sessions/${sessionId}/mark_read`
    const response = await axios.post(
      url,
      eventId ? { event_id: eventId } : {},
      {
        headers: getOAuthHeaders(accessToken),
        timeout: 10000,
        validateStatus: status => status < 500,
      },
    )

    if (response.status !== 200) {
      logForDebugging(
        `[markSessionRead] Failed with status ${response.status}: ${jsonStringify(response.data)}`,
      )
    }
  } catch (error) {
    logForDebugging(`[markSessionRead] Error: ${errorMessage(error)}`)
  }
}

/**
 * Reports this client's presence in a session (POST
 * /v1/code/sessions/{id}/client/presence); `clear` withdraws it.
 * @returns refresh_after_seconds from the response, or null
 */
export async function reportClientPresence(
  sessionId: string,
  clientId: string,
  clear = false,
): Promise<number | null> {
  try {
    const { accessToken } = await prepareApiRequest()
    const url = `${getOauthConfig().BASE_API_URL}/v1/code/sessions/${sessionId}/client/presence`
    const response = await axios.post(
      url,
      { client_id: clientId, clear },
      {
        headers: getOAuthHeaders(accessToken),
        timeout: 10_000,
        validateStatus: status => status < 500,
      },
    )
    if (response.status !== 200) {
      logForDebugging(
        `[reportClientPresence] Failed with status ${response.status}: ${jsonStringify(response.data)}`,
      )
      return null
    }
    return response.data.refresh_after_seconds ?? null
  } catch (error) {
    logForDebugging(`[reportClientPresence] Error: ${errorMessage(error)}`)
    return null
  }
}
