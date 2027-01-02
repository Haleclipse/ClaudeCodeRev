import axios from 'axios'
import { createHash } from 'crypto'
import memoize from 'lodash-es/memoize.js'
import { getOrCreateUserID } from '../../utils/config.js'
import { logForDebugging } from '../../utils/debug.js'
import { logError } from '../../utils/log.js'
import { getCanonicalName } from '../../utils/model/model.js'
import { getAPIProvider } from '../../utils/model/providers.js'
import { MODEL_COSTS } from '../../utils/modelCost.js'
import { isAnalyticsDisabled, isDatadogDisabledForByoc } from './config.js'
import { getEventMetadata } from './metadata.js'

export const DATADOG_LOGS_ENDPOINT =
  'https://http-intake.logs.us5.datadoghq.com/api/v2/logs'
export const DATADOG_CLIENT_TOKEN = 'pubea5604404508cdd34afb69e6f42a05bc'
const DEFAULT_FLUSH_INTERVAL_MS = 15000
const MAX_BATCH_SIZE = 100
const NETWORK_TIMEOUT_MS = 5000

const DATADOG_ALLOWED_EVENTS = new Set([
  'tengu_feature_ok',
  'tengu_feature_bad',
  'tengu_feature_sad',
  'chrome_bridge_connection_succeeded',
  'chrome_bridge_connection_failed',
  'chrome_bridge_disconnected',
  'chrome_bridge_tool_call_completed',
  'chrome_bridge_tool_call_error',
  'chrome_bridge_tool_call_started',
  'chrome_bridge_tool_call_timeout',
  'tengu_api_error',
  'tengu_api_success',
  'tengu_auto_mode_decision',
  'tengu_auto_mode_denial_limit_exceeded',
  'tengu_auto_mode_fallback_to_ask',
  'tengu_auto_mode_malformed_tool_input',
  'tengu_auto_mode_opt_in_dialog_accept',
  'tengu_auto_mode_opt_in_dialog_accept_default',
  'tengu_auto_mode_opt_in_dialog_decline',
  'tengu_auto_mode_opt_in_dialog_decline_dont_ask',
  'tengu_auto_mode_opt_in_dialog_shown',
  'tengu_auto_mode_outcome',
  'tengu_auto_mode_subsequent_approval',
  'tengu_brief_mode_enabled',
  'tengu_brief_mode_toggled',
  'tengu_brief_send',
  'tengu_cancel',
  'tengu_compact_failed',
  'tengu_copper_lantern',
  'tengu_exit',
  'tengu_flicker',
  'tengu_headless_mcp_prewait',
  'tengu_init',
  'tengu_mcp_tools_refreshed_mid_turn',
  'tengu_model_fallback_triggered',
  'tengu_oauth_error',
  'tengu_oauth_success',
  'tengu_oauth_token_refresh_failure',
  'tengu_oauth_token_refresh_success',
  'tengu_oauth_token_refresh_lock_acquiring',
  'tengu_oauth_token_refresh_lock_acquired',
  'tengu_oauth_token_refresh_starting',
  'tengu_oauth_token_refresh_completed',
  'tengu_oauth_token_refresh_lock_releasing',
  'tengu_oauth_token_refresh_lock_released',
  'tengu_ptl_surfaced_to_user',
  'tengu_query_error',
  'tengu_schedule_offer_shown',
  'tengu_sdk_control_roundtrip',
  'tengu_sdk_init_handshake',
  'tengu_sdk_mcp_false_unavailable',
  'tengu_sdk_result',
  'tengu_sdk_schema_violation',
  'tengu_sdk_session_crash',
  'tengu_sdk_stall',
  'tengu_sdk_ttft',
  'tengu_session_file_read',
  'tengu_started',
  'tengu_tool_use_error',
  'tengu_tool_use_granted_in_prompt_permanent',
  'tengu_transcript_write_failed',
  'tengu_tool_use_granted_in_prompt_temporary',
  'tengu_tool_use_rejected_in_prompt',
  'tengu_tool_use_success',
  'tengu_uncaught_exception',
  'tengu_uncaught_exception_loop',
  'tengu_unhandled_rejection',
  'tengu_voice_recording_started',
  'tengu_voice_toggled',
  'tengu_vscode_sdk_stream_ended_no_result',
  'tengu_team_mem_sync_pull',
  'tengu_team_mem_sync_push',
  'tengu_team_mem_sync_started',
  'tengu_team_mem_entries_capped',
  'tengu_timer',
  'tengu_bg_adopt',
  'tengu_bg_agent_action',
  'tengu_bg_agent_dispatch',
  'tengu_bg_agent_terminal',
  'tengu_bg_attach',
  'tengu_bg_attach_first_frame',
  'tengu_bg_attach_legacy_autorespawn',
  'tengu_bg_attach_outcome',
  'tengu_bg_classify',
  'tengu_bg_daemon_cold_start_ask',
  'tengu_bg_daemon_cold_start_ask_answer',
  'tengu_bg_daemon_install',
  'tengu_bg_daemon_service_poll_fallthrough',
  'tengu_bg_daemon_service_stale_exec',
  'tengu_bg_daemon_spawn_failed',
  'tengu_bg_daemon_wmi_fallback',
  'tengu_bg_daemon_zombie_false_positive',
  'tengu_bg_daemon_zombie_restart',
  'tengu_bg_dispatch',
  'tengu_bg_dispatch_fallback',
  'tengu_bg_dispatch_low_mem',
  'tengu_bg_dispatch_rescued',
  'tengu_bg_dispatch_sigkill_escalate',
  'tengu_bg_dispatch_stale_drop',
  'tengu_bg_killjob_ctrl_fallback',
  'tengu_bg_orphan_reap',
  'tengu_bg_proto_mismatch',
  'tengu_bg_pty_unavailable',
  'tengu_bg_respawn_exhausted',
  'tengu_bg_respawn_stale',
  'tengu_bg_respawn_unconfirmed_bail',
  'tengu_bg_retired',
  'tengu_bg_roster_parse_failed',
  'tengu_bg_skew_nudge',
  'tengu_bg_spare_claim',
  'tengu_bg_spare_claim_fail',
  'tengu_bg_spare_spawn',
  'tengu_bg_worker_exit',
  'tengu_bg_worker_spawn',
  'tengu_daemon_cold_start_prompt',
  'tengu_daemon_config_reload',
  'tengu_daemon_idle_exit',
  'tengu_daemon_install_prompt_answer',
  'tengu_daemon_lease',
  'tengu_daemon_peer_uid_reject',
  'tengu_daemon_self_restart_on_upgrade',
  'tengu_daemon_start',
  'tengu_daemon_startup_crash',
  'tengu_daemon_worker_crash',
  'tengu_daemon_worker_permanent_exit',
  'tengu_daemon_yield',
  'tengu_daemon_yield_takeover',
  ...[],
])

const TAG_FIELDS = [
  'arch',
  'classifierModel',
  'classifierStage',
  'clientType',
  'decision',
  'entrypoint',
  'errorKind',
  'errorType',
  'failureKind',
  'fastPath',
  'sessionKind',
  'http_status_range',
  'http_status',
  'kairosActive',
  'model',
  'op',
  'outcome',
  'platform',
  'provider',
  'reason',
  'skillMode',
  'coachMode',
  'source',
  'subscriptionType',
  'toolName',
  'userBucket',
  'userType',
  'version',
  'versionBase',
  ...[],
]

function camelToSnakeCase(str: string): string {
  return str.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`)
}

type DatadogLog = {
  ddsource: string
  ddtags: string
  message: string
  service: string
  hostname: string
  [key: string]: unknown
}

let logBatch: DatadogLog[] = []
let flushTimer: NodeJS.Timeout | null = null
let datadogInitialized: boolean | null = null

async function flushLogs(): Promise<void> {
  if (logBatch.length === 0) return

  const logsToSend = logBatch
  logBatch = []

  try {
    await axios.post(DATADOG_LOGS_ENDPOINT, logsToSend, {
      headers: {
        'Content-Type': 'application/json',
        'DD-API-KEY': DATADOG_CLIENT_TOKEN,
      },
      timeout: NETWORK_TIMEOUT_MS,
    })
  } catch (error) {
    logForDebugging(`Failed to flush logs to Datadog: ${error}`, {
      level: 'error',
    })
  }
}

function scheduleFlush(): void {
  if (flushTimer) return

  flushTimer = setTimeout(() => {
    flushTimer = null
    void flushLogs()
  }, getFlushIntervalMs()).unref()
}

export const initializeDatadog = memoize(async (): Promise<boolean> => {
  if (isAnalyticsDisabled() || isDatadogDisabledForByoc()) {
    datadogInitialized = false
    return false
  }

  try {
    datadogInitialized = true
    return true
  } catch (error) {
    logError(error)
    datadogInitialized = false
    return false
  }
})

export function resetDatadogInit(): void {
  initializeDatadog.cache?.clear?.()
  datadogInitialized = null
}

/**
 * Flush remaining Datadog logs and shut down.
 * Called from gracefulShutdown() before process.exit() since
 * forceExit() prevents the beforeExit handler from firing.
 */
export async function shutdownDatadog(): Promise<void> {
  if (flushTimer) {
    clearTimeout(flushTimer)
    flushTimer = null
  }
  await flushLogs()
}

// NOTE: use via src/services/analytics/index.ts > logEvent
export async function trackDatadogEvent(
  eventName: string,
  properties: { [key: string]: boolean | number | undefined },
): Promise<void> {
  if (process.env.NODE_ENV !== 'production') {
    return
  }

  // Don't send events for 3P providers (Bedrock, Vertex, Foundry)
  if (getAPIProvider() !== 'firstParty') {
    return
  }

  // Fast path: use cached result if available to avoid await overhead
  let initialized = datadogInitialized
  if (initialized === null) {
    initialized = await initializeDatadog()
  }
  if (!initialized || !DATADOG_ALLOWED_EVENTS.has(eventName)) {
    return
  }

  try {
    const metadata = await getEventMetadata({
      model: properties.model,
      betas: properties.betas,
    })
    // Destructure to avoid duplicate envContext (once nested, once flattened)
    const { envContext, ...restMetadata } = metadata
    const allData: Record<string, unknown> = {
      ...restMetadata,
      ...envContext,
      ...properties,
      userBucket: getUserBucket(),
    }

    // Normalize MCP tool names to "mcp" for cardinality reduction
    if (
      typeof allData.toolName === 'string' &&
      allData.toolName.startsWith('mcp__')
    ) {
      allData.toolName = 'mcp'
    }

    // Normalize model names for cardinality reduction (external users only)
    const isExternalUser = process.env.USER_TYPE !== 'ant'
    if (isExternalUser && typeof allData.model === 'string') {
      // Events for models other than Claude models are not sent
      if (!allData.model.toLowerCase().includes('claude')) return
      const shortName = getCanonicalName(allData.model.replace(/\[1m]$/i, ''))
      allData.model = shortName in MODEL_COSTS ? shortName : 'other'
    }

    // Truncate dev version to base + date (remove timestamp and sha for cardinality reduction)
    // e.g. "2.0.53-dev.20251124.t173302.sha526cc6a" -> "2.0.53-dev.20251124"
    if (typeof allData.version === 'string') {
      allData.version = allData.version.replace(
        /^(\d+\.\d+\.\d+-dev\.\d{8})\.t\d+\.sha[a-f0-9]+$/,
        '$1',
      )
    }

    // Transform status to http_status and http_status_range to avoid Datadog reserved field
    if (allData.status !== undefined && allData.status !== null) {
      const statusCode = String(allData.status)
      allData.http_status = statusCode

      // Determine status range (1xx, 2xx, 3xx, 4xx, 5xx)
      const firstDigit = statusCode.charAt(0)
      if (firstDigit >= '1' && firstDigit <= '5') {
        allData.http_status_range = `${firstDigit}xx`
      }

      // Remove original status field to avoid conflict with Datadog's reserved field
      delete allData.status
    }

    // Build ddtags with high-cardinality fields for filtering.
    // event:<name> is prepended so the event name is searchable via the
    // log search API — the `message` field (where eventName also lives)
    // is a DD reserved field and is NOT queryable from dashboard widget
    // queries or the aggregation API. See scripts/release/MONITORING.md.
    const allDataRecord = allData
    const tags = [
      `event:${eventName}`,
      ...TAG_FIELDS.filter(
        field =>
          allDataRecord[field] !== undefined && allDataRecord[field] !== null,
      ).map(field => `${camelToSnakeCase(field)}:${allDataRecord[field]}`),
    ]

    const log: DatadogLog = {
      ddsource: 'nodejs',
      ddtags: tags.join(','),
      message: eventName,
      service: 'claude-code',
      hostname: 'claude-code',
      env: process.env.USER_TYPE,
    }

    // Add all fields as searchable attributes (not duplicated in tags)
    for (const [key, value] of Object.entries(allData)) {
      if (value !== undefined && value !== null) {
        log[camelToSnakeCase(key)] = value
      }
    }

    logBatch.push(log)

    // Flush immediately if batch is full, otherwise schedule
    if (logBatch.length >= MAX_BATCH_SIZE) {
      if (flushTimer) {
        clearTimeout(flushTimer)
        flushTimer = null
      }
      void flushLogs()
    } else {
      scheduleFlush()
    }
  } catch (error) {
    logError(error)
  }
}

const NUM_USER_BUCKETS = 30

/**
 * Gets a 'bucket' that the user ID falls into.
 *
 * For alerting purposes, we want to alert on the number of users impacted
 * by an issue, rather than the number of events- often a small number of users
 * can generate a large number of events (e.g. due to retries). To approximate
 * this without ruining cardinality by counting user IDs directly, we hash the user ID
 * and assign it to one of a fixed number of buckets.
 *
 * This allows us to estimate the number of unique users by counting unique buckets,
 * while preserving user privacy and reducing cardinality.
 */
const getUserBucket = memoize((): number => {
  const userId = getOrCreateUserID()
  const hash = createHash('sha256').update(userId).digest('hex')
  return parseInt(hash.slice(0, 8), 16) % NUM_USER_BUCKETS
})

function getFlushIntervalMs(): number {
  // Allow tests to override to not block on the default flush interval.
  return (
    parseInt(process.env.CLAUDE_CODE_DATADOG_FLUSH_INTERVAL_MS || '', 10) ||
    DEFAULT_FLUSH_INTERVAL_MS
  )
}
