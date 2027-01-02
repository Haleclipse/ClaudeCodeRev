/**
 * Job state classification: after each turn, say what the agent is doing and
 * write it to the job's state.json for FleetView, the supervisor and the CLI.
 */
import { appendFile, mkdir, open } from 'fs/promises'
import { join } from 'path'
import { getSessionId } from '../bootstrap/state.js'
import { applySessionName } from '../commands/rename/applySessionName.js'
import {
  needsInputSignal,
  type PendingAction,
} from '../hooks/toolPermission/permissionQueueSignal.js'
import {
  logFeatureOk,
  logFeatureSad,
} from '../services/analytics/featureHealth.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import { getCacheControl, should1hCacheTTL } from '../services/api/claude.js'
import { MONITOR_TOOL_NAME } from '../tools/MonitorTool/prompt.js'
import { CRON_CREATE_TOOL_NAME } from '../tools/ScheduleCronTool/prompt.js'
import { SCHEDULE_WAKEUP_TOOL_NAME } from '../tools/ScheduleWakeupTool/prompt.js'
import { TOOL_SEARCH_TOOL_NAME } from '../tools/ToolSearchTool/prompt.js'
import type { PersistedWorktreeSession } from '../types/logs.js'
import type { AssistantMessage } from '../types/message.js'
import { shouldUseGlobalCacheScope } from '../utils/betas.js'
import {
  isBgSession,
  isFleetViewWatching,
  updateSessionActivity,
} from '../utils/concurrentSessions.js'
import { getCwd } from '../utils/cwd.js'
import { logForDebugging } from '../utils/debug.js'
import { isENOENT } from '../utils/errors.js'
import { truncate } from '../utils/format.js'
import { logError } from '../utils/log.js'
import { getAssistantMessageText } from '../utils/messages.js'
// Side-effect import; no visible usage.
import '../utils/model/antModels.js'
import {
  getMainLoopModel,
  getSmallFastModel,
} from '../utils/model/model.js'
import { redact } from '../utils/redact.js'
import { getTranscriptPath } from '../utils/sessionPaths.js'
import {
  getMaterializedSessionFile,
  worktreeStateSignal,
} from '../utils/sessionStorage.js'
import { sideQuery } from '../utils/sideQuery.js'
import { sleep } from '../utils/sleep.js'
import { jsonParse, jsonStringify } from '../utils/slowOperations.js'
import {
  tailSurrogateSafe,
  truncateByCodePoints,
} from '../utils/stringUtils.js'
import {
  buildClassifierMessage,
  classifyByHeuristic,
  CLASSIFIER_SYSTEM_PROMPT,
  CLASSIFIER_TAIL_CHARS,
  type Classification,
  closingShape,
  heuristicFallback,
  MAX_FIELD_CHARS,
  mergeClassification,
  parseClassifierReply,
  stateForApiError,
} from './classifierHeuristics.js'
import { getInflightWork } from './inflightWork.js'
import { disarmStartupWedgeWatchdog, sendRv } from './rendezvous.js'
import {
  getJobDir,
  getJobShortId,
  isSettledJob,
  isTerminalJobState,
  type JobState,
  listJobs,
  readJobState,
  writeJobState,
} from './state.js'

export type ClassifiedResult = Classification & {
  source: 'preclassify' | 'heuristic' | 'llm' | 'midturn'
}

/** How the classification is produced: the model, or the rules alone. */
export type ClassifierEngine = 'llm' | 'heuristic'

/** What the latest end-of-turn classification left the job at. */
export type ClassifierLastResult = Pick<JobState, 'tempo' | 'block' | 'needs'>

export type ClassifierJobState = {
  prevState: string
  prevStateSince: number
  accumulatedOutputs: Record<string, string>
  lastClassifyAt: number
  capturedIntent: string
  inFlight: Promise<void> | null
  /** A job naming request has not returned yet. */
  nameInFlight: boolean
  dispatchEmitted: boolean
  latestAsk: string
  kicked: boolean
  lastMsgCount: number
  permissionBridgeSubscribed: boolean
  bridgeWriteChain: Promise<void>
  lastEmittedDetail: string
  /** Set by the end-of-turn classification of a background session. */
  lastResult: ClassifierLastResult | null
  /** Receives each classification; set by the stop hooks every turn. */
  onClassified?: (result: ClassifiedResult, midturn: boolean) => void
}

/** Least time between two classifications made while a turn is running. */
const MIDTURN_INTERVAL_MS = 15_000

/** Added to each query's max_tokens, leaving room for thinking. */
const THINKING_HEADROOM = 2048

/** Write state.json, then push the changed fields to the daemon. */
async function saveJobState(
  dir: string,
  record: JobState,
  patch: Record<string, unknown>,
): Promise<void> {
  await writeJobState(dir, record)
  if (Object.keys(patch).length > 0) sendRv({ type: 'state', patch })
}

/** Classifier state for one query session. */
export function createClassifierJobState(): ClassifierJobState {
  return {
    prevState: '',
    prevStateSince: Date.now(),
    accumulatedOutputs: {},
    lastClassifyAt: 0,
    capturedIntent: '',
    inFlight: null,
    nameInFlight: false,
    dispatchEmitted: false,
    latestAsk: '',
    kicked: false,
    lastMsgCount: 0,
    permissionBridgeSubscribed: false,
    bridgeWriteChain: Promise.resolve(),
    lastEmittedDetail: '',
    lastResult: null,
  }
}

/** tengu_bg_classifier_config: model and thinking for classifying and naming. */
function classifierConfig(): {
  useSmallFastModel?: boolean
  disableThinking?: boolean
} {
  return getFeatureValue_CACHED_MAY_BE_STALE<{
    useSmallFastModel?: boolean
    disableThinking?: boolean
  }>('tengu_bg_classifier_config', {
    useSmallFastModel: true,
    disableThinking: true,
  })
}

/** The small fast model when configured, else the main loop's. */
function classifierModel(): string {
  return classifierConfig()?.useSmallFastModel
    ? getSmallFastModel()
    : getMainLoopModel()
}

/** The query's `thinking` value and the max_tokens headroom that goes with it. */
function classifierThinking(
  model: string,
): [thinking: false | undefined, headroom: number] {
  if (classifierConfig()?.disableThinking) return [false, 0]
  return [undefined, THINKING_HEADROOM]
}

/** This process was launched to continue or resume a conversation. */
function isResumeLaunch(): boolean {
  return process.argv.some(
    arg =>
      arg === '-c' ||
      arg === '--continue' ||
      arg === '-r' ||
      arg === '--resume' ||
      arg.startsWith('--resume=') ||
      arg.startsWith('-r='),
  )
}

/** `surface_<name>: true` for each surface, added to the classifier events. */
function surfaceFields(surfaces: Set<string>): Record<string, true> {
  const fields: Record<string, true> = {}
  for (const surface of surfaces) fields[`surface_${surface}`] = true
  return fields
}

/** Record the dispatch once per session, unless it continued a conversation. */
function logDispatchOnce(
  state: ClassifierJobState,
  agentType: string,
  surfaces: Set<string>,
): void {
  if (!isBgSession() || state.dispatchEmitted) return
  state.dispatchEmitted = true
  if (isResumeLaunch()) return
  logEvent('tengu_bg_agent_dispatch', {
    agent:
      agentType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    source: (process.env.CLAUDE_BG_SOURCE ??
      'shell') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    intentLength: state.capturedIntent.length,
    ...surfaceFields(surfaces),
  })
}

/** Keep the first prompt as the job's intent. */
export function captureIntent(
  state: ClassifierJobState,
  prompt: string | undefined,
): string {
  if (state.capturedIntent || !prompt) return state.capturedIntent
  state.capturedIntent = truncateByCodePoints(
    redact(textAfterSystemReminders(prompt)),
    500,
  )
  return state.capturedIntent
}

export function captureLatestAsk(
  state: ClassifierJobState,
  content: string | undefined,
): void {
  if (!content) return
  state.latestAsk = truncateByCodePoints(
    redact(textAfterSystemReminders(content)),
    300,
  )
}

/** The text after the last system reminder, trimmed. */
function textAfterSystemReminders(text: string): string {
  const closeTag = '</system-reminder>'
  const end = text.lastIndexOf(closeTag)
  return (end >= 0 ? text.slice(end + closeTag.length) : text).trim()
}

/** Mark the job active as a turn starts, once per turn. */
export function markTurnActive(
  state: ClassifierJobState,
  jobId: string,
  prompt: string | undefined,
): void {
  ensurePermissionBridge(state)
  disarmStartupWedgeWatchdog()
  if (state.kicked) return
  state.kicked = true
  state.bridgeWriteChain = state.bridgeWriteChain
    .then(() => setJobActive(jobId, prompt))
    .catch(logError)
}

/** Classify in the middle of a turn, at most every MIDTURN_INTERVAL_MS. */
export function classifyAndPushDebounced(
  state: ClassifierJobState,
  jobId: string,
  agentType: string,
  messages: AssistantMessage[],
  hasRunningTasks: boolean,
  engine: ClassifierEngine,
  surfaces: Set<string>,
): void {
  if (!state.kicked) {
    state.kicked = true
    setJobActive(jobId).catch(logError)
  }
  const now = Date.now()
  if (now - state.lastClassifyAt < MIDTURN_INTERVAL_MS) return
  if (state.inFlight) return
  state.lastClassifyAt = now
  classifyAndPush(
    state,
    jobId,
    agentType,
    state.capturedIntent,
    messages,
    hasRunningTasks,
    engine,
    surfaces,
    true,
  ).catch(logError)
}

async function setJobActive(jobId: string, prompt?: string): Promise<void> {
  const dir = getJobDir(jobId),
    record = await readJobState(dir)
  if (!record) return
  if (record.tempo === 'active') return
  if (isSettledJob(record) && !prompt) return
  const now = new Date().toISOString()
  await saveJobState(
    dir,
    {
      ...record,
      tempo: 'active',
      inFlight: getInflightWork(),
      needs: undefined,
      block: undefined,
      suggestedReply: undefined,
      output: null,
      updatedAt: now,
    },
    { tempo: 'active', needs: '' },
  )
  if (prompt)
    appendFile(
      join(dir, 'timeline.jsonl'),
      jsonStringify({
        at: now,
        state: record.state,
        detail: truncate(
          redact(textAfterSystemReminders(prompt)),
          MAX_FIELD_CHARS,
          true,
        ),
        text: '',
      }) + '\n',
      'utf-8',
    ).catch(logError)
}

/**
 * Mark the job blocked on a pending approval or question (its text becomes
 * `needs`, its questions `block`), or active again when `action` is null.
 */
export async function setPermissionBlock(
  jobId: string,
  action: PendingAction | null,
): Promise<void> {
  const dir = getJobDir(jobId),
    needs = action?.text ?? null,
    record = await readJobState(dir)
  if (!record) return
  if (needs) {
    if (isTerminalJobState(record.state)) return
    if (record.tempo === 'blocked' && record.needs === needs) return
  } else if (record.tempo !== 'blocked') return
  // Check again right before writing
  const latest = (await readJobState(dir)) ?? record
  if (needs) {
    if (isTerminalJobState(latest.state)) return
    if (latest.tempo === 'blocked' && latest.needs === needs) return
  } else if (latest.tempo !== 'blocked') return
  const tempo = needs ? 'blocked' : 'active'
  await saveJobState(
    dir,
    {
      ...latest,
      tempo,
      inFlight: getInflightWork(),
      needs: needs ?? undefined,
      block: action?.questions ? { questions: action.questions } : undefined,
      suggestedReply: undefined,
      updatedAt: new Date().toISOString(),
    },
    { tempo, needs: needs ?? '' },
  )
}

export async function setWorktreeOwnership(
  jobId: string,
  worktreeSession: PersistedWorktreeSession | null,
): Promise<void> {
  const dir = getJobDir(jobId),
    record = await readJobState(dir)
  if (!record) return
  const fields = worktreeOwnershipFields(worktreeSession, record)
  if (
    fields.worktreePath === record.worktreePath &&
    fields.worktreeBranch === record.worktreeBranch &&
    fields.worktreeHookBased === record.worktreeHookBased
  )
    return
  await saveJobState(
    dir,
    { ...record, ...fields, updatedAt: new Date().toISOString() },
    {},
  )
}

/**
 * Follow permission prompts and worktree changes into the job state. Subscribes
 * once; writes only in a background session. Each write waits for the
 * classification in flight.
 */
export function ensurePermissionBridge(state: ClassifierJobState): void {
  if (state.permissionBridgeSubscribed) return
  state.permissionBridgeSubscribed = true
  needsInputSignal.subscribe(action => {
    if (!isBgSession()) return
    const jobId = getJobShortId()
    state.bridgeWriteChain = state.bridgeWriteChain
      .then(() => state.inFlight ?? undefined)
      .catch(() => {})
      .then(() =>
        setPermissionBlock(jobId, action).catch(error => {
          if (!isENOENT(error)) logError(error)
        }),
      )
  })
  worktreeStateSignal.subscribe(worktreeSession => {
    if (!isBgSession()) return
    const jobId = getJobShortId()
    state.bridgeWriteChain = state.bridgeWriteChain
      .then(() => state.inFlight ?? undefined)
      .catch(() => {})
      .then(() =>
        setWorktreeOwnership(jobId, worktreeSession).catch(error => {
          if (!isENOENT(error)) logError(error)
        }),
      )
  })
}

/**
 * A turn was cut short (aborted, or stopped by a hook): a job still shown as
 * active goes back to idle.
 */
export function markTurnAborted(
  state: ClassifierJobState,
  jobId: string,
): void {
  state.kicked = false
  const dir = getJobDir(jobId)
  state.bridgeWriteChain = state.bridgeWriteChain
    .then(() => state.inFlight ?? undefined)
    .catch(() => {})
    .then(async () => {
      const record = await readJobState(dir)
      if (!record || record.tempo !== 'active') return
      await saveJobState(
        dir,
        {
          ...record,
          tempo: 'idle',
          inFlight: getInflightWork(),
          updatedAt: new Date().toISOString(),
        },
        { tempo: 'idle' },
      )
    })
    .catch(logError)
}

/** Record an API error that ended a turn. */
export async function markApiFailure(
  state: ClassifierJobState,
  jobId: string,
  apiError: unknown,
  errorText: string,
): Promise<void> {
  const failure = stateForApiError(apiError, errorText)
  if (!failure) return
  const dir = getJobDir(jobId),
    // Without the login hint and the authentication prefix
    message = errorText
      .replace(/^Please run \/login · /, '')
      .replace(/^Failed to authenticate\. /, '')
      .replace(/ · Please run \/login$/, '')
      .replace(/^Not logged in$/, ''),
    detail = truncate(
      redact(message.replace(/\s+/g, ' ').trim()),
      MAX_FIELD_CHARS,
    ),
    needs = `${failure.needs}${detail ? ` · ${detail}` : ''}`
  state.bridgeWriteChain = state.bridgeWriteChain
    .then(() => state.inFlight ?? undefined)
    .catch(() => {})
    .then(async () => {
      const record = await readJobState(dir)
      if (!record || isSettledJob(record)) return
      const now = new Date().toISOString(),
        tempo = failure.state === 'failed' ? 'idle' : 'blocked',
        recordNeeds = failure.state === 'failed' ? undefined : needs
      await saveJobState(
        dir,
        {
          ...record,
          state: failure.state,
          detail,
          tempo,
          inFlight: getInflightWork(),
          needs: recordNeeds,
          block: undefined,
          updatedAt: now,
          firstTerminalAt:
            failure.state === 'failed' && !record.firstTerminalAt
              ? now
              : record.firstTerminalAt,
        },
        { state: failure.state, detail, tempo, needs: recordNeeds ?? '' },
      )
      appendFile(
        join(dir, 'timeline.jsonl'),
        jsonStringify({
          at: now,
          state: failure.state,
          detail,
          text: detail,
        }) + '\n',
        'utf-8',
      ).catch(logError)
    })
    .catch(logError)
  await state.bridgeWriteChain
  state.prevState = failure.state
  state.kicked = false
}

const NAME_ATTEMPTS = 3

/** Labels that say nothing about the job. */
const PLACEHOLDER_NAME_RE =
  /^(unspecified|untitled|unnamed)\b|^(unknown|no) (request|task|job|input)\b/

/** Give an unnamed job a short label that no live job is using. */
async function nameJob(
  dir: string,
  intent: string,
  agentText?: string,
): Promise<void> {
  const jobs = await listJobs().catch(() => []),
    taken = new Set(
      jobs
        .filter(
          job => !isTerminalJobState(job.state.state) && job.state.name,
        )
        .map(job => job.state.name),
    )
  let name = ''
  for (let attempt = 0; attempt < NAME_ATTEMPTS; attempt++) {
    const avoid =
      taken.size > 0
        ? `

Avoid these (already taken): ${[...taken].join(', ')}`
        : ''
    const model = classifierModel(),
      [thinking, headroom] = classifierThinking(model)
    const response = await sideQuery({
      querySource: 'agent_namer',
      model,
      thinking,
      max_tokens: 32 + headroom,
      maxRetries: 1,
      skipSystemPromptPrefix: true,
      messages: [
        {
          role: 'user',
          content: `2-4 word lowercase label for this job.
User: "${truncate(intent, 300)}"${
            agentText
              ? `
Agent: "${truncate(agentText, 300)}"`
              : ''
          }

Include the MOST SPECIFIC identifier (component/file/feature). Skip generic
verbs like fix/add/update. Respond with ONLY the label.${avoid}`,
        },
      ],
    }).catch(() => null)
    const block = response?.content.find(b => b.type === 'text')
    if (block?.type !== 'text') {
      logFeatureSad('job_name', 'side_query_failed')
      return
    }
    name = truncate(block.text.trim().toLowerCase(), 40)
    if (!name || PLACEHOLDER_NAME_RE.test(name)) {
      logFeatureSad('job_name', 'degenerate_label')
      return
    }
    if (!taken.has(name)) break
    taken.add(name)
  }
  if (taken.has(name)) {
    logFeatureSad('job_name', 'all_names_taken')
    return
  }
  const record = await readJobState(dir)
  if (!record) {
    logFeatureSad('job_name', 'state_gone_after_gen')
    return
  }
  if (record.name) {
    logFeatureOk('job_name')
    return
  }
  await saveJobState(
    dir,
    {
      ...record,
      name,
      nameSource: 'auto',
      updatedAt: new Date().toISOString(),
    },
    { name },
  )
  applySessionName(name, 'auto').catch(logError)
  logFeatureOk('job_name')
}

/** Classify the turn and write the result, one classification at a time. */
export async function classifyAndPush(
  state: ClassifierJobState,
  jobId: string,
  agentType: string,
  intent: string,
  messages: AssistantMessage[],
  hasRunningTasks: boolean,
  engine: ClassifierEngine,
  surfaces: Set<string> = new Set(),
  midturn = false,
): Promise<void> {
  logDispatchOnce(state, agentType, surfaces)
  const previous = state.inFlight
  if (previous)
    await Promise.race([
      previous.catch(logError),
      sleep(60_000, undefined, { unref: true }),
    ])
  const run = classifySession(
    state,
    jobId,
    agentType,
    intent,
    messages,
    hasRunningTasks,
    engine,
    surfaces,
    midturn,
  )
  state.inFlight = run
  try {
    await run
  } finally {
    if (state.inFlight === run) state.inFlight = null
    state.kicked = false
  }
}

/** "Tool · what it is doing" for the last tool call. */
function describeLastToolUse(messages: AssistantMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const content = messages[i]?.message.content
    if (!Array.isArray(content)) continue
    const block = content.findLast(
      b => b.type === 'tool_use' && b.name !== TOOL_SEARCH_TOOL_NAME,
    )
    if (block?.type !== 'tool_use') continue
    const input = block.input as Record<string, unknown> | undefined
    const question =
      Array.isArray(input?.questions) &&
      typeof input.questions[0]?.question === 'string'
        ? input.questions[0].question
        : undefined
    const target =
      question ??
      (typeof input?.description === 'string'
        ? input.description
        : typeof input?.command === 'string'
          ? input.command
          : typeof input?.file_path === 'string'
            ? input.file_path
            : typeof input?.pattern === 'string'
              ? input.pattern
              : '')
    return target
      ? `${block.name} · ${truncate(redact(target), 80)}`
      : block.name
  }
  return 'working'
}

async function classifySession(
  state: ClassifierJobState,
  jobId: string,
  agentType: string,
  intent: string,
  messages: AssistantMessage[],
  hasRunningTasks: boolean,
  engine: ClassifierEngine,
  surfaces: Set<string>,
  midturn: boolean,
): Promise<void> {
  const dir = getJobDir(jobId),
    record = await readJobState(dir),
    messageCount = messages.length
  if (
    record &&
    isTerminalJobState(record.state) &&
    record.tempo !== 'active' &&
    messageCount === state.lastMsgCount
  )
    return
  if (record && isTerminalJobState(record.state)) {
    state.prevState = ''
    state.prevStateSince = Date.parse(record.updatedAt) || Date.now()
  } else if (record && record.state !== state.prevState) {
    state.prevState = record.state
    state.prevStateSince = Date.parse(record.updatedAt) || Date.now()
  }
  let result: ClassifiedResult | null | undefined,
    text = ''
  if (midturn) {
    if (record?.tempo === 'blocked') return
    result = {
      state: 'working',
      tempo: 'active',
      detail: describeLastToolUse(messages),
      needs: undefined,
      output: {},
      source: 'midturn',
    }
  } else {
    // The text added since the last classification, or all of it. API error
    // messages are not session content.
    const from = state.lastMsgCount < messageCount ? state.lastMsgCount : 0,
      assistantText = messages
        .slice(from)
        .filter(message => !message.isApiErrorMessage)
        .map(message => getAssistantMessageText(message) ?? '')
        .filter(Boolean)
        .join('\n\n')
    text = redact(assistantText)
    result = await classify(
      text,
      state.prevState || 'working',
      state.latestAsk,
      summarizeToolCalls(messages),
      Math.round((Date.now() - state.prevStateSince) / 60_000),
      engine,
      surfaces,
    )
  }
  if (!result) return
  // With agents still running the job cannot be settled or waiting
  if (hasRunningTasks) {
    if (isTerminalJobState(result.state))
      result.state = state.prevState || 'working'
    if (result.tempo === 'idle' || result.tempo === 'blocked')
      result.tempo = 'active'
  } else if (
    !midturn &&
    result.tempo === 'active' &&
    result.state === 'working'
  ) {
    // The turn is over and nothing is left running
    result.tempo = 'idle'
  }
  if (result.state !== state.prevState) {
    state.prevState = result.state
    state.prevStateSince = Date.now()
  }
  state.accumulatedOutputs = result.output
  state.onClassified?.(result, midturn)
  if (!isBgSession()) {
    if (!midturn) state.lastMsgCount = messageCount
    if (isFleetViewWatching())
      await updateSessionActivity({
        state: result.state,
        detail: result.detail,
        tempo: isTerminalJobState(result.state) ? 'idle' : result.tempo,
        needs: result.tempo === 'blocked' ? result.needs : undefined,
      })
    return
  }
  const jobIntent = intent || state.capturedIntent,
    current = await readJobState(dir)
  // Someone else settled the job meanwhile
  if (
    current &&
    isSettledJob(current) &&
    current.updatedAt !== record?.updatedAt
  )
    return
  if (!midturn) state.lastMsgCount = messageCount
  await mkdir(dir, { recursive: true }).catch(logError)
  const transcriptPath = getMaterializedSessionFile() ?? getTranscriptPath(),
    offset =
      current?.linkScanPath && current.linkScanPath !== transcriptPath
        ? 0
        : (current?.linkScanOffset ?? 0),
    { children, linkScanOffset, worktree } = await scanLinkRecords(
      transcriptPath,
      current?.children ?? null,
      offset,
    ),
    now = new Date().toISOString(),
    latest = (await readJobState(dir)) ?? current,
    blockedMeanwhile =
      latest?.tempo === 'blocked' && latest.updatedAt !== record?.updatedAt,
    firstTerminal =
      isTerminalJobState(result.state) && !latest?.firstTerminalAt
  if (firstTerminal)
    logEvent('tengu_bg_agent_terminal', {
      agent:
        agentType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      outcome:
        result.state as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      durationMs: latest ? Date.now() - Date.parse(latest.createdAt) : 0,
      classifySource:
        result.source as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      ...surfaceFields(surfaces),
    })
  const tempo = isTerminalJobState(result.state)
      ? 'idle'
      : blockedMeanwhile
        ? 'blocked'
        : result.tempo,
    needs = isTerminalJobState(result.state)
      ? undefined
      : blockedMeanwhile
        ? latest?.needs
        : result.tempo === 'blocked'
          ? result.needs
          : undefined
  if (!midturn)
    state.lastResult = {
      tempo,
      block:
        isTerminalJobState(result.state) || !blockedMeanwhile
          ? undefined
          : latest?.block,
      needs,
    }
  await saveJobState(
    dir,
    {
      state: result.state,
      detail: result.detail,
      tempo,
      inFlight: getInflightWork(),
      needs,
      // Questions written while this classification ran are kept
      block:
        isTerminalJobState(result.state) || !blockedMeanwhile
          ? undefined
          : latest?.block,
      output:
        Object.keys(state.accumulatedOutputs).length > 0
          ? state.accumulatedOutputs
          : null,
      children,
      linkScanOffset,
      linkScanPath: transcriptPath,
      template: agentType,
      routine: latest?.routine,
      respawnFlags: latest?.respawnFlags ?? [],
      intent: latest?.intent ?? jobIntent,
      initialPrompt: latest?.initialPrompt,
      name: latest?.name,
      nameSource: latest?.nameSource,
      color: latest?.color,
      sessionId: latest?.sessionId ?? getSessionId(),
      resumeSessionId: getSessionId(),
      daemonShort: latest?.daemonShort,
      cliVersion: MACRO.VERSION,
      cwd: latest?.cwd ?? getCwd(),
      ...worktreeOwnershipFields(worktree, latest),
      originCwd: latest?.originCwd,
      bridgeSessionId: latest?.bridgeSessionId,
      bridgeSessionSeq: latest?.bridgeSessionSeq,
      bgIsolation: latest?.bgIsolation,
      providerEnv: latest?.providerEnv,
      backend: latest?.backend ?? 'daemon',
      createdAt: latest?.createdAt ?? now,
      updatedAt: now,
      firstTerminalAt: firstTerminal ? now : (latest?.firstTerminalAt ?? null),
    },
    {
      state: result.state,
      detail: result.detail,
      tempo,
      needs: needs ?? '',
    },
  )
  appendFile(
    join(dir, 'timeline.jsonl'),
    jsonStringify({
      at: now,
      state: result.state,
      detail: result.detail,
      text: tailSurrogateSafe(text, 4000),
    }) + '\n',
    'utf-8',
  ).catch(logError)
  const nameIntent = current?.intent || jobIntent
  if (!current?.name && nameIntent && engine === 'llm' && !state.nameInFlight) {
    // The first reply, or the tools called, helps to name the job
    const firstReply = messages
        .filter(message => !message.isApiErrorMessage)
        .map(getAssistantMessageText)
        .find(Boolean),
      toolSummary = firstReply ? '' : summarizeToolCalls(messages),
      agentText = truncateByCodePoints(
        redact(firstReply ?? (toolSummary ? `[calling ${toolSummary}]` : '')),
        500,
      )
    state.nameInFlight = true
    nameJob(dir, nameIntent, agentText)
      .catch(logError)
      .finally(() => {
        state.nameInFlight = false
      })
  }
  logForDebugging(
    `[classifier] ${state.prevState} · ${result.detail}${needs ? ` · needs: ${needs}` : ''}`,
  )
}

// Tools that only schedule or watch, left out of the tool summary
const SCHEDULING_TOOL_NAMES = new Set([
  SCHEDULE_WAKEUP_TOOL_NAME,
  CRON_CREATE_TOOL_NAME,
  MONITOR_TOOL_NAME,
])

/**
 * The five most called tools by name, e.g. "Bash×3, Read". The scheduling and
 * watching tools are not counted.
 */
export function summarizeToolCalls(messages: AssistantMessage[]): string {
  const counts = new Map<string, number>()
  for (const message of messages) {
    if (Array.isArray(message.message.content)) {
      for (const block of message.message.content) {
        if (
          block.type === 'tool_use' &&
          !SCHEDULING_TOOL_NAMES.has(block.name)
        )
          counts.set(block.name, (counts.get(block.name) ?? 0) + 1)
      }
    }
  }
  return [...counts]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([name, total]) => (total > 1 ? `${name}×${total}` : name))
    .join(', ')
}

/**
 * Classify the assistant text: the rules first, then the engine. When the model
 * gives no usable reply the rules' fallback is used.
 */
export async function classify(
  text: string,
  prevState: string,
  latestAsk: string,
  toolSummary: string,
  minsInState: number,
  engine: ClassifierEngine,
  surfaces: Set<string> = new Set(),
): Promise<ClassifiedResult | null> {
  const startedAt = Date.now(),
    heuristic = classifyByHeuristic(text)
  let path: 'preclassify' | 'heuristic' | 'apiError' | 'llm'
  const usage = {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  }
  let attempts = 0,
    result: ClassifiedResult | null
  if (heuristic) {
    path = 'preclassify'
    result = { ...mergeClassification({}, prevState, heuristic), source: path }
  } else if (engine === 'heuristic') {
    path = 'heuristic'
    result = {
      ...mergeClassification({}, prevState, heuristicFallback(text)),
      source: path,
    }
  } else {
    const tail = text.slice(-CLASSIFIER_TAIL_CHARS),
      userMessage = buildClassifierMessage({
        tail,
        prev: prevState,
        latestAsk,
        toolSummary,
        minsInState,
      }),
      cacheControl = getCacheControl({
        ttl: should1hCacheTTL('agent_classifier') ? '1h' : undefined,
        scope: shouldUseGlobalCacheScope() ? 'global' : undefined,
      }),
      model = classifierModel(),
      [thinking, headroom] = classifierThinking(model)
    path = 'apiError'
    let reply: ReturnType<typeof parseClassifierReply> = null
    for (let attempt = 0; attempt < 2 && !reply; attempt++) {
      attempts = attempt + 1
      let response
      try {
        response = await sideQuery({
          querySource: 'agent_classifier',
          model,
          thinking,
          max_tokens: 1024 + headroom,
          maxRetries: 3,
          skipSystemPromptPrefix: true,
          system: [
            {
              type: 'text',
              text: CLASSIFIER_SYSTEM_PROMPT,
              cache_control: cacheControl,
            },
          ],
          messages: [
            {
              role: 'user',
              content:
                attempt === 0
                  ? userMessage
                  : `${userMessage}

Previous response was not valid JSON. Respond with ONLY the JSON object, nothing else.`,
            },
          ],
        })
      } catch (error) {
        logForDebugging(`[classifier] sideQuery failed: ${error}`)
        break
      }
      path = 'llm'
      const responseUsage = response.usage
      if (responseUsage) {
        usage.input_tokens += responseUsage.input_tokens
        usage.output_tokens += responseUsage.output_tokens
        usage.cache_read_input_tokens +=
          responseUsage.cache_read_input_tokens ?? 0
        usage.cache_creation_input_tokens +=
          responseUsage.cache_creation_input_tokens ?? 0
      }
      const block = response.content.find(b => b.type === 'text'),
        replyText = block?.type === 'text' ? block.text.trim() : ''
      if (!replyText) {
        logForDebugging(
          `[classifier] no text block in response, types=${response.content.map(b => b.type).join(',')}`,
        )
        continue
      }
      reply = parseClassifierReply(replyText)
    }
    result = reply
      ? { ...mergeClassification(reply, prevState, null), source: 'llm' }
      : {
          ...mergeClassification({}, prevState, heuristicFallback(text)),
          source: 'heuristic',
        }
  }
  logEvent('tengu_bg_classify', {
    path: path as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    engine:
      engine as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    ...surfaceFields(surfaces),
    branch: (heuristic?.branch ??
      (path === 'heuristic'
        ? 'heuristic'
        : 'none')) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    closingShape: closingShape(
      text,
    ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    prevState:
      prevState as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    newState: (result?.state ??
      'null') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    stateChanged: result !== null && result.state !== prevState,
    minsInPrevState: Math.round(minsInState),
    durationMs: Date.now() - startedAt,
    tailChars: text.length,
    ...(path === 'llm' && {
      attempts,
      inputTokens: usage.input_tokens,
      outputTokens: usage.output_tokens,
      cacheReadInputTokens: usage.cache_read_input_tokens,
      cacheCreationInputTokens: usage.cache_creation_input_tokens,
    }),
  })
  return result
}

/**
 * The job's worktree fields after `worktreeSession`: undefined keeps the
 * previous ones; leaving, or entering an existing worktree, clears them.
 */
export function worktreeOwnershipFields(
  worktreeSession: PersistedWorktreeSession | null | undefined,
  previous?: Pick<
    JobState,
    'worktreePath' | 'worktreeBranch' | 'worktreeHookBased'
  > | null,
) {
  if (worktreeSession === undefined)
    return {
      worktreePath: previous?.worktreePath,
      worktreeBranch: previous?.worktreeBranch,
      worktreeHookBased: previous?.worktreeHookBased,
    }
  if (worktreeSession === null || worktreeSession.enteredExisting)
    return {
      worktreePath: undefined,
      worktreeBranch: undefined,
      worktreeHookBased: undefined,
    }
  return {
    worktreePath: worktreeSession.worktreePath,
    worktreeBranch: worktreeSession.worktreeBranch,
    worktreeHookBased: worktreeSession.hookBased,
  }
}

export const LINK_SCAN_MAX_BYTES = 4 * 1024 * 1024

/**
 * Read the transcript from `offset` (from the start if it shrank, at most the
 * last LINK_SCAN_MAX_BYTES) for pull request links and the worktree session.
 * The returned offset ends at the last complete line.
 */
export async function scanLinkRecords(
  transcriptPath: string,
  children: JobState['children'],
  offset: number,
): Promise<{
  children: JobState['children']
  linkScanOffset: number
  worktree?: PersistedWorktreeSession | null
}> {
  let handle
  try {
    handle = await open(transcriptPath, 'r')
  } catch {
    return { children, linkScanOffset: offset }
  }
  let start = offset
  try {
    const { size } = await handle.stat()
    if (size === offset) return { children, linkScanOffset: size }
    start = size < offset ? 0 : offset
    if (size - start > LINK_SCAN_MAX_BYTES) start = size - LINK_SCAN_MAX_BYTES
    const buffer = Buffer.alloc(size - start)
    await handle.read(buffer, 0, buffer.length, start)
    const lastNewline = buffer.lastIndexOf(10)
    if (lastNewline < 0) return { children, linkScanOffset: start }
    const text = buffer.toString('utf-8', 0, lastNewline),
      links = new Map((children ?? []).map(child => [child.href, child]))
    let worktree: PersistedWorktreeSession | null | undefined
    for (const line of text.split('\n')) {
      let isPrLink = line.includes('"pr-link"'),
        isWorktreeState = line.includes('"worktree-state"'),
        isFrameLink = false
      if (!isPrLink && !isWorktreeState && !isFrameLink) continue
      try {
        const entry = jsonParse(line)
        if (entry.type === 'pr-link' && entry.prUrl)
          links.set(entry.prUrl, {
            id: String(entry.prNumber ?? entry.prUrl),
            href: entry.prUrl,
            kind: 'pr',
          })
        else if (entry.type === 'worktree-state')
          worktree = entry.worktreeSession ?? null
      } catch {}
    }
    return {
      children: links.size > 0 ? [...links.values()] : children,
      linkScanOffset: start + lastNewline + 1,
      worktree,
    }
  } catch (error) {
    logForDebugging(`[classifier] scanLinkRecords error: ${error}`)
    return { children, linkScanOffset: start }
  } finally {
    await handle.close().catch(logError)
  }
}
