// The `claude agents` view: background jobs by directory or state, with a
// prompt that dispatches new ones and a peek panel that replies to them.
import chalk from 'chalk'
import { randomUUID } from 'crypto'
import figures from 'figures'
import { createReadStream } from 'fs'
import { stat } from 'fs/promises'
import {
  basename,
  isAbsolute,
  join,
  relative,
  resolve as resolvePath,
} from 'path'
import * as React from 'react'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react'
import { createInterface } from 'readline'
import { onExit } from 'signal-exit'
import { fileURLToPath, pathToFileURL } from 'url'
import {
  getLastInteractionTime,
  resetInteractionBaseline,
} from '../bootstrap/state.js'
import { AGENT_VIEW_RELAUNCH_ENV_KEY } from '../cli/fleetGate.js'
import { markAgentsFleetUsed } from '../cli/fleetUsage.js'
import { EXIT_COMMAND_ALIASES } from '../commands/exit/index.js'
import { resolveLauncher } from '../commands/update/update.js'
import { getSkillToolCommands } from '../commands.js'
import { AutoUpdaterWrapper } from '../components/AutoUpdaterWrapper.js'
import { CurrentNotification } from '../components/CurrentNotification.js'
import { Byline } from '../components/design-system/Byline.js'
import { Badge } from '../components/design-system/Badge.js'
import { DiffStat } from '../components/design-system/DiffStat.js'
import { KeyboardShortcutHint } from '../components/design-system/KeyboardShortcutHint.js'
import { Clawd } from '../components/LogoV2/Clawd.js'
import {
  getModeFromInput,
  getValueFromInput,
  isInputModeCharacter,
  prependModeCharacterToInput,
} from '../components/PromptInput/inputModes.js'
import { PromptInputFooterSuggestions } from '../components/PromptInput/PromptInputFooterSuggestions.js'
import {
  VoiceIndicator,
  VoiceWarmupHint,
} from '../components/PromptInput/VoiceIndicator.js'
import { SearchBox } from '../components/SearchBox.js'
import { getDefaultCharacters } from '../components/Spinner/utils.js'
import { formatToolUseSummary } from '../components/tasks/RemoteSessionDetailDialog.js'
import {
  BLACK_CIRCLE,
  BULLET_OPERATOR,
  FRAME_ICON,
} from '../constants/figures.js'
import {
  NotificationsProvider,
  useNotifications,
} from '../context/notifications.js'
import { useVoiceState } from '../context/voice.js'
import { holdDaemonLease } from '../daemon/link.js'
import {
  expandPastedTextRefs,
  formatImageRef,
  formatPastedTextRef,
  getPastedTextRefNumLines,
} from '../history.js'
import {
  selectionCopiedNotification,
  useCopyOnSelect,
  useSelectionBgColor,
} from '../hooks/useCopyOnSelect.js'
import { useDoublePress } from '../hooks/useDoublePress.js'
import { usePasteHandler } from '../hooks/usePasteHandler.js'
import { useSearchInput } from '../hooks/useSearchInput.js'
import { useTerminalSize } from '../hooks/useTerminalSize.js'
import { resetVoiceCursor, useVoiceCursor } from '../hooks/useVoiceCursor.js'
import { useVoiceEnabled } from '../hooks/useVoiceEnabled.js'
import {
  useVoiceIntegration,
  useVoiceKeybindingHandler,
} from '../hooks/useVoiceIntegration.js'
import { AlternateScreen } from '../ink/components/AlternateScreen.js'
import type { DOMElement } from '../ink/dom.js'
import type { ClickEvent } from '../ink/events/click-event.js'
import type { KeyboardEvent } from '../ink/events/keyboard-event.js'
import type { WheelEvent } from '../ink/events/wheel-event.js'
import ScrollBox, {
  type ScrollBoxHandle,
} from '../ink/components/ScrollBox.js'
import { PasteEvent } from '../ink/events/paste-event.js'
import { useAnimationFrame } from '../ink/hooks/use-animation-frame.js'
import { useKeepFocus } from '../ink/hooks/use-keep-focus.js'
import { useSelection } from '../ink/hooks/use-selection.js'
import { useTerminalTitle } from '../ink/hooks/use-terminal-title.js'
import instances from '../ink/instances.js'
import { clamp } from '../ink/layout/geometry.js'
import { stringWidth } from '../ink/stringWidth.js'
import { stripAnsi } from '../ink/stripAnsi.js'
import {
  enterAltScreenSequence,
  leaveAltScreenSequence,
} from '../ink/terminal.js'
import { getTerminalFocused } from '../ink/terminal-focus-state.js'
import { OSC, osc } from '../ink/termio/osc.js'
import {
  Box,
  createRoot,
  Link,
  type Root,
  Text,
  useClock,
  useInterval,
  useTerminalFocus,
  useTimeout,
} from '../ink.js'
import {
  claimSpareSession,
  discardSpareSession,
  type DispatchDefaults,
  dispatchExecJob,
  dispatchFleetViewJob,
  FLEET_VIEW_DEFAULT_AGENT,
  type FleetViewAgent,
  getDispatchExtraArgs,
  getSpareSession,
  isBgExecEnabled,
  listFleetViewAgents,
  listSubRepos,
  markSpareSessionReady,
  prewarmSpareSession,
  replaceImageRefsWithPaths,
  respawnJob,
  type RespawnResult,
  setDispatchExtraArgs,
} from '../jobs/fleetViewDefaultAgent.js'
import {
  deleteDraft,
  readDraft,
  saveDraft,
  saveDraftSync,
  sweepExpiredDrafts,
} from '../jobs/fleetViewDraft.js'
import {
  attachToJob,
  deleteJob,
  isSupervisorUnreachableMessage,
  JOB_IN_OTHER_TERMINAL_MESSAGE,
  JOB_NOT_RUNNING_MESSAGE,
  listLiveJobIds,
  replyToJob,
  stopJob,
  withPendingReply,
} from '../jobs/record.js'
import {
  adoptRosterOrphans,
  createJobRecord,
  failOrphanedJobs,
  getJobDir,
  isExecJob,
  isSettledJob,
  jobOutcome,
  type JobState,
  listJobs,
  readJobState,
  renameJobForSession,
  setJobPinned,
  watchJobState,
  withJobOrderLock,
  writeJobOrder,
  writeJobState,
  writeJobStateOrder,
} from '../jobs/state.js'
import { KeybindingSetup } from '../keybindings/KeybindingProviderSetup.js'
// Side-effect import; no visible usage.
import '../routines/loadRoutines.js'
import '../routines/triggers.js'
import {
  logFeatureBad,
  logFeatureOk,
  logFeatureSad,
} from '../services/analytics/featureHealth.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
// Side-effect import; no visible usage.
import '../services/policyLimits/index.js'
import { AppStateProvider } from '../state/AppState.js'
import { useAppState } from '../state/appStoreContext.js'
import type { AppState } from '../state/AppStateStore.js'
import {
  AGENT_COLOR_TO_THEME_COLOR,
  isAgentColor,
} from '../tools/AgentTool/agentColorManager.js'
import { TOOL_SEARCH_TOOL_NAME } from '../tools/ToolSearchTool/prompt.js'
import type { Theme } from '../utils/theme.js'
import { parseAntspaceFrameId } from '../utils/antspaceFrame.js'
import { count, uniq } from '../utils/array.js'
import { openBrowser, openPath } from '../utils/browser.js'
import { registerCleanup } from '../utils/cleanupRegistry.js'
import {
  removeFleetViewHeartbeat,
  type SessionStatus,
} from '../utils/concurrentSessions.js'
import {
  getGlobalConfig,
  type PastedContent,
  saveGlobalConfig,
} from '../utils/config.js'
import { getCwd } from '../utils/cwd.js'
import { logForDebugging } from '../utils/debug.js'
import { isEnvTruthy } from '../utils/envUtils.js'
import { errorMessage } from '../utils/errors.js'
import { formatDuration } from '../utils/format.js'
import { tailFile } from '../utils/fsOperations.js'
import {
  isFleetViewFullscreen,
  isMouseTrackingEnabled,
} from '../utils/fullscreen.js'
import {
  fetchPrDetailsSafe,
  fetchPrStatusesBatch,
  getPrStatusTone,
  loadPrStatusCache,
  type PrDetails,
  writePrStatusCache,
} from '../utils/ghPrStatus.js'
import { findCanonicalGitRoot } from '../utils/git.js'
import { PASTE_THRESHOLD } from '../utils/imagePaste.js'
import { countGraphemes, splitGraphemes } from '../utils/intl.js'
import { logError } from '../utils/log.js'
import {
  getLogoDisplayData,
  truncatePath,
} from '../utils/logoV2Utils.js'
import {
  getMainLoopModel,
  renderModelSetting,
} from '../utils/model/model.js'
import { shortenHomePath } from '../utils/path.js'
import { expandTilde } from '../utils/permissions/pathValidation.js'
import { getPlatform } from '../utils/platform.js'
import { editPromptInEditor } from '../utils/promptEditor.js'
import { getPrStatusPollIntervalMs } from '../utils/prStatusPollInterval.js'
import { redact } from '../utils/redact.js'
import { relaunchSession } from '../utils/relaunch.js'
import { safeSetRawMode } from '../utils/safeSetRawMode.js'
import {
  canonicalizePath,
  getProjectDir,
} from '../utils/sessionStoragePortable.js'
import { jsonParse } from '../utils/slowOperations.js'
import {
  countCharInString,
  firstLineOf,
  plural,
  textBefore,
} from '../utils/stringUtils.js'
import { truncateStartToWidth } from '../utils/truncate.js'
import {
  listAllLiveSessions,
  sendControlToUdsSocket,
} from '../utils/udsClient.js'
import {
  type FleetDispatchDefaults,
  FleetDispatchDefaultsByline,
  normalizeDispatchDefaults,
} from './FleetDispatchDefaults.js'
import {
  FleetQuestionPreview,
  optionLabelForKey,
} from './FleetQuestionPreview.js'

type Activity =
  | 'success'
  | 'failure'
  | 'stopped'
  | 'flowing'
  | 'slowing'
  | 'stuck'

export type Job = { id: string; state: JobState; activity: Activity }

type Band = 'blocked' | 'completed' | 'active'

type StateBucket = 'review' | 'blocked' | 'working' | 'done'

type GroupMode = 'directory' | 'state'

type PrStatuses = Map<string, PrDetails | null>

type StatusSegment = { text: string; color: keyof Theme | undefined }

type ChildRow = {
  row: { id: string; href: string; kind?: 'pr' | 'frame' }
  label: string
  status: StatusSegment[]
  diffStat?: { additions: number; deletions: number }
  color?: keyof Theme
  sortRank: number
}

type Suggestion = {
  kind: 'agent' | 'repo' | 'skill' | 'routine'
  name: string
  description: string
}

type ParsedDispatch = {
  template: FleetViewAgent
  intent: string
  matched: boolean
  cwd?: string
  routine?: string
  /** A shell command to run as an exec job. */
  exec?: string
}

type LoopKicks = { count: number; nextAt: number | null; mtimeMs: number }

/**
 * The row (or group) whose ctrl+x waits for a second press. A row keeps the
 * group and state-view sort key it had when armed.
 */
type DeleteArmed = {
  id: string
  justKilled: boolean
  group?: string
  sortKey?: number
}

type FleetAction =
  | { type: 'done' }
  | {
      type: 'open'
      job: Job
      query?: string
      /** Folded group keys */
      collapsed: string[]
      groupMode: GroupMode
      jobs: Job[] | null
      loopKicks: Map<string, LoopKicks>
      statuses: Map<string, SessionStatus>
      statusesTs: number
      prStatuses: PrStatuses
      freshDispatch?: boolean
      /** The respawn already made while the list was up */
      respawnResult?: Awaited<ReturnType<typeof respawnOrError>>
    }

const AGE_MIN_WIDTH = 3
const MIN_DISPATCH_LENGTH = 4
const ROW_PREFIX_WIDTH = 2
/**
 * How long without any interaction before the view restarts into a new build,
 * and how often it checks.
 */
export const AUTO_RELAUNCH_UNFOCUSED_MS = 3_600_000
/** Least time between two automatic restarts. */
export const AUTO_RELAUNCH_MIN_INTERVAL_MS = 21_600_000
/** Env var that hands the time of an automatic restart to the new process. */
export const AUTO_RELAUNCH_ENV_KEY = 'CLAUDE_AGENTS_AUTO_RELAUNCHED_AT'

/** Keys of `map` that are not in `keys` removed; `map` itself if none. */
export function pruneMap<K, V>(map: Map<K, V>, keys: ReadonlySet<K>): Map<K, V> {
  let pruned: Map<K, V> | undefined
  for (const key of map.keys()) {
    if (!keys.has(key)) (pruned ??= new Map(map)).delete(key)
  }
  return pruned ?? map
}

function jobAge(job: Job): string {
  return formatDuration(
    Math.max(0, Date.now() - Date.parse(job.state.createdAt)),
    { mostSignificantOnly: true },
  )
}

/** "in X" before the next loop run, else the job's age. */
export function formatJobAge(job: Job, nextFireAt?: number | null): string {
  const now = Date.now()
  if (nextFireAt != null && nextFireAt > now) {
    return `in ${formatDuration(nextFireAt - now, { mostSignificantOnly: true })}`
  }
  return jobAge(job)
}

const CONTROL_CHARS_RE = /[\x00-\x08\x0E-\x1F\x7F-\x9F]/g

/**
 * The job's name, else the first words of its (redacted) intent, at most 25
 * columns; without either, `current session` for the current session,
 * `new session` for a `bg` job that is working, else the template name.
 */
export function jobLabel(state: JobState, isCurrentSession = false): string {
  if (state.name) {
    return state.name.replace(CONTROL_CHARS_RE, '').replace(/\s+/g, ' ').trim()
  }
  const maxWidth = 25,
    words = redact(state.intent)
      .replace(CONTROL_CHARS_RE, '')
      .replace(/\s+/g, ' ')
      .trim()
      .split(' ')
      .filter(Boolean)
  if (words.length === 0) {
    if (isCurrentSession) return 'current session'
    if (state.template === 'bg' && state.state === 'working') {
      return 'new session'
    }
    return state.template
      .replace(CONTROL_CHARS_RE, '')
      .replace(/\s+/g, ' ')
      .trim()
  }
  const label =
    words.length > 3 ? `${words.slice(0, 3).join(' ')}…` : words.join(' ')
  if (stringWidth(label) <= maxWidth) return label
  let cut = ''
  let width = 0
  for (const char of splitGraphemes(label)) {
    const charWidth = stringWidth(char)
    if (width + charWidth > maxWidth - 1) break
    cut += char
    width += charWidth
  }
  return `${cut}…`
}

/**
 * When a job gets its name, reveal it over the previous label a character at a
 * time; returns the frame to draw while that runs.
 */
function useNameReveal(label: string, named: boolean) {
  const clock = useClock()
  const previous = useRef({ label, hasName: named, fired: false })
  const [anim, setAnim] = useState<{ old: string; n: number } | null>(null)
  useLayoutEffect(() => {
    if (previous.current.fired || previous.current.hasName || !named) {
      previous.current = {
        label,
        hasName: named,
        fired: previous.current.fired,
      }
      return
    }
    const old = previous.current.label
    previous.current = { label, hasName: true, fired: true }
    const length = Math.max(countGraphemes(old), countGraphemes(label))
    if (length === 0) return
    setAnim({ old, n: 1 })
    let n = 1
    const step = Math.max(16, Math.floor(360 / length))
    let cancel: (() => void) | null = null
    const tick = () => {
      n = n + 1
      if (n >= length) {
        setAnim(null)
        cancel = null
      } else {
        setAnim({ old, n })
        cancel = clock.setTimeout(tick, step)
      }
    }
    cancel = clock.setTimeout(tick, step)
    return () => {
      cancel?.()
      setAnim(null)
    }
  }, [clock, label, named])
  if (!anim) return null
  return labelReplaceFrame(anim.old, label, anim.n)
}

/**
 * One frame of the name reveal: the first `n` graphemes of the new label, then
 * the old label from its `n`th grapheme as far as the wider of the two allows,
 * padded to that width.
 */
export function labelReplaceFrame(
  oldLabel: string,
  newLabel: string,
  n: number,
): { display: string; newLen: number } {
  const oldChars = splitGraphemes(oldLabel),
    newChars = splitGraphemes(newLabel),
    head = newChars.slice(0, Math.min(n, newChars.length)).join(''),
    maxWidth = Math.max(stringWidth(oldLabel), stringWidth(newLabel))
  let width = stringWidth(head),
    tail = ''
  for (const char of oldChars.slice(n)) {
    const charWidth = stringWidth(char)
    if (width + charWidth > maxWidth) break
    tail += char
    width += charWidth
  }
  return {
    display: head + tail + ' '.repeat(maxWidth - width),
    newLen: head.length,
  }
}

function columnWidths(
  jobs: Job[],
  nextFireAt: (job: Job) => number | null | undefined,
  originId?: string,
) {
  const age = Math.max(
      AGE_MIN_WIDTH,
      ...jobs.map(job => stringWidth(formatJobAge(job, nextFireAt(job)))),
    ),
    label = Math.min(
      40,
      Math.max(
        12,
        ...jobs.map(
          job =>
            stringWidth(jobLabel(job.state, job.id === originId)) +
            // A colored name is padded by the badge
            (isAgentColor(job.state.color) ? 2 : 0),
        ),
      ),
    )
  return { age, label, prefix: ROW_PREFIX_WIDTH + label }
}

/**
 * The outcome of a finished job (a default-agent job whose PRs are all merged
 * counts as success), else how recently a running one was updated. A
 * self-driving job that ended in success is rated by recency like a running one.
 */
export function deriveActivity(
  state: JobState,
  prStatuses?: PrStatuses,
): Activity {
  const outcome = jobOutcome(state.state)
  if (
    outcome &&
    state.tempo !== 'active' &&
    !(outcome === 'success' && isSelfDriving(state))
  ) {
    return outcome
  }
  const pulls = state.children?.filter(child => child.kind !== 'frame')
  if (
    prStatuses &&
    state.tempo !== 'active' &&
    state.template === FLEET_VIEW_DEFAULT_AGENT.name &&
    pulls?.length &&
    pulls.every(child => prStatuses.get(child.href)?.state === 'MERGED')
  ) {
    return 'success'
  }
  const factor = state.tempo === 'active' ? 1 : 5,
    idleMs = Date.now() - Date.parse(state.updatedAt)
  if (idleMs < factor * 3 * 60_000) return 'flowing'
  if (idleMs < factor * 15 * 60_000) return 'slowing'
  return 'stuck'
}

/**
 * The band of a job. A busy session counts as active before anything else; a
 * waiting one counts as blocked unless the job has settled; a self-driving job
 * that ended in success does not count as settled here.
 */
export function deriveBand(state: JobState, status?: SessionStatus): Band {
  if (status === 'busy') return 'active'
  if (
    isSettledJob(state) &&
    !(jobOutcome(state.state) === 'success' && isSelfDriving(state))
  ) {
    return 'completed'
  }
  if (state.tempo === 'blocked' || status === 'waiting') return 'blocked'
  return 'active'
}

/** The terminal title of the view, counting the jobs that await input. */
export function fleetTitle(awaitingCount: number): string {
  return awaitingCount > 0
    ? `${awaitingCount} awaiting input · claude agents`
    : 'claude agents'
}

/** How many done rows the state view shows before folding the rest. */
export function doneCapForRows(rows: number): number {
  return clamp(Math.floor(rows / 5), DONE_CAP_MIN, DONE_CAP_MAX)
}

const STATE_VIEW_ORDER: string[] = ['review', 'blocked', 'working', 'done']
const STATE_VIEW_LABELS: Record<string, string> = {
  review: 'Ready for review',
  blocked: 'Needs input',
  working: 'Working',
  done: 'Completed',
}
/** Bounds of the done group's row cap. */
const DONE_CAP_MIN = 3
const DONE_CAP_MAX = 10
/** The done group folds only when at least this many rows would be hidden. */
const DONE_FOLD_MIN_HIDDEN = 3
/** Rows finished within this long of the last row under the cap stay shown. */
const DONE_FOLD_GRACE_MS = 60_000
/** A reply that fails this soon after a failed one counts as a retry of it. */
const REPLY_RETRY_WINDOW_MS = 30_000

/** The group of a job in the state view. */
export function stateBucket(
  job: Job,
  prStatuses?: PrStatuses,
  status?: SessionStatus,
): StateBucket {
  if (status === 'busy') return 'working'
  if (job.activity === 'failure') return 'done'
  if (job.activity === 'stopped') return 'done'
  if (status === 'waiting') return 'blocked'
  // An open pull request awaits review when it fails, or warns without approval
  const awaitsReview =
    !isSelfDriving(job.state) &&
    job.state.children?.some(child => {
      const details = prStatuses?.get(child.href)
      if (details?.state !== 'OPEN') return false
      const tone = getPrStatusTone(details)
      return (
        tone === 'error' || (tone === 'warning' && details.review !== 'APPROVED')
      )
    })
  if (awaitsReview) return 'review'
  if (job.activity === 'success') return 'done'
  if (job.state.tempo === 'blocked') return 'blocked'
  return 'working'
}

export function needsRespawn(state: JobState): boolean {
  const outcome = jobOutcome(state.state)
  return (
    (outcome === 'failure' || outcome === 'stopped') &&
    isSettledJob(state) &&
    !isExecJob(state)
  )
}

/**
 * Split a filter query into its `a:` (template), `s:` (state), `o:` (output),
 * PR number and frame link parts; the other words are matched as text.
 */
export function parseQuery(query: string) {
  let template: string | undefined
  let state: string | undefined
  let output: string | undefined
  let pr: string | undefined
  let frame: string | undefined
  const text: string[] = []
  for (const word of query.trim().split(/\s+/)) {
    const lower = word.toLowerCase()
    if (lower.startsWith('a:')) template = lower.slice(2) || undefined
    else if (lower.startsWith('s:')) state = lower.slice(2) || undefined
    else if (lower.startsWith('o:')) output = lower.slice(2)
    else if (parsePrRef(word)) pr = parsePrRef(word)!
    else if (parseAntspaceFrameId(word)) frame = parseAntspaceFrameId(word)!
    else text.push(word)
  }
  return {
    template,
    state,
    output,
    pr,
    frame,
    text: text.join(' ').toLowerCase(),
  }
}

/** The PR number of a single `#N` or `/pull/N` word. */
export function parsePrRef(input: string): string | null {
  const word = input.trim()
  if (/\s/.test(word)) return null
  return (
    (/^#(\d+)$/.exec(word) ?? /\/pull\/(\d+)(?!\d)/.exec(word))?.[1] ?? null
  )
}

/** Matches a link to pull request `pr`. */
export function buildPrRefRe(pr: string): RegExp {
  return new RegExp(`/pull/${pr}(?!\\d)`)
}

export function jobMatchesPr(
  state: JobState,
  pr: string,
  pullRe = buildPrRefRe(pr),
): boolean {
  return (
    !!state.children?.some(
      child => child.id === pr || pullRe.test(child.href),
    ) || Object.values(state.output ?? {}).some(value => pullRe.test(value))
  )
}

/** Whether the job was started in `dir` or somewhere below it. */
export function jobMatchesCwd(
  state: { originCwd?: string; cwd: string },
  dir: string,
): boolean {
  const rel = relative(dir, spawnOrigin(state))
  return rel.split(/[/\\]/, 1)[0] !== '..' && !isAbsolute(rel)
}

/** Whether a frame link child or a word of the output names the frame. */
export function jobMatchesFrame(state: JobState, frame: string): boolean {
  return (
    !!state.children?.some(
      child =>
        child.kind === 'frame' && parseAntspaceFrameId(child.href) === frame,
    ) ||
    Object.values(state.output ?? {}).some(value =>
      value.split(/\s+/).some(word => parseAntspaceFrameId(word) === frame),
    )
  )
}

/**
 * Turn the prompt into a dispatch: `@name` picks an agent, routine or
 * repository; a leading agent name picks that agent; otherwise the default
 * agent. Behind the exec gate, `!command` is a shell command to run. Returns
 * null for a filter query.
 */
export function parseDispatch(
  input: string,
  agents: FleetViewAgent[],
  repos: Record<string, string> = {},
  routines: Suggestion[] = [],
): ParsedDispatch | null {
  const text = input.trim()
  if (isBgExecEnabled() && text.startsWith('!')) {
    const command = text.slice(1).trim()
    return {
      template: FLEET_VIEW_DEFAULT_AGENT,
      intent: '',
      matched: !!command,
      exec: command,
    }
  }
  const lower = text.toLowerCase()
  if (
    lower.startsWith('a:') ||
    lower.startsWith('s:') ||
    lower.startsWith('o:')
  ) {
    return null
  }
  let agent: FleetViewAgent | undefined,
    cwd: string | undefined,
    routine: string | undefined
  const repoNames = Object.keys(repos),
    rest = text
      .replace(/(?:^|\s)@(\S+)/g, (match, name: string) => {
        const mention = name.toLowerCase(),
          namedAgent = agents.find(a => a.name.toLowerCase() === mention)
        if (namedAgent) return (agent ??= namedAgent), ''
        const namedRoutine = routines.find(
          r => r.name.toLowerCase() === mention,
        )
        if (namedRoutine) return (routine ??= namedRoutine.name), ''
        const repo = repoNames.find(r => r.toLowerCase() === mention)
        if (repo) return (cwd ??= repos[repo]), ''
        return match
      })
      .trim(),
    space = rest.search(/\s/),
    firstWord = (space < 0 ? rest : rest.slice(0, space)).toLowerCase(),
    leading = agent
      ? undefined
      : agents.find(a => a.name.toLowerCase() === firstWord)
  if (leading) {
    return {
      template: leading,
      intent: space < 0 ? '' : rest.slice(space + 1).trim(),
      matched: true,
      cwd,
      routine,
    }
  }
  if (agent) {
    return { template: agent, intent: rest, matched: true, cwd, routine }
  }
  return {
    template: FLEET_VIEW_DEFAULT_AGENT,
    intent: rest,
    matched: false,
    cwd,
    routine,
  }
}

function logAgentAction(
  action: string,
  state: JobState,
  extra?: Record<string, unknown>,
): void {
  logEvent('tengu_bg_agent_action', {
    action:
      action as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    source:
      'fleet' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    jobSessionId:
      state.sessionId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    agent:
      state.template as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    jobState:
      state.state as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    tempo:
      state.tempo as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    ...extra,
    // Gated; contents not visible.
    ...(false as any),
  })
}

type RowAction = {
  key: 'x'
  label: 'stop' | 'delete'
  bands: Band[]
  /** May resolve to a note to show. */
  run: (job: Job) => void | Promise<string | void>
}

/**
 * The row actions: stop (marked stopped at once) and delete. `updateJobs`
 * returns an undo for the removal of `removedId` and for the hold on `heldId`,
 * whose shown row refreshes keep until then. Both throw when the worker was not
 * confirmed gone.
 */
function rowActions(
  refresh: () => void,
  follow: (id: string) => void,
  updateJobs: (
    update: (jobs: Job[]) => Job[],
    removedId?: string,
    heldId?: string,
  ) => (() => void) | undefined,
): RowAction[] {
  return [
    {
      key: 'x',
      label: 'stop',
      bands: ['active', 'blocked'],
      run: async job => {
        follow(job.id)
        const now = new Date().toISOString()
        const release = updateJobs(
          jobs =>
            jobs.map(other =>
              other.id === job.id && !isSettledJob(other.state)
                ? {
                    ...other,
                    state: {
                      ...other.state,
                      state: 'stopped',
                      detail: 'stopped',
                      tempo: 'idle' as const,
                      updatedAt: now,
                      firstTerminalAt: other.state.firstTerminalAt ?? now,
                    },
                    activity: 'stopped' as const,
                  }
                : other,
            ),
          undefined,
          job.id,
        )
        try {
          const result = await stopJob(job.id, job.state)
          if (!result.confirmed) {
            logFeatureBad('fleet_view_stop_job', 'kill_unconfirmed')
            throw new Error(result.error ?? 'worker may still be running')
          }
          logEvent('tengu_bg_agent_action', {
            action:
              'stop' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
            source:
              'fleet' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
            jobSessionId:
              job.state.sessionId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          })
          logFeatureOk('fleet_view_stop_job')
          const dir = getJobDir(job.id),
            state = await readJobState(dir)
          if (state && !isSettledJob(state)) {
            await writeJobState(dir, {
              ...state,
              state: 'stopped',
              detail: 'stopped',
              tempo: 'idle',
              updatedAt: now,
              firstTerminalAt: state.firstTerminalAt ?? now,
            })
          }
        } finally {
          release?.()
          refresh()
        }
      },
    },
    {
      key: 'x',
      label: 'delete',
      bands: ['completed'],
      run: async job => {
        const restore = updateJobs(
          jobs => jobs.filter(other => other.id !== job.id),
          job.id,
        )
        let removed = false,
          keptWorktree: string | undefined,
          keptReason
        try {
          const result = await deleteJob(job.id, { force: true })
          removed = result.removed
          keptWorktree = result.keptWorktree
          keptReason = result.keptReason
          if (!removed) {
            throw new Error(result.error ?? 'worker may still be running')
          }
        } finally {
          restore?.()
          refresh()
        }
        if (removed) {
          logEvent('tengu_bg_agent_action', {
            action:
              'delete' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
            source:
              'fleet' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
            jobSessionId:
              job.state.sessionId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          })
        }
        if (keptWorktree) {
          return `Worktree ${keptReason === 'branch_mismatch' ? 'is on a different branch' : 'could not be removed'} — kept at ${keptWorktree}`
        }
      },
    },
  ]
}

/** `respawnJob`, with a thrown error turned into a failed result. */
function respawnOrError(
  ...args: Parameters<typeof respawnJob>
): Promise<RespawnResult> {
  return respawnJob(...args).catch((err: unknown) => ({
    ok: false,
    error: `Couldn't respawn — ${errorMessage(err)}`,
    alive: false,
  }))
}

// Kept across remounts (after attaching) so the list renders at once
let lastJobs: Job[] | null = null
let lastLoopKicks = new Map<string, LoopKicks>()

/** Seed the job list for the first mount. */
export function seedLastJobs(jobs: { id: string; state: JobState }[]): void {
  lastJobs = sortJobs(
    jobs.map(job => ({ ...job, activity: deriveActivity(job.state) })),
  )
}

let lastStatuses = new Map<string, SessionStatus>()
let lastStatusesAt = 0
let lastPrStatuses: PrStatuses = new Map()
let hasRemounted = false
const repoCache = new Map<string, Record<string, string>>()
const agentCache = new Map<string, FleetViewAgent[]>()
const skillCache = new Map<string, Suggestion[]>()
const routineCache = new Map<string, Suggestion[]>()

export function _resetRemountCachesForTesting(): void {
  repoCache.clear()
  agentCache.clear()
  skillCache.clear()
  routineCache.clear()
}

function spinnerChars(): string[] {
  return getDefaultCharacters()
}

function spinnerFrames(): string[] {
  const chars = spinnerChars()
  return [...chars, ...[...chars].reverse()]
}

function idleGlyph(): string {
  return spinnerChars()[4]!
}

function loopGlyph(): string {
  return spinnerChars()[1]!
}

export function glyphColor(
  state: { state: string; tempo?: string },
  activity: Activity | null | undefined,
  status: SessionStatus | undefined,
): { color: keyof Theme | undefined; dim: boolean } {
  // An outcome color only for a job whose own state is finished
  if (
    (activity === 'success' ||
      activity === 'failure' ||
      activity === 'stopped') &&
    jobOutcome(state.state)
  ) {
    return { color: outcomeColor(activity), dim: false }
  }
  if (status === 'busy' || status === 'shell') {
    return { color: undefined, dim: false }
  }
  if (state.tempo === 'blocked' || status === 'waiting') {
    return { color: 'warning', dim: false }
  }
  return { color: undefined, dim: true }
}

function outcomeColor(
  outcome: 'success' | 'failure' | 'stopped',
): keyof Theme {
  switch (outcome) {
    case 'success':
      return 'success'
    case 'failure':
      return 'error'
    case 'stopped':
      return 'inactive'
  }
}

const ROW_COLOR_PRIORITY: Partial<Record<keyof Theme, number>> = {
  error: 2,
  warning: 1,
}

/** Raise the row color to the most urgent child color. */
export function rollupJobColor(
  color: keyof Theme | undefined,
  children: Pick<ChildRow, 'row' | 'color'>[],
): keyof Theme | undefined {
  let top = color
  let rank = color ? (ROW_COLOR_PRIORITY[color] ?? 0) : 0
  for (const child of children) {
    if (child.color === undefined || isFrameChild(child)) continue
    const childRank = ROW_COLOR_PRIORITY[child.color] ?? 0
    if (childRank > rank) {
      top = child.color
      rank = childRank
    }
  }
  return top
}

/** A frame link rather than a pull request. */
function isFrameChild(child: Pick<ChildRow, 'row'>): boolean {
  return child.row.kind === 'frame'
}

/** The PR color of a child, with errors shown as warnings. */
export function childStatusColor(details: PrDetails): keyof Theme {
  const tone = getPrStatusTone(details)
  return tone === 'error' ? 'warning' : tone
}

const PEEK_CHILD_LIMIT = 8
// Rows a wrapped text block of the peek panel may take, at least
const PEEK_TEXT_ROWS = 5
// With dictation on, how long a space on an empty box waits before it opens or
// closes the panel
const VOICE_SPACE_DELAY_MS = 500
const CHILD_COLOR_PRIORITY: Partial<Record<keyof Theme, number>> = {
  warning: 2,
  success: 1,
  inactive: 0,
}

export function rollupChildColor(
  children: Pick<ChildRow, 'row' | 'color'>[],
): keyof Theme | undefined {
  let top: keyof Theme | undefined
  let rank = -1
  for (const child of children) {
    if (child.color === undefined || isFrameChild(child)) continue
    const childRank = CHILD_COLOR_PRIORITY[child.color] ?? 0
    if (childRank > rank) {
      top = child.color
      rank = childRank
    }
  }
  return top
}

const PR_SEVERITY: Record<string, number> = {
  error: 3,
  warning: 2,
  success: 1,
}

function sortBySeverity<T extends { sortRank: number }>(rows: T[]): T[] {
  return [...rows].sort((a, b) => b.sortRank - a.sortRank)
}

/** The status segments of a PR row: merged/closed, checks and review. */
export function actionableStatus(details: PrDetails): StatusSegment[] {
  if (details.state === 'MERGED') return [{ text: 'merged', color: 'merged' }]
  if (details.state === 'CLOSED') {
    return [{ text: 'closed', color: 'inactive' }]
  }
  const segments: StatusSegment[] = [],
    { failed, pending, passed } = details.checks,
    total = failed + pending + passed
  if (failed > 0) {
    segments.push({ text: `${figures.cross} ${failed}/${total}`, color: 'error' })
  } else if (pending > 0) {
    segments.push({ text: `${passed}/${total}`, color: 'warning' })
  } else if (total > 0) {
    segments.push({ text: figures.tick, color: 'success' })
  }
  switch (details.review) {
    case 'APPROVED':
      segments.push({ text: 'approved', color: 'success' })
      break
    case 'CHANGES_REQUESTED':
      segments.push({ text: figures.cross, color: 'error' })
      break
    case 'REVIEW_REQUIRED':
      segments.push({ text: 'needs review', color: undefined })
      break
    case null:
      break
  }
  if (segments.length === 0) {
    segments.push({
      text: details.state.toLowerCase(),
      color: childStatusColor(details),
    })
  }
  return segments
}

/** A job's link rows, open PRs by severity first. */
function buildChildRows(
  children: ChildRow['row'][],
  prStatuses: PrStatuses,
): ChildRow[] {
  return sortBySeverity(
    children.map((child): ChildRow => {
      if (child.kind === 'frame') {
        return {
          row: child,
          label: child.id,
          status: [],
          diffStat: undefined,
          color: 'claude',
          sortRank: 0,
        }
      }
      const details = prStatuses.get(child.href)
      const tone = details ? getPrStatusTone(details) : undefined
      return {
        row: child,
        label: details ? `#${details.number} ${details.title}` : `#${child.id}`,
        status: details ? actionableStatus(details) : [],
        diffStat:
          details && details.state !== 'MERGED' && details.state !== 'CLOSED'
            ? {
                additions: details.additions,
                deletions: details.deletions,
              }
            : undefined,
        color: details ? childStatusColor(details) : undefined,
        sortRank:
          details?.state === 'OPEN' && tone ? (PR_SEVERITY[tone] ?? 0) : 0,
      }
    }),
  )
}

/** Where the job was dispatched from, outside any `.claude/worktrees`. */
export function spawnOrigin(state: {
  originCwd?: string
  cwd: string
}): string {
  if (state.originCwd) return state.originCwd
  const match = state.cwd.match(/^(.+?)[/\\]\.claude[/\\]worktrees[/\\]/)
  return match ? match[1]! : state.cwd
}

/** The directory view's group key: the git root, else the directory. */
export function repoGroup(state: { originCwd?: string; cwd: string }): string {
  const origin = spawnOrigin(state)
  return findCanonicalGitRoot(origin) ?? origin
}

export function repoGroupLabel(group: string): string {
  return shortenHomePath(group)
}

export function effectiveSortOrder(state: {
  sortOrder?: number
  createdAt: string
}): number {
  return state.sortOrder ?? Date.parse(state.createdAt)
}

/**
 * The order of a job within its group of the state view, highest first; done
 * jobs go by when they first finished.
 */
export function effectiveStateSortOrder(
  state: {
    stateSortOrder?: number
    updatedAt: string
    firstTerminalAt?: string | null
  },
  bucket: string,
): number {
  return (
    state.stateSortOrder ??
    Date.parse(
      bucket === 'done'
        ? (state.firstTerminalAt ?? state.updatedAt)
        : state.updatedAt,
    )
  )
}

export function sortJobs<T extends { state: JobState }>(jobs: T[]): T[] {
  return [...jobs].sort(
    (a, b) => effectiveSortOrder(a.state) - effectiveSortOrder(b.state),
  )
}

/** One line for a transcript entry: text, tool use, `> ` prompt or `✗ ` error. */
export function summarizeEvent(line: string): string | null {
  try {
    const event = jsonParse(line)
    if (event.type === 'assistant') {
      const content: any[] = event.message?.content ?? [],
        text = content.find(block => block.type === 'text')?.text
      if (text) return text
      const toolUse = content.find(
        block =>
          block.type === 'tool_use' && block.name !== TOOL_SEARCH_TOOL_NAME,
      )
      if (toolUse) {
        const description = toolUse.input?.description
        if (
          toolUse.name === 'REPL' &&
          typeof description === 'string' &&
          description
        ) {
          return `REPL ${description}`
        }
        return formatToolUseSummary(toolUse.name, toolUse.input)
      }
    }
    if (event.type === 'user') {
      const content = event.message?.content,
        text =
          typeof content === 'string'
            ? content
            : content?.find((block: any) => block.type === 'text')?.text,
        // The first line that is not blank once system blocks are removed
        prompt = text
          ? stripSystemBlocks(text)
              .split('\n')
              .find(line => line.trim())
              ?.trim()
          : undefined
      if (prompt) return `> ${prompt}`
      if (Array.isArray(content)) {
        const failed = content.find(
          (block: any) => block.type === 'tool_result' && block.is_error,
        )
        if (failed) {
          const message =
            typeof failed.content === 'string'
              ? failed.content
              : failed.content?.find((part: any) => part.type === 'text')?.text
          if (message) return `✗ ${firstLineOf(message)}`
        }
      }
    }
  } catch {}
  return null
}

function stripSystemBlocks(text: string): string {
  return text.replace(
    /<(system-reminder|task-notification)>[\s\S]*?(<\/\1>|$)/g,
    ' ',
  )
}

/** Without ANSI codes, system blocks and tags, on one line. */
export function flattenDetail(text: string): string {
  return stripSystemBlocks(stripAnsi(text))
    .replace(/<\/?[\w-]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Dim text with `**`, `++` and backtick spans in bold. */
function InlineMarkdown({ value }: { value: string }): React.ReactNode {
  const parts = value.split(/(\*\*.+?\*\*|\+\+.+?\+\+|`[^`]+`)/g)
  return (
    <Text dimColor>
      {parts.map((part, index) => {
        const match = part.match(/^(?:\*\*|\+\+|`)(.+?)(?:\*\*|\+\+|`)$/)
        return match ? (
          <Text key={index} bold>
            {match[1]}
          </Text>
        ) : (
          part
        )
      })}
    </Text>
  )
}

function transcriptPath(state: { cwd: string; sessionId: string }): string {
  return join(getProjectDir(state.cwd), `${state.sessionId}.jsonl`)
}

export function isLoopJob(state: {
  intent: string
  initialPrompt?: string
}): boolean {
  const isLoop = (text?: string) =>
    text?.trim().toLowerCase().startsWith('/loop') ?? false
  return isLoop(state.intent) || isLoop(state.initialPrompt)
}

// Jobs that keep starting their own turns: routines, session crons and loops
export function isSelfDriving(state: JobState): boolean {
  return (
    state.routine !== undefined ||
    (state.inFlight?.kinds.includes('session_cron') ?? false) ||
    isLoopJob(state)
  )
}

/** The row icon; null while busy or running a shell (the spinner is drawn instead). */
export function pickIcon(
  state: JobState,
  activity: Activity | null | undefined,
  status: SessionStatus | undefined,
): string | null {
  if (activity && state.tempo !== 'active' && status === undefined) {
    return BULLET_OPERATOR
  }
  if (status === 'busy' || status === 'shell') return null
  if (isLoopJob(state)) return loopGlyph()
  return idleGlyph()
}

function SpinnerGlyph(): React.ReactNode {
  const [, time] = useAnimationFrame(120)
  const frames = spinnerFrames()
  return frames[Math.floor(time / 120) % frames.length]
}

/**
 * Count a loop job's scheduled fires from its transcript and predict the next
 * one from the median interval of the last seven.
 */
async function readLoopKicks(
  path: string,
): Promise<{ count: number; nextAt: number | null }> {
  let count = 0
  const recent: number[] = [],
    RECENT_FIRES = 7,
    TIMESTAMP_RE = /"timestamp":"([^"]+)"/,
    lines = createInterface({
      input: createReadStream(path, { encoding: 'utf-8' }),
      crlfDelay: Infinity,
    })
  for await (const line of lines) {
    if (!line.includes('"subtype":"scheduled_task_fire"')) continue
    const match = line.match(TIMESTAMP_RE)
    if (!match) continue
    const at = Date.parse(match[1]!)
    if (!Number.isFinite(at)) continue
    count++
    recent.push(at)
    if (recent.length > RECENT_FIRES) recent.shift()
  }
  if (recent.length < 2) return { count, nextAt: null }
  const gaps: number[] = []
  for (let i = 1; i < recent.length; i++) gaps.push(recent[i]! - recent[i - 1]!)
  gaps.sort((a, b) => a - b)
  const median = gaps[Math.floor(gaps.length / 2)]!,
    nextAt = recent.at(-1)! + median
  if (nextAt <= Date.now()) return { count, nextAt: null }
  return { count, nextAt }
}

/** The last event lines of a job's transcript, adjacent repeats dropped. */
async function readLogTail(job: Job, limit = 1): Promise<string> {
  try {
    const { content } = await tailFile(transcriptPath(job.state), 16384),
      events = content
        .split('\n')
        .map(summarizeEvent)
        .filter(event => event !== null)
    const changes = events.filter((event, i) => event !== events[i - 1])
    return changes.slice(-limit).join('\n').trim()
  } catch {
    return ''
  }
}

/** A clickable URL for a single http(s) URL or absolute/`~` path. */
function toLink(value: string): string | null {
  const text = value.trim()
  if (/\s/.test(text)) return null
  if (/^https?:\/\//.test(text)) return text
  const path = expandTilde(text)
  return isAbsolute(path) ? pathToFileURL(path).href : null
}

/** Highlight ranges of the `a:` / `s:` / `o:` prefixes. */
function filterPrefixRanges(query: string): [number, number][] {
  const ranges: [number, number][] = []
  for (const match of query.matchAll(/(?:^|\s)[aso]:/gi)) {
    const end = match.index + match[0].length
    ranges.push([end - 2, end])
  }
  return ranges
}

/** Highlight ranges of `@name` mentions of known names. */
function mentionRanges(
  query: string,
  names: ReadonlySet<string>,
): [number, number][] {
  const ranges: [number, number][] = []
  for (const match of query.matchAll(/(?:^|\s)@(\S+)/g)) {
    if (!names.has(match[1]!.toLowerCase())) continue
    const end = match.index + match[0].length
    ranges.push([end - match[1]!.length - 1, end])
  }
  return ranges
}

function applySuggestion(query: string, sigil: string, name: string): string {
  return query.replace(/[@/]\S*$/, () => `${sigil}${name} `)
}

/** The directory of an `@repo` mention (agent names take precedence). */
export function extractRepoCwd(
  query: string,
  repos: Record<string, string>,
  agents: { name: string }[] = [],
): string | undefined {
  const agentNames = new Set(agents.map(a => a.name.toLowerCase())),
    repoNames = Object.keys(repos)
  for (const match of query.matchAll(/(?:^|\s)@(\S+)/g)) {
    const mention = match[1]!.toLowerCase()
    if (agentNames.has(mention)) continue
    const repo = repoNames.find(name => name.toLowerCase() === mention)
    if (repo) return repos[repo]
  }
  return undefined
}

function toAgentSuggestion(agent: FleetViewAgent): Suggestion {
  return {
    kind: 'agent',
    name: agent.name,
    description: firstLineOf(agent.description),
  }
}

/** `agents` followed by the `fallback` entries with other names. */
function mergeAgents(
  agents: FleetViewAgent[],
  fallback: FleetViewAgent[],
): FleetViewAgent[] {
  if (agents === fallback || fallback.length === 0) return agents
  const names = new Set(agents.map(a => a.name.toLowerCase()))
  return [
    ...agents,
    ...fallback.filter(a => !names.has(a.name.toLowerCase())),
  ]
}

function sortByLastUsed(agents: FleetViewAgent[]): FleetViewAgent[] {
  const lastUsed = getGlobalConfig().agentLastUsed ?? {}
  return agents.slice().sort((a, b) => {
    const usedA = lastUsed[a.name] ?? 0,
      usedB = lastUsed[b.name] ?? 0
    if (usedA !== usedB) return usedB - usedA
    return a.name.localeCompare(b.name)
  })
}

/**
 * The completions for the prompt: agents, routines and repositories for `@`,
 * skills for `/`, all of them for an unmatched first word, and the agents on
 * Tab with an empty prompt.
 */
function buildSuggestions(
  query: string,
  agents: FleetViewAgent[],
  routines: Suggestion[],
  repos: Record<string, string>,
  skills: Suggestion[],
  parsed: ParsedDispatch | null,
  showAgents: boolean,
) {
  const firstWord = textBefore(query, ' ').toLowerCase(),
    isSlashQuery = firstWord.startsWith('/'),
    atMatch = query.match(/(?:^|\s)@(\S*)$/),
    atPrefix = atMatch?.[1]?.toLowerCase(),
    repoChosen =
      atMatch &&
      extractRepoCwd(query.slice(0, -atMatch[0].length), repos, agents) !==
        undefined,
    templateNames = new Set(agents.map(a => a.name.toLowerCase())),
    repoNames = Object.keys(repos).filter(
      name => !templateNames.has(name.toLowerCase()) && !/\s/.test(name),
    ),
    atSuggestions: Suggestion[] =
      atPrefix === undefined
        ? []
        : [
            ...sortByLastUsed(agents)
              .filter(a => a.name.toLowerCase().startsWith(atPrefix))
              .map(toAgentSuggestion),
            ...routines
              .filter(r => r.name.toLowerCase().startsWith(atPrefix))
              .sort((a, b) => a.name.localeCompare(b.name)),
            ...(repoChosen
              ? []
              : repoNames
                  .filter(name => name.toLowerCase().startsWith(atPrefix))
                  .sort((a, b) => a.localeCompare(b))
                  .map(name => ({
                    kind: 'repo' as const,
                    name,
                    description: repos[name]!,
                  }))),
          ],
    slashMatch = query.match(/(?:^|\s)\/(\S*)$/),
    slashPrefix = slashMatch?.[1]?.toLowerCase(),
    slashSuggestions: Suggestion[] =
      slashPrefix === undefined
        ? []
        : skills
            .filter(s => s.name.toLowerCase().startsWith(slashPrefix))
            .sort((a, b) => a.name.localeCompare(b.name)),
    firstWordSuggestions: Suggestion[] = isSlashQuery
      ? []
      : [
          ...agents
            .filter(a => a.name.toLowerCase().startsWith(firstWord))
            .sort((a, b) => a.name.localeCompare(b.name))
            .map(toAgentSuggestion),
          ...routines
            .filter(r => r.name.toLowerCase().startsWith(firstWord))
            .sort((a, b) => a.name.localeCompare(b.name)),
          ...repoNames
            .filter(name => name.toLowerCase().startsWith(firstWord))
            .sort((a, b) => a.localeCompare(b))
            .map(name => ({
              kind: 'repo' as const,
              name,
              description: repos[name]!,
            })),
          ...skills
            .filter(s => s.name.toLowerCase().startsWith(firstWord))
            .sort((a, b) => a.name.localeCompare(b.name)),
        ],
    suggestions = !parsed || parsed.exec !== undefined
      ? []
      : atMatch
        ? atSuggestions
        : slashMatch
          ? slashSuggestions
          : showAgents && !query
            ? sortByLastUsed(agents).map(toAgentSuggestion)
            : !parsed.matched && firstWord && !query.includes(' ')
              ? firstWordSuggestions
              : []
  return {
    firstWord,
    isSlashQuery,
    atMatch: atMatch !== null,
    slashMatch: slashMatch !== null,
    templateNames,
    repoNames,
    suggestions,
  }
}

/**
 * The peek panel of a job: its PRs, outputs or question, and a reply box.
 * Enter on an empty box (or →) attaches; Esc goes back, and so does space on an
 * empty box (with dictation on, after a moment and unless recording started).
 */
function PeekPanel({
  job,
  status,
  isPending,
  deleteArmed,
  onBack,
  onAttach,
  onReply,
  isTerminalFocused,
  childRows,
  replyDrafts,
  replyError,
  onReplyError,
  renaming,
}: {
  job: Job
  status: SessionStatus | undefined
  isPending: boolean
  deleteArmed: { justKilled: boolean } | undefined
  onBack: () => void
  onAttach: () => void
  onReply: (message: string) => Promise<string | null>
  isTerminalFocused: boolean
  childRows: ChildRow[]
  replyDrafts: Map<string, string>
  /** Why the last reply to this job failed. */
  replyError: string | null
  onReplyError: (error: string | null) => void
  renaming: boolean
}): React.ReactNode {
  useEffect(() => logAgentAction('peek', job.state), [])
  // The age keeps moving: redrawn every second while the job changed within the
  // last minute, then every 30 seconds
  const updatedAt = Date.parse(job.state.updatedAt)
  const [now, setNow] = useState(() => Date.now())
  useInterval(() => setNow(Date.now()), now - updatedAt < 60000 ? 1000 : 30000)
  const ageLabel = formatDuration(Math.max(0, now - updatedAt), {
    mostSignificantOnly: true,
  })
  // Set while a reply is being sent or the view is switching away
  const sendingRef = useRef(false)
  const panelRef = useRef<DOMElement>(null)
  useKeepFocus(panelRef, true)
  const savedDraft = replyDrafts.get(job.id) ?? ''
  const [mode, setModeValue] = useState<'bash' | 'prompt'>(
    getModeFromInput(savedDraft) === 'bash' ? 'bash' : 'prompt',
  )
  const modeRef = useRef(mode)
  const setMode = (next: 'bash' | 'prompt') => {
    modeRef.current = next
    setModeValue(next)
  }
  const isBashMode = mode === 'bash'
  // A blocked job without grouped questions offers its suggested reply
  const suggestedReply =
    job.state.tempo === 'blocked' && !job.state.block?.questions
      ? job.state.suggestedReply
      : undefined
  // Dictation into the reply box
  const voiceEnabled = useVoiceEnabled()
  const clock = useClock()
  // Cancels the delayed close that a space on the empty box schedules
  const closeTimerRef = useRef<(() => void) | null>(null)
  const voiceStateRef = useRef<string>('idle')
  const voiceWarmingUpRef = useRef(false)
  useEffect(
    () => () => {
      closeTimerRef.current?.()
      closeTimerRef.current = null
    },
    [],
  )
  const {
    query,
    queryRef,
    setQuery,
    cursorOffset,
    setCursorOffset,
    handleKeyDown,
    handlePaste,
  } = useSearchInput({
    isActive: true,
    multiline: true,
    backspaceExitsOnEmpty: false,
    initialQuery: getValueFromInput(savedDraft),
    onExit: () => {
      if (sendingRef.current) return
      const text = queryRef.current.trim()
      if (!text && modeRef.current === 'prompt') {
        sendingRef.current = true
        onAttach()
        return
      }
      if (!text) return
      const message = prependModeCharacterToInput(text, modeRef.current),
        sentMode = modeRef.current
      sendingRef.current = true
      setQuery('')
      setMode('prompt')
      onReplyError(null)
      replyDrafts.delete(job.id)
      const restoreDraft = () => {
        if (queryRef.current === '') {
          replyDrafts.set(job.id, message)
          setQuery(text)
        }
        if (modeRef.current === 'prompt') setMode(sentMode)
      }
      void onReply(message)
        .then(
          failure => {
            if (failure) {
              restoreDraft()
              onReplyError(failure)
            }
          },
          (err: unknown) => {
            restoreDraft()
            onReplyError(errorMessage(err))
          },
        )
        .finally(() => {
          sendingRef.current = false
        })
    },
    onCancel: onBack,
    onSpaceOnEmpty: isBashMode
      ? undefined
      : voiceEnabled
        ? () => {
            // Holding space dictates, so the panel closes a moment later,
            // unless recording started or something was typed
            closeTimerRef.current?.()
            closeTimerRef.current = clock.setTimeout(() => {
              closeTimerRef.current = null
              if (
                voiceStateRef.current !== 'idle' ||
                voiceWarmingUpRef.current
              ) {
                return
              }
              if (queryRef.current.trim() !== '') return
              onBack()
            }, VOICE_SPACE_DELAY_MS)
          }
        : onBack,
    onTabOnEmpty:
      suggestedReply && !isBashMode
        ? () => {
            setQuery(suggestedReply)
            logEvent('tengu_prompt_suggestion', {
              outcome:
                'accepted' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              source:
                'fleetview_peek' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
            })
          }
        : undefined,
  })
  useEffect(() => {
    const draft = prependModeCharacterToInput(query, mode)
    if (draft) replyDrafts.set(job.id, draft)
    else replyDrafts.delete(job.id)
  }, [query, mode, job.id, replyDrafts])

  const insertTextRef =
    useRef<
      Parameters<typeof useVoiceIntegration>[0]['insertTextRef']['current']
    >(null)
  insertTextRef.current = {
    cursorOffset,
    setInputWithCursor: (value: string, cursor: number) => {
      setQuery(value)
      setCursorOffset(cursor)
    },
    insert: () => {},
    submit: () => {},
  }
  const voice = useVoiceIntegration({
    setInputValueRaw: setQuery as React.Dispatch<React.SetStateAction<string>>,
    inputValueRef: queryRef,
    insertTextRef,
    enableDoubleTapSubmit: false,
  })
  const voiceState = useVoiceState(s => s.voiceState)
  const voiceWarmingUp = useVoiceState(s => s.voiceWarmingUp)
  voiceStateRef.current = voiceState
  voiceWarmingUpRef.current = voiceWarmingUp
  const reducedMotion = useAppState(
    s => s.settings.prefersReducedMotion ?? false,
  )
  const showVoiceCursor = voiceState === 'recording' && !reducedMotion
  const { handleKeyDown: handleVoiceKeyDown } = useVoiceKeybindingHandler({
    voiceHandleKeyEvent: voice.handleKeyEvent,
    voiceCancelRecording: voice.cancelRecording,
    stripTrailing: voice.stripTrailing,
    resetAnchor: voice.resetAnchor,
    isActive: !isBashMode && !renaming,
    inputValueRef: queryRef,
  })

  const hrefs = childRows.map(child => child.row.href)
  // An output value that is a child link (maybe with a few characters around)
  const repeatsLink = (value: string) =>
    hrefs.some(href => {
      const at = value.indexOf(href)
      return (
        at >= 0 &&
        !/\w/.test(value[at + href.length] ?? '') &&
        value.length - href.length < 16
      )
    })
  const outputs = job.state.needs
    ? []
    : Object.entries(job.state.output ?? {}).filter(
        ([, value]) => !repeatsLink(value),
      )
  // A blocked job's questions are shown with their choices
  const questions =
    job.state.tempo === 'blocked' ? job.state.block?.questions : undefined
  const questionRows = questions
    ? 2 + (questions[0]?.options.length ?? 0) + 1
    : 0
  const { rows, columns } = useTerminalSize()
  // Rows of the screen the panel's text does not get
  let rowsOutsidePanel = 8
  const replyNewlines = query ? countCharInString(query, '\n') : 0
  // Text blocks wrap. In fullscreen they may take the rows the terminal has
  // left, up to what the widest text needs
  const neededRows = Math.ceil(
    Math.max(
      1,
      stringWidth(flattenDetail(job.state.needs ?? '')),
      stringWidth(flattenDetail(job.state.detail)),
      ...outputs.map(([, value]) => stringWidth(flattenDetail(value))),
    ) / Math.max(40, columns - 6),
  )
  const maxRows = isFleetViewFullscreen()
    ? Math.min(
        neededRows,
        Math.max(
          PEEK_TEXT_ROWS,
          rows -
            rowsOutsidePanel -
            Math.min(childRows.length, PEEK_CHILD_LIMIT) -
            questionRows -
            replyNewlines -
            (replyError ? 1 : 0) -
            1,
        ),
      )
    : PEEK_TEXT_ROWS
  // The link rows get what is left of the terminal after the other lines
  const usedRows =
    outputs.length * maxRows +
    (questions ? questionRows : job.state.needs ? maxRows : 0) +
    replyNewlines +
    (replyError ? 1 : 0) +
    1
  const childLimit = Math.max(
    PEEK_CHILD_LIMIT,
    rows - rowsOutsidePanel - usedRows,
  )
  const shownRows = childRows.slice(0, childLimit)
  const iconWidth = shownRows.some(isFrameChild) ? 3 : 2
  const moreCount = childRows.length - shownRows.length
  const keyWidth = Math.max(
    0,
    ...outputs.map(([key]) => stringWidth(key)),
  )
  const hasDetails =
    childRows.length > 0 || outputs.length > 0 || !!job.state.needs
  let minPanelHeight = 5
  const { color: ageColor } = glyphColor(job.state, job.activity, status)

  return (
    <>
      <Box
        ref={panelRef}
        flexDirection="column"
        borderStyle="round"
        borderColor={isBashMode ? 'bashBorder' : undefined}
        borderDimColor={!isBashMode}
        paddingX={1}
        minHeight={minPanelHeight}
        width="100%"
        tabIndex={0}
        autoFocus
        onKeyDownCapture={handleVoiceKeyDown}
        onKeyDown={(e: KeyboardEvent) => {
          // Any other key calls off the delayed close
          if (e.key !== ' ' && closeTimerRef.current) {
            closeTimerRef.current()
            closeTimerRef.current = null
          }
          if (renaming) return
          if (modeRef.current === 'prompt') {
            if (e.key === 'right' && !e.shift && !queryRef.current) {
              e.preventDefault()
              if (sendingRef.current) return
              sendingRef.current = true
              onAttach()
              return
            }
            if (isInputModeCharacter(e.key) && !queryRef.current) {
              e.preventDefault()
              setMode('bash')
              return
            }
            // A digit on an empty box fills in that choice
            if (!queryRef.current) {
              const label = optionLabelForKey(e.key, questions)
              if (label) {
                e.preventDefault()
                setQuery(label)
                setCursorOffset(label.length)
                return
              }
            }
          } else if (e.name === 'backspace' && !queryRef.current) {
            e.preventDefault()
            setMode('prompt')
            return
          }
          handleKeyDown(e)
        }}
        onPaste={renaming ? undefined : handlePaste}
      >
        {!hasDetails && (
          <Box maxHeight={maxRows} overflowY="hidden">
            <Text wrap="wrap">
              <Text color={ageColor}>{ageLabel}</Text>{' '}
              {flattenDetail(job.state.detail)}
            </Text>
          </Box>
        )}
        {shownRows.length > 0 && (
          <Box flexDirection="column">
            {shownRows.map(child => (
              <Box key={child.row.href}>
                <Box width={iconWidth} flexShrink={0}>
                  {child.color && (
                    <Text color={child.color}>
                      {isFrameChild(child) ? FRAME_ICON : BLACK_CIRCLE}
                    </Text>
                  )}
                </Box>
                <Box flexGrow={1} width={0}>
                  <Text wrap="truncate">
                    <Link url={child.row.href}>{child.label}</Link>
                  </Text>
                </Box>
                {child.diffStat &&
                  child.diffStat.additions + child.diffStat.deletions > 0 && (
                    <Box flexShrink={0} paddingLeft={1}>
                      <Link url={`${child.row.href}/files`}>
                        <DiffStat
                          added={child.diffStat.additions}
                          removed={child.diffStat.deletions}
                        />
                      </Link>
                    </Box>
                  )}
                <Box flexShrink={0} paddingLeft={1}>
                  {child.status.map((segment, index) => (
                    <React.Fragment key={index}>
                      {index > 0 && <Text> </Text>}
                      <Text color={segment.color} dimColor={!segment.color}>
                        {segment.text}
                      </Text>
                    </React.Fragment>
                  ))}
                </Box>
              </Box>
            ))}
            {moreCount > 0 && (
              <Box paddingLeft={2}>
                <Text dimColor>… {moreCount} more</Text>
              </Box>
            )}
          </Box>
        )}
        {outputs.length > 0 && (
          <Box flexDirection="column" marginTop={shownRows.length > 0 ? 1 : 0}>
            {outputs.map(([key, value]) => (
              <Box key={key}>
                {outputs.length > 1 && (
                  <Box width={keyWidth + 2} flexShrink={0}>
                    <Text dimColor>{key}</Text>
                  </Box>
                )}
                <Box
                  flexGrow={1}
                  width={0}
                  maxHeight={maxRows}
                  overflowY="hidden"
                >
                  <Text wrap="wrap">
                    <Text color={ageColor}>{ageLabel}</Text>{' '}
                    <InlineMarkdown value={flattenDetail(value)} />
                  </Text>
                </Box>
              </Box>
            ))}
          </Box>
        )}
        {questions ? (
          <Box marginTop={childRows.length > 0 ? 1 : 0}>
            <FleetQuestionPreview
              questions={questions}
              ageLabel={ageLabel}
              ageColor={ageColor}
            />
          </Box>
        ) : job.state.needs ? (
          <Box
            marginTop={childRows.length > 0 ? 1 : 0}
            maxHeight={maxRows}
            overflowY="hidden"
          >
            <Text wrap="wrap">
              <Text color={ageColor}>{ageLabel}</Text>{' '}
              <InlineMarkdown value={flattenDetail(job.state.needs)} />
            </Text>
          </Box>
        ) : null}
        <Box flexGrow={1} />
        <Box marginTop={1}>
          <SearchBox
            query={query}
            cursorOffset={cursorOffset}
            onCursorOffsetChange={setCursorOffset}
            placeholder={
              voiceEnabled && (voiceState !== 'idle' || voiceWarmingUp)
                ? ''
                : questions
                  ? `press 1-${questions[0]?.options.length ?? 2} or type your answer`
                  : suggestedReply && !isBashMode
                    ? suggestedReply
                    : 'reply'
            }
            prefix={isBashMode ? '!' : figures.pointer}
            prefixColor={isBashMode ? 'bashBorder' : undefined}
            prefixDim={!query.trim()}
            dimRange={
              voice.interimRange
                ? [voice.interimRange.start, voice.interimRange.end]
                : undefined
            }
            cursorChar={showVoiceCursor ? <VoiceCursorChar /> : undefined}
            isFocused={!renaming}
            isTerminalFocused={isTerminalFocused}
            width="100%"
            borderless
          />
        </Box>
        {replyError && (
          <Text color="error" dimColor wrap="truncate">
            {replyError}
          </Text>
        )}
      </Box>
      <Box paddingLeft={2}>
        {voiceEnabled && voiceWarmingUp && !renaming ? (
          <VoiceWarmupHint />
        ) : voiceEnabled && voiceState !== 'idle' && !renaming ? (
          <VoiceIndicator voiceState={voiceState} />
        ) : (
          <Text dimColor>
            {renaming ? (
              <Byline>
                <KeyboardShortcutHint
                  chord="enter"
                  action="save"
                  format={{ keyCase: 'lower' }}
                />
                <KeyboardShortcutHint
                  chord="escape"
                  action="cancel"
                  format={{ keyCase: 'lower' }}
                />
              </Byline>
            ) : (
              <Byline>
                {isBashMode && (
                  <Text color="bashBorder">! for shell mode</Text>
                )}
                {(query.trim() || (!isBashMode && !isPending)) && (
                  <KeyboardShortcutHint
                    chord="enter"
                    action={
                      query.trim()
                        ? 'send'
                        : needsRespawn(job.state)
                          ? 'resume'
                          : 'open'
                    }
                    format={{ keyCase: 'lower' }}
                  />
                )}
                <KeyboardShortcutHint
                  chord={query.trim() || isBashMode ? 'escape' : ' '}
                  action="close"
                  format={{ keyCase: 'lower' }}
                />
                {voiceEnabled && !isBashMode && !query.trim() ? (
                  <Text>hold space to speak</Text>
                ) : null}
                <KeyboardShortcutHint
                  chord="ctrl+x"
                  action={deleteArmed ? 'confirm' : 'delete'}
                />
              </Byline>
            )}
          </Text>
        )}
      </Box>
    </>
  )
}

/** The rename input with a block cursor, cut from the left if too wide. */
function renderRename(
  draft: string,
  cursor: number,
  width: number,
): React.ReactNode {
  const at = draft.slice(cursor, cursor + 1) || ' ',
    after = draft.slice(cursor + 1),
    before = truncateStartToWidth(
      draft.slice(0, cursor),
      width - stringWidth(at) - (after ? 1 : 0),
    )
  return (
    <>
      <Text>{before}</Text>
      <Text inverse>{at}</Text>
      <Text>{after}</Text>
    </>
  )
}

/** One row of the list: icon, name, summary, PR dots and age. */
function JobRow({
  job,
  isFocused,
  isOrigin,
  logTail,
  status,
  cols,
  loopKickCount,
  age,
  childRows,
  renaming,
  deleteArmed,
  attaching,
}: {
  job: Job
  isFocused: boolean
  isOrigin: boolean
  logTail: string | undefined
  status: SessionStatus | undefined
  cols: { age: number; label: number; prefix: number }
  loopKickCount: number | undefined
  age: string
  childRows: ChildRow[]
  renaming: { draft: string; cursor: number } | undefined
  deleteArmed: { justKilled: boolean } | undefined
  attaching: boolean
}): React.ReactNode {
  const outcome = jobOutcome(job.state.state)
  const { color: toneColor, dim: toneDim } = glyphColor(
    job.state,
    job.activity,
    status,
  )
  const color =
    status === 'busy' ? toneColor : rollupJobColor(toneColor, childRows)
  const dim = color === toneColor && toneDim
  // A spinner while the job is being opened
  const symbol = attaching
    ? undefined
    : deleteArmed?.justKilled
      ? BULLET_OPERATOR
      : pickIcon(job.state, outcome, status)
  const result = job.state.output?.result
  const href = result ? toLink(result) : null
  const resultText = href ? undefined : result
  const lastEvent = outcome !== 'success' ? logTail || undefined : undefined
  // On the focused row of the originating session: what it is blocked or
  // failed on, when it says
  const originReason =
    isOrigin && isFocused
      ? job.state.tempo === 'blocked'
        ? job.state.needs
        : outcome === 'failure'
          ? job.state.detail
          : undefined
      : undefined
  // While the session is active, show its latest event, falling back to its
  // detail; a blocked one shows what it needs
  const summary =
    isOrigin && isFocused
      ? originReason
        ? `${flattenDetail(originReason)} · ${figures.arrowRight}`
        : isExecJob(job.state) && job.state.detail
          ? `${flattenDetail(job.state.detail)} · ${figures.arrowRight} to return`
          : `${figures.arrowRight} to return`
      : outcome === 'success'
        ? flattenDetail(resultText || job.state.detail)
        : (job.state.tempo === 'active' && flattenDetail(lastEvent ?? '')) ||
          flattenDetail(
            (job.state.tempo === 'blocked' && job.state.needs) ||
              job.state.detail,
          )
  const label = jobLabel(job.state, isOrigin)
  // A job given a color shows its name as a badge in it
  const tagColor = isAgentColor(job.state.color)
    ? AGENT_COLOR_TO_THEME_COLOR[job.state.color]
    : undefined
  const reveal = useNameReveal(label, !!job.state.name)
  const coloredChildren = childRows.filter(
    child => child.color !== undefined && !isFrameChild(child),
  )
  const childColor = rollupChildColor(childRows)
  const firstChild = coloredChildren[0]
  // With only frame links, the last of them is the link
  const childFrames = childRows.filter(isFrameChild)
  const frameLink = !childRows.some(child => !isFrameChild(child))
    ? childFrames.at(-1)
    : undefined

  return (
    <Box>
      <Box width={cols.label + 2} flexShrink={0}>
        <Text dimColor={!isFocused} wrap="truncate">
          <Text
            color={color}
            dimColor={dim || (color === undefined && !isFocused)}
          >
            {symbol ?? <SpinnerGlyph />}
          </Text>{' '}
          {tagColor && !renaming ? (
            <Badge color={tagColor} bold={isFocused} padded>
              {href ? <Link url={href}>{label}</Link> : label}
            </Badge>
          ) : renaming ? (
            renderRename(renaming.draft, renaming.cursor, cols.label)
          ) : reveal ? (
            <>
              <Text dimColor={!isFocused}>
                {reveal.display.slice(0, reveal.newLen)}
              </Text>
              <Text dimColor>{reveal.display.slice(reveal.newLen)}</Text>
            </>
          ) : href ? (
            <Link url={href}>{label}</Link>
          ) : (
            label
          )}
        </Text>
      </Box>
      <Box flexGrow={1} width={0} paddingLeft={2}>
        {attaching ? (
          <Text dimColor wrap="truncate">
            opening…
          </Text>
        ) : deleteArmed ? (
          <Text color="error" wrap="truncate">
            {deleteArmed.justKilled
              ? 'stopped · ctrl+x again to delete'
              : 'ctrl+x again to delete'}
          </Text>
        ) : (
          <Text dimColor wrap="truncate">
            {summary}
            {loopKickCount !== undefined && loopKickCount > 0
              ? ` ×${loopKickCount}`
              : ''}
          </Text>
        )}
      </Box>
      <Box flexShrink={0} paddingLeft={1} justifyContent="flex-end">
        {childColor !== undefined && firstChild ? (
          <Link url={firstChild.row.href}>
            <Text color={childColor}>
              {coloredChildren.length > 1 && `${coloredChildren.length} `}
              {BLACK_CIRCLE}
            </Text>
            <Text> </Text>
          </Link>
        ) : frameLink ? (
          <Link url={frameLink.row.href}>
            <Text color="claude">
              {childFrames.length > 1 && `${childFrames.length} `}
              {FRAME_ICON}
            </Text>
            <Text>{'  '}</Text>
          </Link>
        ) : null}
        <Box width={cols.age} justifyContent="flex-end">
          <Text dimColor>{age}</Text>
        </Box>
      </Box>
    </Box>
  )
}

const SUGGESTION_KIND_LABELS: Record<Suggestion['kind'], string> = {
  agent: 'background',
  repo: 'repo',
  skill: 'skill',
  routine: 'routine',
}
const NO_AGENTS: FleetViewAgent[] = []
const NO_SUGGESTIONS: Suggestion[] = []

type Row =
  | { kind: 'header'; origin: string; group: string }
  | { kind: 'job'; job: Job; origin: string; group: string }
  // The done jobs folded past the cap
  | { kind: 'fold'; origin: string; group: string; hidden: number }

/** The `claude agents` screen. Resolves `onAction` to attach or quit. */
export function FleetView({
  onAction,
  initialJobId,
  enteredViaLeftArrow,
  initialQuery,
  initialCollapsed,
  initialError,
  initialGroupMode,
  cwdFilter,
  dispatchDefaults,
}: {
  onAction: (action: FleetAction) => void
  initialJobId?: string
  /** Opened with left arrow from a session. */
  enteredViaLeftArrow?: boolean
  initialQuery?: string
  initialCollapsed?: string[]
  initialError?: string
  initialGroupMode?: GroupMode
  /** Only jobs started under this directory are listed. */
  cwdFilter?: string
  /** The `claude agents` defaults of the sessions dispatched here. */
  dispatchDefaults?: FleetDispatchDefaults
}): React.ReactNode {
  'use no memo'
  const clock = useClock()
  const [jobs, setJobs] = useState<Job[] | null>(lastJobs)
  const jobsRef = useRef<Job[] | null>(null)
  jobsRef.current = jobs
  const [peerJobs, setPeerJobs] = useState<Job[]>([])
  const [logTails, setLogTails] = useState<Record<string, string>>({})
  const [prStatuses, setPrStatuses] = useState<PrStatuses>(() => lastPrStatuses)
  const prStatusesRef = useRef(prStatuses)
  prStatusesRef.current = prStatuses
  useEffect(() => {
    // Kept from the last mount
    if (lastPrStatuses.size) return
    void loadPrStatusCache().then(cached => {
      if (cached.size) {
        prStatusesRef.current = cached
        setPrStatuses(prev =>
          prev.size ? new Map([...cached, ...prev]) : cached,
        )
      }
    })
  }, [])
  useEffect(() => {
    void writePrStatusCache(prStatuses)
  }, [prStatuses])
  // When the last batch of PR statuses was requested
  const lastPrFetchRef = useRef(0)
  const [loopKicks, setLoopKicks] = useState(() => new Map(lastLoopKicks))
  const loopKicksRef = useRef(loopKicks)
  loopKicksRef.current = loopKicks
  const cwd = getCwd(),
    cwdGroup = repoGroup({ cwd }),
    [canonicalCwd, setCanonicalCwd] = useState(cwd)
  useEffect(() => {
    let cancelled = false
    void canonicalizePath(cwd).then(found => {
      if (!cancelled && found !== cwd) setCanonicalCwd(found)
    })
    return () => {
      cancelled = true
    }
  }, [cwd])
  // Where a dispatch starts unless the prompt or the focused row says otherwise
  const homeDir =
      cwdFilter && !jobMatchesCwd({ cwd: canonicalCwd }, cwdFilter)
        ? cwdFilter
        : canonicalCwd,
    [agentsByDir, setAgentsByDir] = useState(() => new Map(agentCache)),
    [focusedDir, setFocusedDir] = useState(cwd),
    [repos, setRepos] = useState(() => repoCache.get(cwd) ?? {})
  useEffect(() => {
    if (repoCache.has(cwd)) return
    let cancelled = false
    void listSubRepos(cwd).then(found => {
      repoCache.set(cwd, found)
      if (!cancelled && Object.keys(found).length > 0) setRepos(found)
    })
    return () => {
      cancelled = true
    }
  }, [cwd])
  // `@name` also names the directories that jobs came from
  const originDirs = uniq(
      [...(jobs ?? []), ...peerJobs].map(job => spawnOrigin(job.state)),
    )
      .sort()
      .join('\0'),
    mentionRepos = useMemo(() => {
      const found = { ...repos }
      for (const dir of originDirs ? originDirs.split('\0') : []) {
        const name = basename(dir)
        if (name && !/\s/.test(name) && found[name] === undefined) {
          found[name] = dir
        }
      }
      return found
    }, [repos, originDirs]),
    [skillsByDir, setSkillsByDir] = useState(() => new Map(skillCache)),
    // The setter has no caller
    [routinesByDir, setRoutinesByDir] = useState(() => new Map(routineCache)),
    [focusIndex, setFocusIndex] = useState(0),
    [hoverIndex, setHoverIndex] = useState<number | null>(null),
    [isPeeking, setIsPeeking] = useState(false),
    replyDraftsRef = useRef(new Map<string, string>()),
    // Kept here so that it outlives the peek panel
    [replyError, setReplyError] = useState<{
      id: string
      error: string
    } | null>(null),
    [showShortcuts, setShowShortcuts] = useState(false),
    [showDetails, setShowDetails] = useState(false),
    [isUpdating, setIsUpdating] = useState(false),
    exit = () => onAction({ type: 'done' }),
    [isExitPending, setExitPending] = useState(false),
    handleCtrlC = useDoublePress(setExitPending, exit),
    [renamingId, setRenamingId] = useState<string | null>(null),
    // The job being opened: the view waits for its respawn
    [attachingId, setAttachingId] = useState<string | null>(null),
    attachingIdRef = useRef(attachingId)
  attachingIdRef.current = attachingId
  const renameSessionIdRef = useRef<string | null>(null),
    renameSockRef = useRef<string | null>(null),
    cancelRename = () => {
      setRenamingId(null)
      setRenameDraft('')
      renameSessionIdRef.current = null
      renameSockRef.current = null
    },
    [groupMode, setGroupMode] = useState<GroupMode>(
      () =>
        initialGroupMode ?? getGlobalConfig().fleetViewGroupMode ?? 'state',
    ),
    groupModeRef = useRef(groupMode)
  groupModeRef.current = groupMode
  const [collapsedGroups, setCollapsedGroups] = useState(
      () => new Set(initialCollapsed),
    ),
    collapsedGroupsRef = useRef(collapsedGroups)
  collapsedGroupsRef.current = collapsedGroups
  // Groups whose folded rows were asked for, until the group is collapsed
  const [expandedGroups, setExpandedGroups] = useState(
      () => new Set<string>(),
    ),
    toggleGroup = (group: string) =>
      setCollapsedGroups(prev => {
        const next = new Set(prev)
        if (next.has(group)) next.delete(group)
        else {
          next.add(group)
          setExpandedGroups(expanded =>
            expanded.has(group)
              ? new Set([...expanded].filter(other => other !== group))
              : expanded,
          )
        }
        return next
      })
  // Row (job id or group) to keep focused when the list changes
  const followIdRef = useRef<string | null>(null),
    followGroupRef = useRef<string | null>(null),
    focusedJobRef = useRef<Job | undefined>(undefined),
    isTerminalFocused = useTerminalFocus()
  useEffect(() => {
    // Fetch PR statuses again on the next refresh
    if (isTerminalFocused) lastPrFetchRef.current = 0
  }, [isTerminalFocused])
  const isUpdateReady = useAppState(
      s => s.autoUpdaterResult?.status === 'success',
    ),
    { columns, rows: terminalRows } = useTerminalSize(),
    doneCap = doneCapForRows(terminalRows),
    mountedAtRef = useRef(Date.now()),
    foldShownRef = useRef(false),
    rowPadding = columns >= 120 ? 1 : 0,
    scrollRef = useRef<ScrollBoxHandle>(null),
    focusedRowRef = useRef<DOMElement>(null),
    rootRef = useRef<DOMElement>(null)
  useKeepFocus(rootRef, jobs !== null && !isPeeking)
  const voiceEnabled = useVoiceEnabled()
  // Cancels the delayed peek toggle that a space on the empty prompt schedules
  const peekTimerRef = useRef<(() => void) | null>(null)
  const voiceStateRef = useRef<string>('idle')
  const voiceWarmingUpRef = useRef(false)
  useEffect(
    () => () => {
      peekTimerRef.current?.()
      peekTimerRef.current = null
    },
    [],
  )
  // Open or close the peek panel of the focused row
  const togglePeek = () => {
    if (!focusedJobRef.current) return
    setShowAgentList(false)
    setIsPeeking(peeking => {
      if (!peeking && focusedJobRef.current) {
        followIdRef.current = focusedJobRef.current.id
      }
      return !peeking
    })
  }
  // 'bash' is the shell mode of the prompt, reached only behind the exec gate
  const [inputMode, setInputModeState] = useState<'bash' | 'prompt'>(
      () =>
        isBgExecEnabled() && initialQuery?.startsWith('!') ? 'bash' : 'prompt',
    ),
    inputModeRef = useRef(inputMode),
    setInputMode = (next: 'bash' | 'prompt') => {
      inputModeRef.current = next
      setInputModeState(next)
    },
    {
      query,
      queryRef,
      setQuery,
      cursorOffset,
      setCursorOffset,
      handleKeyDown,
      handlePaste,
    } = useSearchInput({
      initialQuery:
        isBgExecEnabled() && initialQuery?.startsWith('!')
          ? initialQuery.slice(1)
          : initialQuery,
      isActive: !isPeeking && renamingId === null && attachingId === null,
      multiline: true,
      onExit: () => {},
      onCancel: jobs === null ? handleCtrlC : undefined,
      onSpaceOnEmpty: () => {
        if (inputModeRef.current === 'bash') return
        if (voiceEnabled) {
          // Holding space dictates, so the panel toggles a moment later,
          // unless recording started or something was typed
          peekTimerRef.current?.()
          peekTimerRef.current = clock.setTimeout(() => {
            peekTimerRef.current = null
            if (
              voiceStateRef.current !== 'idle' ||
              voiceWarmingUpRef.current
            ) {
              return
            }
            if (queryRef.current.trim() !== '') return
            togglePeek()
          }, VOICE_SPACE_DELAY_MS)
        } else {
          togglePeek()
        }
      },
    }),
    pastedContentsRef = useRef<Record<number, PastedContent>>({}),
    nextPasteIdRef = useRef(1)
  // Dictation into the prompt, as in the main input
  const insertTextRef =
    useRef<
      Parameters<typeof useVoiceIntegration>[0]['insertTextRef']['current']
    >(null)
  insertTextRef.current = {
    cursorOffset,
    setInputWithCursor: (value: string, cursor: number) => {
      setQuery(value)
      setCursorOffset(cursor)
    },
    insert: () => {},
    submit: () => {},
  }
  const voice = useVoiceIntegration({
    setInputValueRaw: setQuery as React.Dispatch<React.SetStateAction<string>>,
    inputValueRef: queryRef,
    insertTextRef,
    enableDoubleTapSubmit: false,
    isActive: !isPeeking && renamingId === null && attachingId === null,
  })
  const voiceState = useVoiceState(s => s.voiceState)
  const voiceWarmingUp = useVoiceState(s => s.voiceWarmingUp)
  voiceStateRef.current = voiceState
  voiceWarmingUpRef.current = voiceWarmingUp
  const { handleKeyDown: handleVoiceKeyDown } = useVoiceKeybindingHandler({
    voiceHandleKeyEvent: voice.handleKeyEvent,
    voiceCancelRecording: voice.cancelRecording,
    stripTrailing: voice.stripTrailing,
    resetAnchor: voice.resetAnchor,
    isActive: !isPeeking && renamingId === null && attachingId === null,
    inputValueRef: queryRef,
  })
  const reducedMotion = useAppState(
    s => s.settings.prefersReducedMotion ?? false,
  )
  const showVoiceCursor = voiceState === 'recording' && !reducedMotion
  useEffect(() => {
    if (voiceState !== 'recording') resetVoiceCursor()
  }, [voiceState])
  // Keep the prompt and the folded groups as a draft for the next run; shell
  // mode is kept as a leading `!`
  const draftText = () =>
    inputModeRef.current === 'bash' ? `!${queryRef.current}` : queryRef.current
  useTimeout(
    () => {
      const text = draftText(),
        collapsed = [...collapsedGroupsRef.current]
      void (text || collapsed.length
        ? saveDraft(canonicalCwd, { q: text, collapsed })
        : deleteDraft(canonicalCwd))
    },
    300,
    [query, inputMode, collapsedGroups, canonicalCwd],
  )
  useEffect(
    () =>
      onExit(() => {
        const text = draftText(),
          collapsed = [...collapsedGroupsRef.current]
        if (text || collapsed.length) {
          saveDraftSync(canonicalCwd, { q: text, collapsed })
        }
      }),
    [canonicalCwd, queryRef],
  )
  const [error, setError] = useState<string | null>(initialError ?? null),
    {
      query: renameDraft,
      queryRef: renameDraftRef,
      setQuery: setRenameDraft,
      cursorOffset: renameCursor,
      handleKeyDown: handleRenameKeyDown,
      handlePaste: handleRenamePaste,
    } = useSearchInput({
      isActive: renamingId !== null,
      backspaceExitsOnEmpty: false,
      onExit: () => {
        const sessionId = renameSessionIdRef.current,
          sock = renameSockRef.current,
          name = renameDraftRef.current.trim()
        cancelRename()
        if (!sessionId || !name) return
        if (sock) {
          setPeerJobs(prev =>
            prev.map(job =>
              job.state.sessionId !== sessionId
                ? job
                : {
                    ...job,
                    state: {
                      ...job.state,
                      name,
                      intent: name,
                      updatedAt: new Date().toISOString(),
                    },
                  },
            ),
          )
          void sendControlToUdsSocket(sock, {
            action: 'rename',
            name,
          })
            .then(() => {
              logFeatureOk('fleet_view_rename_job')
            })
            .catch(error => {
              logForDebugging(`[fleetview] peer rename failed: ${error}`)
              logFeatureBad('fleet_view_rename_job', 'peer_uds_failed')
              setError("Couldn't rename — that session isn't responding")
              setPeerJobs(prev =>
                prev.map(job =>
                  job.state.sessionId === sessionId && job.state.name === name
                    ? {
                        ...job,
                        state: {
                          ...job.state,
                          updatedAt: new Date(0).toISOString(),
                        },
                      }
                    : job,
                ),
              )
            })
          return
        }
        appliedSeqRef.current = ++refreshSeqRef.current
        setJobs(prev =>
          prev
            ? prev.map(job =>
                job.state.sessionId === sessionId
                  ? { ...job, state: { ...job.state, name } }
                  : job,
              )
            : prev,
        )
        void renameJobForSession(sessionId, name, 'user').then(renamed => {
          if (renamed) {
            logFeatureOk('fleet_view_rename_job')
            return
          }
          setError(
            "Couldn't rename — the job may have been removed or its state file is unwritable.",
          )
          logFeatureBad('fleet_view_rename_job', 'sync_name_failed')
          setJobs(prev =>
            prev
              ? prev.map(job =>
                  job.state.sessionId === sessionId && job.state.name === name
                    ? { ...job, state: { ...job.state, name: undefined } }
                    : job,
                )
              : prev,
          )
        })
      },
      onCancel: cancelRename,
    }),
    cwdAgents = agentsByDir.get(cwd) ?? NO_AGENTS,
    mentionedDir = extractRepoCwd(query, mentionRepos, cwdAgents),
    targetDir = mentionedDir ?? focusedDir,
    targetAgents = agentsByDir.get(targetDir) ?? NO_AGENTS,
    agents = useMemo(
      () => mergeAgents(targetAgents, cwdAgents),
      [targetAgents, cwdAgents],
    ),
    skills = skillsByDir.get(targetDir) ?? skillsByDir.get(cwd) ?? NO_SUGGESTIONS,
    routines =
      routinesByDir.get(targetDir) ?? routinesByDir.get(cwd) ?? NO_SUGGESTIONS,
    queryPr = inputMode === 'bash' ? null : parsePrRef(query),
    queryPrRe = queryPr ? buildPrRefRe(queryPr) : undefined,
    queryFrame =
      queryPr || /\s/.test(query.trim())
        ? null
        : parseAntspaceFrameId(query.trim()),
    inCwdFilter = (job: Job): boolean =>
      !cwdFilter || jobMatchesCwd(job.state, cwdFilter),
    // The job a lone PR reference or frame link points at
    matchedJobId = queryPr
      ? (jobs ?? []).find(
          job => inCwdFilter(job) && jobMatchesPr(job.state, queryPr, queryPrRe),
        )?.id
      : queryFrame
        ? (jobs ?? []).find(
            job => inCwdFilter(job) && jobMatchesFrame(job.state, queryFrame),
          )?.id
        : undefined,
    parsed = useMemo(
      () =>
        matchedJobId
          ? null
          : parseDispatch(
              inputMode === 'bash' ? `!${query}` : query,
              agents,
              mentionRepos,
              routines,
            ),
      [inputMode, matchedJobId, query, agents, mentionRepos, routines],
    ),
    isShellPrompt = inputMode === 'bash' || parsed?.exec !== undefined,
    canDispatch = !!(parsed?.intent || parsed?.routine || parsed?.matched),
    // The prompt names what to run, or where: the group it goes to is marked
    isDispatchMode = !!(
      parsed &&
      (parsed.intent ||
        parsed.routine ||
        parsed.matched ||
        parsed.cwd !== undefined ||
        parsed.exec !== undefined)
    ),
    parsedRef = useRef(parsed)
  parsedRef.current = parsed
  // Jobs shown before the daemon lists them
  const [dispatchingJobs, setDispatchingJobs] = useState<Job[]>([]),
    [hint, setHint] = useState<string | null>(null),
    // Restart into the installed build, back into this view
    relaunchIntoLatest = useCallback((trigger: 'auto' | 'manual') => {
      logEvent('tengu_bg_agent_action', {
        action:
          `fleetview_update_${trigger}` as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      void resolveLauncher()
        .then(launcher => {
          // Not if the user came back meanwhile
          if (
            trigger === 'auto' &&
            Date.now() - getLastInteractionTime() < AUTO_RELAUNCH_UNFOCUSED_MS
          ) {
            return
          }
          return relaunchSession({
            launcher,
            args: [
              'agents',
              ...(cwdFilter ? ['--cwd', cwdFilter] : []),
              ...getDispatchExtraArgs(),
            ],
            env: {
              [AGENT_VIEW_RELAUNCH_ENV_KEY]: '1',
              ...(trigger === 'auto' && {
                [AUTO_RELAUNCH_ENV_KEY]: String(Date.now()),
              }),
            },
            preSpawn: () =>
              process.stdout.write(
                chalk.dim(`\nSwitching from ${MACRO.VERSION} to latest…\n\n`),
              ),
          })
        })
        .catch(err => {
          logError(err)
          if (trigger === 'manual') {
            setError(
              `Couldn't switch to the latest build — ${errorMessage(err)}`,
            )
          }
        })
    }, [cwdFilter])
  // With an update installed and the terminal unfocused, check now and then
  // whether the user has been away long enough to restart into it
  useInterval(
    () => {
      const lastRelaunch = Number(process.env[AUTO_RELAUNCH_ENV_KEY]) || 0
      if (Date.now() - lastRelaunch < AUTO_RELAUNCH_MIN_INTERVAL_MS) return
      if (Date.now() - getLastInteractionTime() < AUTO_RELAUNCH_UNFOCUSED_MS) {
        return
      }
      relaunchIntoLatest('auto')
    },
    isUpdateReady && !isTerminalFocused ? AUTO_RELAUNCH_UNFOCUSED_MS : null,
  )
  const [showAgentList, setShowAgentList] = useState(false),
    [selectedSuggestion, setSelectedSuggestion] = useState(0),
    [hoveredSuggestionId, setHoveredSuggestionId] = useState<string | null>(
      null,
    )
  useEffect(() => {
    if (query) setShowAgentList(false)
  }, [query])
  useEffect(() => {
    setSelectedSuggestion(0)
  }, [query, showAgentList, targetDir])
  // Bumped when agentLastUsed changes, to re-sort the suggestions
  const [sortNonce, bumpSortNonce] = useReducer((n: number) => n + 1, 0),
    built = useMemo(
      () =>
        buildSuggestions(
          query,
          agents,
          routines,
          mentionRepos,
          skills,
          parsed,
          showAgentList,
        ),
      [
        query,
        agents,
        routines,
        mentionRepos,
        skills,
        parsed,
        showAgentList,
        sortNonce,
      ],
    ),
    {
      firstWord,
      isSlashQuery,
      atMatch,
      slashMatch,
      templateNames,
      repoNames,
      suggestions,
    } = built,
    acceptSuggestion = (suggestion: Suggestion) => {
      setHoveredSuggestionId(null)
      const sigil = suggestion.kind === 'skill' ? '/' : '@'
      setQuery(
        atMatch || slashMatch
          ? applySuggestion(query, sigil, suggestion.name)
          : `${sigil}${suggestion.name} `,
      )
    },
    // What Tab and Enter accept: the hovered suggestion, else the one selected
    // with the keyboard
    currentSuggestion = () =>
      (hoveredSuggestionId
        ? suggestions.find(
            suggestion =>
              `${suggestion.kind}:${suggestion.name}` === hoveredSuggestionId,
          )
        : undefined) ??
      suggestions[Math.min(selectedSuggestion, suggestions.length - 1)]!,
    skipQueryResetRef = useRef(false),
    removedIdsRef = useRef(new Set<string>()),
    // Jobs with operations in progress keep their shown row across refreshes;
    // the count is of the operations holding each one
    heldIdsRef = useRef(new Map<string, number>()),
    holdRow = (id: string) => {
      appliedSeqRef.current = ++refreshSeqRef.current
      heldIdsRef.current.set(id, (heldIdsRef.current.get(id) ?? 0) + 1)
      return () => {
        appliedSeqRef.current = ++refreshSeqRef.current
        const holds = (heldIdsRef.current.get(id) ?? 1) - 1
        if (holds <= 0) heldIdsRef.current.delete(id)
        else heldIdsRef.current.set(id, holds)
      }
    },
    [deleteArmed, setDeleteArmed] = useState<DeleteArmed | null>(null),
    deleteArmedRef = useRef<DeleteArmed | null>(null),
    armDelete = (
      id: string | null,
      justKilled = false,
      group?: string,
      sortKey?: number,
    ) => {
      const armed = id === null ? null : { id, justKilled, group, sortKey }
      deleteArmedRef.current = armed
      setDeleteArmed(armed)
    }
  useTimeout(() => armDelete(null), deleteArmed ? 2000 : null, [deleteArmed])
  const refreshSeqRef = useRef(0),
    appliedSeqRef = useRef(0),
    refresh = useCallback(async () => {
      const seq = ++refreshSeqRef.current,
        [records, live] = await Promise.all([listJobs(), listLiveJobIds()]),
        next = failOrphanedJobs(
          adoptRosterOrphans(records, live.records),
          live.shorts,
        )
          .filter(job => !removedIdsRef.current.has(job.id))
          .map(job => ({
            ...job,
            activity: deriveActivity(job.state, prStatusesRef.current),
          }))
      if (seq <= appliedSeqRef.current) return
      appliedSeqRef.current = seq
      setJobs(prev => {
        const held =
            prev && heldIdsRef.current.size > 0
              ? new Map(
                  prev
                    .filter(job => heldIdsRef.current.has(job.id))
                    .map(job => [job.id, job]),
                )
              : null,
          sorted = sortJobs(
            held ? next.map(job => held.get(job.id) ?? job) : next,
          )
        if (
          prev &&
          prev.length === sorted.length &&
          prev.every(
            (job, i) =>
              job.id === sorted[i]!.id &&
              job.state.updatedAt === sorted[i]!.state.updatedAt &&
              job.state.state === sorted[i]!.state.state &&
              job.state.pinned === sorted[i]!.state.pinned &&
              job.activity === sorted[i]!.activity,
          )
        ) {
          return prev
        }
        return sorted
      })
      const unfinished = next.filter(
          job => deriveBand(job.state) !== 'completed',
        ),
        tails = await Promise.all(
          unfinished.map(
            async job => [job.id, await readLogTail(job)] as const,
          ),
        )
      setLogTails(prev => {
        const updated = Object.fromEntries(tails),
          prevIds = Object.keys(prev)
        if (
          prevIds.length === tails.length &&
          prevIds.every(id => prev[id] === updated[id])
        ) {
          return prev
        }
        return updated
      })
      const loopJobs = next.filter(job => isLoopJob(job.state))
      if (loopJobs.length > 0) {
        const found = await Promise.all(
          loopJobs.map(async job => {
            const path = transcriptPath(job.state)
            try {
              const stats = await stat(path)
              return [job.state.sessionId, stats.mtimeMs, path] as const
            } catch {
              return null
            }
          }),
        )
        const changed = found
          .filter(entry => entry !== null)
          .filter(([sessionId, mtimeMs]) => {
            const known = loopKicksRef.current.get(sessionId)
            return !known || known.mtimeMs !== mtimeMs
          })
        if (changed.length > 0) {
          const read = await Promise.all(
            changed.map(async ([sessionId, mtimeMs, path]) => {
              try {
                const kicks = await readLoopKicks(path)
                return [sessionId, { mtimeMs, ...kicks }] as const
              } catch {
                return null
              }
            }),
          )
          setLoopKicks(prev => {
            let differs = false
            const updated = new Map(prev)
            for (const entry of read) {
              if (entry) {
                updated.set(entry[0], entry[1])
                differs = true
              }
            }
            return differs ? updated : prev
          })
        }
      }
      const urls = uniq(
          next.flatMap(
            job =>
              job.state.children
                ?.filter(child => child.kind !== 'frame')
                .map(child => child.href) ?? [],
          ),
        ),
        openUrls = urls.filter(url => {
          const state = prStatusesRef.current.get(url)?.state
          return state !== 'MERGED' && state !== 'CLOSED'
        }),
        now = Date.now(),
        isFetchDue =
          now - lastPrFetchRef.current >=
          getPrStatusPollIntervalMs(
            getTerminalFocused(),
            now - getLastInteractionTime(),
          )
      if (openUrls.length > 0 && isFetchDue) {
        lastPrFetchRef.current = now
        const batch = getFeatureValue_CACHED_MAY_BE_STALE(
          'tengu_fleetview_pr_batch',
          true,
        )
        void (async () => {
          let fetched: PrStatuses
          if (batch) {
            const result = await fetchPrStatusesBatch(openUrls)
            fetched = result.statuses
            await Promise.all(
              result.unbatched.map(async url =>
                fetched.set(url, await fetchPrDetailsSafe(url)),
              ),
            )
          } else {
            fetched = new Map(
              await Promise.all(
                openUrls.map(
                  async url => [url, await fetchPrDetailsSafe(url)] as const,
                ),
              ),
            )
          }
          setPrStatuses(prev => {
            let differs = false
            for (const [url, details] of fetched) {
              const old = prev.get(url)
              if (
                old?.state !== details?.state ||
                old?.title !== details?.title ||
                old?.review !== details?.review ||
                old?.checks.passed !== details?.checks.passed ||
                old?.checks.failed !== details?.checks.failed ||
                old?.checks.pending !== details?.checks.pending ||
                old?.additions !== details?.additions ||
                old?.deletions !== details?.deletions
              ) {
                differs = true
                break
              }
            }
            if (!differs) return prev
            const updated = new Map(prev)
            for (const [url, details] of fetched) {
              if (details !== null || !prev.has(url)) updated.set(url, details)
            }
            return updated
          })
        })()
      }
      if (appliedSeqRef.current === seq) {
        const sessionIds = new Set(next.map(job => job.state.sessionId)),
          knownUrls = new Set(urls)
        setLoopKicks(prev => pruneMap(prev, sessionIds))
        setPrStatuses(prev => pruneMap(prev, knownUrls))
      }
    }, []),
    actions = useMemo(
      () =>
        rowActions(
          () => void refresh(),
          id => {
            followIdRef.current = id
          },
          (update, removedId, heldId) => {
            appliedSeqRef.current = ++refreshSeqRef.current
            if (removedId) removedIdsRef.current.add(removedId)
            const release = heldId ? holdRow(heldId) : undefined
            setJobs(prev => (prev ? update(prev) : prev))
            return removedId || release
              ? () => {
                  if (removedId) {
                    appliedSeqRef.current = ++refreshSeqRef.current
                    removedIdsRef.current.delete(removedId)
                  }
                  release?.()
                }
              : undefined
          },
        ),
      [refresh],
    )
  useEffect(() => {
    logForDebugging('[PERF:bg-remount-end]')
    logFeatureOk('screen_fleet_view')
  }, [])
  useEffect(() => () => void removeFleetViewHeartbeat(), [])
  const stateWatcherRef = useRef<(() => void) | null>(null)
  useEffect(() => () => stateWatcherRef.current?.(), [])
  useInterval(refresh, 2000)
  const [statuses, setStatuses] = useState(() => lastStatuses),
    statusesRef = useRef(statuses)
  statusesRef.current = statuses
  const statusesTsRef = useRef(lastStatusesAt)
  useInterval(() => {
    void listAllLiveSessions()
      .then(sessions => {
        const next = new Map(
          sessions
            .filter(session => session.sessionId && session.status)
            .map(session => [session.sessionId!, session.status!]),
        )
        for (const id of next.keys()) startingRef.current.delete(id)
        const spare = getSpareSession()
        if (
          spare &&
          sessions.some(session => session.sessionId === spare.sessionId)
        ) {
          markSpareSessionReady(spare.sessionId)
        }
        for (const id of replyingRef.current) {
          if (next.get(id) === 'busy') replyingRef.current.delete(id)
        }
        setStatuses(prev =>
          prev.size === next.size &&
          [...next].every(([id, status]) => prev.get(id) === status)
            ? prev
            : next,
        )
        statusesTsRef.current = Date.now()
      })
      .catch(() => {})
  }, 500)
  // Sessions shown as busy until the registry reports them
  const startingRef = useRef(new Set<string>()),
    replyingRef = useRef(new Set<string>()),
    // When a peek reply to a session last failed
    replyFailedAtRef = useRef(new Map<string, number>()),
    statusOf = (state: JobState): SessionStatus | undefined => {
      const { sessionId, resumeSessionId } = state
      // An exec job is busy while its command prints
      if (isExecJob(state)) {
        return state.tempo === 'active' ? 'busy' : undefined
      }
      if (replyingRef.current.has(resumeSessionId ?? sessionId)) return 'busy'
      if (dispatchingJobs.some(job => job.state.sessionId === sessionId)) {
        return 'busy'
      }
      const status = statuses.get(state.resumeSessionId ?? sessionId)
      if (status) return status
      if (startingRef.current.has(sessionId)) return 'busy'
      return undefined
    },
    SHOW_PEER_SESSIONS = false,
    [, setTick] = useState(0),
    now = Date.now(),
    loopJobIds = useMemo(
      () =>
        new Set(
          (jobs ?? []).filter(job => isLoopJob(job.state)).map(job => job.id),
        ),
      [jobs],
    ),
    isLoopFireSoon = (jobs ?? []).some(job => {
      if (!loopJobIds.has(job.id)) return false
      const nextAt = loopKicks.get(job.state.sessionId)?.nextAt
      return nextAt != null && nextAt > now && nextAt - now < 60000
    })
  // Every second for a loop about to fire, else slowly to keep the ages current
  useInterval(
    () => setTick(tick => tick + 1),
    isLoopFireSoon ? 1000 : jobs?.length ? 30000 : null,
  )
  useEffect(() => {
    void refresh()
  }, [refresh])
  useEffect(() => {
    void prewarmSpareSession(homeDir, true, dispatchDefaults)
  }, [homeDir, dispatchDefaults])
  // Backfill agentLastUsed from existing jobs on the first mount
  useEffect(() => {
    if (hasRemounted) return
    void listJobs()
      .catch(() => [])
      .then(records => {
        let changed = false
        saveGlobalConfig(config => {
          const lastUsed = config.agentLastUsed ?? {},
            updated = { ...lastUsed }
          for (const job of records) {
            if (job.state.template === FLEET_VIEW_DEFAULT_AGENT.name) continue
            if (lastUsed[job.state.template] !== undefined) continue
            const createdAt = Date.parse(job.state.createdAt)
            if (Number.isNaN(createdAt)) continue
            if (createdAt > (updated[job.state.template] ?? 0)) {
              updated[job.state.template] = createdAt
              changed = true
            }
          }
          if (!changed) return config
          return { ...config, agentLastUsed: updated }
        })
        if (changed) bumpSortNonce()
      })
  }, [])
  useEffect(() => {
    let cancelled = false
    if (!agentsByDir.has(targetDir)) {
      void listFleetViewAgents(targetDir)
        .catch(() => [])
        .then(found => {
          if (cancelled) return
          agentCache.set(targetDir, found)
          setAgentsByDir(prev =>
            prev.has(targetDir) ? prev : new Map(prev).set(targetDir, found),
          )
        })
    }
    if (!skillsByDir.has(targetDir)) {
      void getSkillToolCommands(targetDir)
        .catch(() => [])
        .then(commands => {
          if (cancelled) return
          const found = commands.map(command => ({
            kind: 'skill' as const,
            name: command.name,
            description: firstLineOf(command.description ?? ''),
          }))
          skillCache.set(targetDir, found)
          setSkillsByDir(prev =>
            prev.has(targetDir) ? prev : new Map(prev).set(targetDir, found),
          )
        })
    }
    return () => {
      cancelled = true
    }
  }, [targetDir])
  const { addNotification } = useNotifications(),
    selection = useSelection()
  useCopyOnSelect(selection, true, text =>
    addNotification(selectionCopiedNotification(text)),
  )
  useSelectionBgColor(selection)
  useLayoutEffect(() => {
    const ink = instances.get(process.stdout)
    if (!ink) return
    ink.onHyperlinkClick = url => {
      if (url.startsWith('file:')) {
        try {
          void openPath(fileURLToPath(url))
        } catch {}
      } else {
        void openBrowser(url)
      }
    }
    return () => {
      ink.onHyperlinkClick = undefined
    }
  }, [])

  const {
      template: templateFilter,
      state: stateFilter,
      output: outputFilter,
      pr: prFilter,
      frame: frameFilter,
      text: textFilter,
    } = parsed
      ? {
          template: undefined,
          state: undefined,
          output: undefined,
          pr: undefined,
          frame: undefined,
          text: '',
        }
      : parseQuery(query)
  const prFilterRe = prFilter ? buildPrRefRe(prFilter) : undefined
  const candidateJobs = SHOW_PEER_SESSIONS
    ? [...(jobs ?? []), ...peerJobs]
    : (jobs ?? [])
  const cwdJobs = cwdFilter
    ? candidateJobs.filter(job => jobMatchesCwd(job.state, cwdFilter))
    : candidateJobs
  const filteredJobs = cwdJobs.filter(job => {
      if (
        templateFilter &&
        !job.state.template.toLowerCase().startsWith(templateFilter)
      ) {
        return false
      }
      if (prFilter && !jobMatchesPr(job.state, prFilter, prFilterRe)) {
        return false
      }
      if (frameFilter && !jobMatchesFrame(job.state, frameFilter)) return false
      if (
        outputFilter !== undefined &&
        !Object.values(job.state.output ?? {}).some(value =>
          value.toLowerCase().includes(outputFilter),
        )
      ) {
        return false
      }
      // By state, band or state view label
      if (
        stateFilter &&
        !job.state.state.toLowerCase().startsWith(stateFilter) &&
        !deriveBand(job.state).startsWith(stateFilter) &&
        !STATE_VIEW_LABELS[
          stateBucket(job, prStatusesRef.current, statusOf(job.state))
        ]!.toLowerCase().startsWith(stateFilter)
      ) {
        return false
      }
      if (textFilter) {
        if (
          ![
            job.state.name,
            job.state.intent,
            job.state.detail,
            ...Object.values(job.state.output ?? {}),
          ]
            .join(' ')
            .toLowerCase()
            .includes(textFilter)
        ) {
          return false
        }
      }
      return true
    }),
    unlistedJobs = dispatchingJobs.filter(
      pending => !filteredJobs.some(job => job.id === pending.id),
    ),
    visibleJobs =
      unlistedJobs.length > 0
        ? sortJobs([...unlistedJobs, ...filteredJobs])
        : filteredJobs,
    isStateView = groupMode === 'state',
    groupOf = new Map(
      visibleJobs.map(job => [
        job.id,
        job.state.pinned
          ? 'pinned'
          : // A row armed for delete stays in its group
            deleteArmed?.id === job.id && deleteArmed.group
            ? deleteArmed.group
            : isStateView
              ? stateBucket(job, prStatusesRef.current, statusOf(job.state))
              : repoGroup(job.state),
      ]),
    ),
    sortedJobs = [...visibleJobs].sort((a, b) => {
      const groupA = groupOf.get(a.id)!,
        groupB = groupOf.get(b.id)!
      if (groupA === 'pinned' || groupB === 'pinned') {
        return (groupA === 'pinned' ? 0 : 1) - (groupB === 'pinned' ? 0 : 1)
      }
      if (isStateView) {
        const order =
            STATE_VIEW_ORDER.indexOf(groupA) - STATE_VIEW_ORDER.indexOf(groupB),
          // A row armed for delete keeps its place
          sortKeyOf = (job: Job) =>
            deleteArmed?.id === job.id && deleteArmed.sortKey !== undefined
              ? deleteArmed.sortKey
              : effectiveStateSortOrder(job.state, groupA)
        return order !== 0
          ? order
          : sortKeyOf(b) - sortKeyOf(a) ||
              b.state.createdAt.localeCompare(a.state.createdAt)
      }
      if (groupA === cwdGroup && groupB !== cwdGroup) return -1
      if (groupB === cwdGroup && groupA !== cwdGroup) return 1
      return groupA.localeCompare(groupB)
    })
  // The done group of the state view folds past its cap, unless expanded
  let foldAfter = Infinity
  if (isStateView && !expandedGroups.has('done')) {
    const done = sortedJobs.filter(job => groupOf.get(job.id) === 'done')
    if (done.length >= doneCap + DONE_FOLD_MIN_HIDDEN) {
      const finishedAt = (job: Job) =>
          effectiveStateSortOrder(job.state, 'done'),
        capFinishedAt = finishedAt(done[doneCap - 1]!)
      let shown = doneCap
      while (
        shown < done.length &&
        capFinishedAt - finishedAt(done[shown]!) < DONE_FOLD_GRACE_MS
      )
        shown++
      // Not when the preselected or matched job would be hidden
      if (
        done.length - shown >= DONE_FOLD_MIN_HIDDEN &&
        Math.max(
          done.findIndex(job => job.id === initialJobId),
          done.findIndex(job => job.id === matchedJobId),
        ) < shown
      )
        foldAfter = shown
    }
  }
  let rows: Row[] = [],
    doneCount = 0
  for (let i = 0; i < sortedJobs.length; i++) {
    const job = sortedJobs[i]!,
      group = groupOf.get(job.id)!,
      origin = spawnOrigin(job.state)
    if (i === 0 || group !== groupOf.get(sortedJobs[i - 1]!.id)) {
      const headerOrigin =
        isStateView || group === 'pinned' || group === cwdGroup
          ? homeDir
          : origin
      rows.push({ kind: 'header', origin: headerOrigin, group })
    }
    if (group === 'done' && doneCount++ >= foldAfter) continue
    rows.push({ kind: 'job', job, origin, group })
  }
  const hiddenCount = doneCount > foldAfter ? doneCount - foldAfter : 0
  if (hiddenCount > 0) {
    rows.push({
      kind: 'fold',
      origin: homeDir,
      group: 'done',
      hidden: hiddenCount,
    })
    if (!foldShownRef.current) {
      foldShownRef.current = true
      logEvent('tengu_fleetview_fold_shown', {
        done_count: doneCount,
        hidden_count: hiddenCount,
        k: doneCap,
        terminal_rows: terminalRows,
      })
    }
  }
  const groupCounts = new Map<string, number>()
  for (const job of sortedJobs) {
    const group = groupOf.get(job.id)!
    groupCounts.set(group, (groupCounts.get(group) ?? 0) + 1)
  }
  if (collapsedGroups.size > 0) {
    rows = rows.filter(
      row => row.kind === 'header' || !collapsedGroups.has(row.group),
    )
  }

  function rowIndexOf(id: string): number {
    return rows.findIndex(row => row.kind === 'job' && row.job.id === id)
  }
  const defaultIndex =
      rows[1]?.kind === 'job' && rows[1].origin === cwd ? 1 : 0,
    hasManyGroups =
      new Set(
        rows.filter(row => row.kind === 'header').map(row => row.group),
      ).size > 1,
    rowsRef = useRef(rows)
  rowsRef.current = rows
  const focusedRow = rows[focusIndex],
    focusedJob = focusedRow?.kind === 'job' ? focusedRow.job : undefined
  focusedJobRef.current = focusedJob
  const isTitleDisabled = useMemo(
    () => isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_TERMINAL_TITLE),
    [],
  )
  useTerminalTitle(
    isTitleDisabled
      ? null
      : fleetTitle(
          count(
            cwdJobs,
            job => deriveBand(job.state, statusOf(job.state)) === 'blocked',
          ),
        ),
  )
  const focusKey = followIdRef.current ?? focusedJob?.id ?? focusedRow?.group
  useEffect(() => {
    // Keep the confirmation while it is for the followed job
    if (
      deleteArmedRef.current !== null &&
      deleteArmedRef.current.id === followIdRef.current
    ) {
      return
    }
    armDelete(null)
  }, [focusKey])
  const focusedChildRows = useMemo(
      () =>
        focusedJob?.state.children
          ? buildChildRows(focusedJob.state.children, prStatuses)
          : [],
      [focusedJob, prStatuses],
    ),
    focusedOrigin = focusedRow?.origin ?? homeDir,
    focusedGroup = focusedRow?.group ?? cwdGroup
  useEffect(() => {
    setFocusedDir(prev => (prev === focusedOrigin ? prev : focusedOrigin))
  }, [focusedOrigin])
  useLayoutEffect(() => {
    if (followGroupRef.current) {
      const index = rows.findIndex(
        row => row.kind === 'header' && row.group === followGroupRef.current,
      )
      if (index >= 0 && index !== focusIndex) setFocusIndex(index)
      if (index < 0) followGroupRef.current = null
      return
    }
    if (!followIdRef.current) return
    const index = rowIndexOf(followIdRef.current)
    if (index < 0) {
      followIdRef.current = null
      return
    }
    if (index !== focusIndex) {
      logForDebugging(
        `[FV-poll] follow re-pin moved focus: was=${focusIndex} now=${index} followId=${followIdRef.current}`,
      )
      setFocusIndex(index)
    }
  })
  const widths = columnWidths(
    sortedJobs,
    job =>
      loopJobIds.has(job.id)
        ? loopKicks.get(job.state.sessionId)?.nextAt
        : null,
    initialJobId,
  )
  // Drop optimistic rows once the daemon lists the jobs
  useEffect(() => {
    if (dispatchingJobs.length === 0 || !jobs) return
    const listed = dispatchingJobs.filter(pending =>
      jobs.some(job => job.id === pending.id),
    )
    if (listed.length === 0) return
    const ids = new Set(listed.map(pending => pending.id))
    for (const pending of listed) {
      const sessionId = pending.state.sessionId
      startingRef.current.add(sessionId)
      clock.setTimeout(() => startingRef.current.delete(sessionId), 30000)
    }
    setDispatchingJobs(prev => prev.filter(job => !ids.has(job.id)))
    if (followIdRef.current && ids.has(followIdRef.current)) {
      const index = rowsRef.current.findIndex(
        row => row.kind === 'job' && row.job.id === followIdRef.current,
      )
      if (index >= 0) setFocusIndex(index)
    }
  }, [dispatchingJobs, jobs])
  const isFirstQueryRef = useRef(true),
    prFocusRef = useRef<string | null>(null),
    isFilterQuery = parsed === null
  useEffect(() => {
    if (isFirstQueryRef.current) {
      isFirstQueryRef.current = false
      return
    }
    if (skipQueryResetRef.current) {
      skipQueryResetRef.current = false
      return
    }
    setError(null)
    setHint(null)
    if (!isFilterQuery) {
      if (prFocusRef.current) {
        if (followIdRef.current === prFocusRef.current) {
          followIdRef.current = null
          setFocusIndex(defaultIndex)
        }
        prFocusRef.current = null
      }
      return
    }
    followGroupRef.current = null
    if (matchedJobId) {
      prFocusRef.current = matchedJobId
      followIdRef.current = matchedJobId
      const index = rowIndexOf(matchedJobId)
      if (index >= 0) setFocusIndex(index)
      return
    }
    prFocusRef.current = null
    followIdRef.current = null
    setFocusIndex(defaultIndex)
  }, [query])
  useEffect(() => {
    setFocusIndex(index => clamp(index, 0, Math.max(0, rows.length - 1)))
  }, [rows.length])
  // The job focused when dispatch mode began, to go back to after it. The
  // selection itself moves to the target header only for an `@repo` mention or
  // from another header
  const dispatchJobIdRef = useRef<string | null>(null)
  useEffect(() => {
    if (matchedJobId) {
      dispatchJobIdRef.current = null
      return
    }
    if (!isDispatchMode) {
      const saved = dispatchJobIdRef.current
      dispatchJobIdRef.current = null
      if (saved) {
        followGroupRef.current = null
        followIdRef.current = saved
        const index = rowsRef.current.findIndex(
          row => row.kind === 'job' && row.job.id === saved,
        )
        if (index >= 0) setFocusIndex(index)
      }
      return
    }
    const row = rowsRef.current[focusIndex]
    if (row?.kind === 'job' && dispatchJobIdRef.current === null) {
      dispatchJobIdRef.current = row.job.id
    }
    const headerIndex = (matches: (header: Row) => boolean) =>
      rowsRef.current.findIndex(
        other => other.kind === 'header' && matches(other),
      )
    let index = -1,
      group: string | null = null
    if (isStateView) group = 'working'
    else if (mentionedDir) {
      index = headerIndex(
        header => header.origin === mentionedDir && header.group !== 'pinned',
      )
      if (index >= 0) group = rowsRef.current[index]!.group
    } else if (row?.kind === 'job') {
      if (row.group === 'pinned') {
        const header = rowsRef.current.find(
          other =>
            other.kind === 'header' &&
            other.origin === row.origin &&
            other.group !== 'pinned',
        )
        group = header?.group ?? null
      } else group = row.group
    } else if (row?.kind === 'header') {
      if (row.group !== 'pinned') {
        group = row.group
        index = focusIndex
      }
    }
    if (index < 0) return
    followIdRef.current = null
    followGroupRef.current = group
    if (index !== focusIndex) setFocusIndex(index)
  }, [isDispatchMode, isStateView, mentionedDir])
  // The group header to mark in dispatch mode
  const markedGroup = (() => {
    if (!isDispatchMode || matchedJobId) return null
    if (isStateView) return 'working'
    if (mentionedDir) {
      const header = rows.find(
        row =>
          row.kind === 'header' &&
          row.origin === mentionedDir &&
          row.group !== 'pinned',
      )
      return header?.group ?? null
    }
    const current = rows[focusIndex]
    if (current?.kind === 'job') {
      if (current.group === 'pinned') {
        const header = rows.find(
          row =>
            row.kind === 'header' &&
            row.origin === current.origin &&
            row.group !== 'pinned',
        )
        return header?.group ?? null
      }
      return current.group
    }
    if (current?.kind === 'header') {
      return current.group === 'pinned' ? null : current.group
    }
    return null
  })()
  const shouldClosePeek =
    isPeeking &&
    (sortedJobs.length === 0 ||
      (focusedRow !== undefined && focusedRow.kind !== 'job') ||
      (focusedRow === undefined &&
        (followIdRef.current === null ||
          rowIndexOf(followIdRef.current) < 0)))
  useEffect(() => {
    if (shouldClosePeek) setIsPeeking(false)
  }, [shouldClosePeek])
  useLayoutEffect(() => {
    // Not for a row focused by hovering it
    if (!focusedRowRef.current || focusIndex === hoverIndex) return
    const row = rowsRef.current[focusIndex]
    const offset = row?.kind === 'header' && focusIndex > 0 ? -1 : 0
    scrollRef.current?.scrollToElement(focusedRowRef.current, offset)
  }, [focusIndex, hoverIndex])
  // Focus the preselected job once it is listed (given two job lists)
  const initialFocusRef = useRef(0)
  useEffect(() => {
    if (initialFocusRef.current >= 2 || jobs === null) return
    initialFocusRef.current++
    // Focus the default row and keep following its job or group
    const focusDefault = () => {
      setFocusIndex(defaultIndex)
      const row = rowsRef.current[defaultIndex]
      if (row?.kind === 'job') {
        followIdRef.current = row.job.id
        followGroupRef.current = null
      } else if (row?.kind === 'header') {
        followIdRef.current = null
        followGroupRef.current = row.group
      }
    }
    if (!initialJobId) {
      initialFocusRef.current = 2
      focusDefault()
      return
    }
    const index = rowsRef.current.findIndex(
      row => row.kind === 'job' && row.job.id === initialJobId,
    )
    if (index >= 0) {
      initialFocusRef.current = 2
      setFocusIndex(index)
      followIdRef.current = initialJobId
    } else if (initialFocusRef.current >= 2) {
      focusDefault()
    }
  }, [jobs, initialJobId, defaultIndex])
  // ctrl+x stops a running job and arms delete; again within 2s deletes
  const runRowAction = (
      key: RowAction['key'],
      job: Job | undefined,
      isGroupAction = false,
    ) => {
      if (!job) return
      if (job.state.backend === 'peer') {
        setError(
          "Can't stop or delete — this session is running in another terminal",
        )
        return
      }
      const band = deriveBand(job.state),
        action = actions.find(a => a.key === key && a.bands.includes(band))
      if (!action) return
      const report = (label: string, err: unknown) => {
        logError(err)
        setError(`Couldn't ${label} — ${errorMessage(err)}`)
      }
      if (
        key === 'x' &&
        !isGroupAction &&
        deleteArmedRef.current?.id !== job.id
      ) {
        // The first press stops the worker, finished job or not
        const stop = actions.find(a => a.label === 'stop')
        armDelete(
          job.id,
          action.label === 'stop',
          groupOf.get(job.id),
          effectiveStateSortOrder(job.state, groupOf.get(job.id)!),
        )
        if (stop) {
          void Promise.resolve(stop.run(job)).catch(err => {
            armDelete(null)
            report(stop.label, err)
          })
        }
        return
      }
      armDelete(null)
      const chosen =
        key === 'x'
          ? (actions.find(a => a.label === 'delete') ?? action)
          : action
      void Promise.resolve(chosen.run(job)).then(
        note => {
          if (note) setError(note)
        },
        err => report(chosen.label, err),
      )
    },
    openJob = (job: Job | undefined) => {
      if (!job || attachingId !== null) return
      if (dispatchingJobs.some(pending => pending.id === job.id)) return
      if (job.state.backend === 'peer') {
        setError(
          "Can't attach — this session is running in another terminal",
        )
        logFeatureOk('fleet_view_open')
        return
      }
      setAttachingId(job.id)
      setError(null)
      const knownAlive =
        Date.now() - statusesTsRef.current < 1500 &&
        statusesRef.current.get(
          job.state.resumeSessionId ?? job.state.sessionId,
        ) !== undefined
          ? true
          : undefined
      attachingIdRef.current = job.id
      void respawnOrError(job.id, {
        knownState: job.state,
        knownAlive,
      }).then(respawned => {
        // Ctrl+C gave up waiting
        if (attachingIdRef.current !== job.id) return
        setAttachingId(null)
        if (respawned.ok || respawned.alive) {
          onAction({
            type: 'open',
            job,
            query: parsedRef.current === null ? undefined : queryRef.current,
            collapsed: [...collapsedGroupsRef.current],
            groupMode: groupModeRef.current,
            jobs: jobsRef.current,
            loopKicks: loopKicksRef.current,
            statuses: statusesRef.current,
            statusesTs: statusesTsRef.current,
            prStatuses: prStatusesRef.current,
            respawnResult: respawned,
          })
        } else {
          logFeatureBad('fleet_view_open', 'respawn_failed')
          setError(respawned.error)
        }
      })
    },
    moveIndex = (index: number, delta: number) => {
      const length = rows.length
      if (length === 0) return 0
      // In dispatch mode the target is fixed by the view or the mention
      if (isDispatchMode && (isStateView || mentionedDir)) return index
      // Dispatch mode moves between unpinned headers; with the peek panel
      // open, group headers are skipped
      const skip = isDispatchMode
        ? (row: Row | undefined) =>
            row?.kind !== 'header' || row.group === 'pinned'
        : isPeeking
          ? (row: Row | undefined) => row?.kind !== 'job'
          : null
      let next = (index + delta + length) % length
      if (skip) {
        while (next !== index && skip(rows[next])) {
          next = (next + delta + length) % length
        }
      }
      return next
    },
    pendingOrderRef = useRef(new Map<string, number>()),
    pendingStateOrderRef = useRef(new Map<string, number>()),
    orderTimerRef = useRef<(() => void) | null>(null),
    // Holds on the reordered rows until their order is written
    pendingReleasesRef = useRef<(() => void)[]>([]),
    flushOrder = useCallback(() => {
      const entries = Array.from(pendingOrderRef.current),
        stateEntries = Array.from(pendingStateOrderRef.current)
      pendingOrderRef.current.clear()
      pendingStateOrderRef.current.clear()
      if (entries.length === 0 && stateEntries.length === 0) {
        return Promise.resolve()
      }
      return withJobOrderLock(() =>
        Promise.all([
          ...entries.map(([id, order]) => writeJobOrder(getJobDir(id), order)),
          ...stateEntries.map(([id, order]) =>
            writeJobStateOrder(getJobDir(id), order),
          ),
        ]),
      )
        .then(() => {
          logFeatureOk('fleet_view_reorder_job')
        })
        .catch(err => {
          logError(err)
          setError(`Couldn't save order — ${errorMessage(err)}`)
          logFeatureBad('fleet_view_reorder_job', 'write_sort_order_failed')
        })
    }, [])
  useEffect(
    () => () => {
      orderTimerRef.current?.()
      void flushOrder()
    },
    [flushOrder],
  )
  const reorder = (delta: number) => {
      const current = rows[focusIndex],
        target = rows[focusIndex + delta]
      if (
        current?.kind !== 'job' ||
        target?.kind !== 'job' ||
        current.group !== target.group
      ) {
        return
      }
      const first = current.job,
        second = target.job
      if (
        dispatchingJobs.some(
          pending => pending.id === first.id || pending.id === second.id,
        )
      ) {
        return
      }
      if (first.state.backend === 'peer' || second.state.backend === 'peer') {
        return
      }
      setError(null)
      // State groups keep an order of their own
      const byStateOrder = isStateView && current.group !== 'pinned',
        orderOf = byStateOrder
          ? (state: JobState) => effectiveStateSortOrder(state, current.group)
          : effectiveSortOrder,
        firstOrder = orderOf(first.state),
        secondOrder = orderOf(second.state),
        orders = new Map<string, number>()
      if (firstOrder === secondOrder) {
        // Equal orders: number the whole group, then swap
        const pendingIds = new Set(dispatchingJobs.map(pending => pending.id))
        let position = 0
        for (const row of rows) {
          if (
            row.kind === 'job' &&
            row.group === current.group &&
            !pendingIds.has(row.job.id)
          ) {
            orders.set(row.job.id, position++)
          }
        }
        const firstPosition = orders.get(first.id)!
        orders.set(first.id, orders.get(second.id)!)
        orders.set(second.id, firstPosition)
      } else {
        orders.set(first.id, secondOrder)
        orders.set(second.id, firstOrder)
      }
      followIdRef.current = first.id
      appliedSeqRef.current = ++refreshSeqRef.current
      const orderKey = byStateOrder ? 'stateSortOrder' : 'sortOrder'
      setJobs(prev =>
        prev
          ? sortJobs(
              prev.map(job => {
                const order = orders.get(job.id)
                return order === undefined
                  ? job
                  : { ...job, state: { ...job.state, [orderKey]: order } }
              }),
            )
          : prev,
      )
      const pendingRef = byStateOrder ? pendingStateOrderRef : pendingOrderRef
      for (const [id, order] of orders) {
        pendingRef.current.set(id, order)
        pendingReleasesRef.current.push(holdRow(id))
      }
      orderTimerRef.current?.()
      orderTimerRef.current = clock.setTimeout(() => {
        orderTimerRef.current = null
        appliedSeqRef.current = ++refreshSeqRef.current
        const held = pendingReleasesRef.current
        pendingReleasesRef.current = []
        void flushOrder().finally(() => {
          for (const release of held) release()
          void refresh()
        })
      }, 100)
    },
    onKeyDown = (e: KeyboardEvent) => {
      // Any other key calls off the delayed peek toggle
      if (e.key !== ' ' && peekTimerRef.current) {
        peekTimerRef.current()
        peekTimerRef.current = null
      }
      const consume = () => {
        e.preventDefault()
        e.stopImmediatePropagation()
      }
      if (renamingId !== null) {
        consume()
        if (e.ctrl && e.key === 'c') {
          cancelRename()
          return
        }
        if (e.key === 'up' || e.key === 'down') return
        handleRenameKeyDown(e)
        return
      }
      // While a job is being opened only Ctrl+C acts: it stops waiting
      if (attachingId !== null) {
        consume()
        if (e.ctrl && e.key === 'c') setAttachingId(null)
        return
      }
      if (e.ctrl && e.key === 'c') {
        consume()
        if (showShortcuts || showDetails) {
          setShowShortcuts(false)
          setShowDetails(false)
          return
        }
        if (queryRef.current) setQuery('')
        if (inputModeRef.current === 'bash') setInputMode('prompt')
        handleCtrlC()
        return
      }
      if (e.key === 'escape') {
        consume()
        if (isPeeking) setIsPeeking(false)
        else if (showShortcuts) setShowShortcuts(false)
        else if (showDetails) setShowDetails(false)
        else if (showAgentList) setShowAgentList(false)
        else if (queryRef.current) setQuery('')
        else if (inputModeRef.current === 'bash') setInputMode('prompt')
        else if (deleteArmedRef.current) armDelete(null)
        else exit()
        return
      }
      if (
        showShortcuts &&
        e.key !== '?' &&
        e.key !== 'up' &&
        e.key !== 'down' &&
        !(e.ctrl && (e.key === 'p' || e.key === 'n'))
      ) {
        setShowShortcuts(false)
      }
      if (
        e.shift &&
        (e.key === 'up' || e.key === 'down') &&
        suggestions.length === 0 &&
        !isPeeking
      ) {
        consume()
        reorder(e.key === 'up' ? -1 : 1)
        return
      }
      if (e.ctrl && e.key === 'r') {
        consume()
        if (
          !focusedJob ||
          dispatchingJobs.some(pending => pending.id === focusedJob.id)
        ) {
          return
        }
        if (focusedJob.state.backend === 'peer' && !focusedJob.state.sock) {
          return
        }
        renameSessionIdRef.current = focusedJob.state.sessionId
        renameSockRef.current =
          focusedJob.state.backend === 'peer'
            ? (focusedJob.state.sock ?? null)
            : null
        setRenameDraft(focusedJob.state.name ?? '')
        setRenamingId(focusedJob.id)
        return
      }
      if (e.ctrl && e.key === 's') {
        consume()
        followIdRef.current = focusedJob?.id ?? null
        followGroupRef.current = null
        armDelete(null)
        const mode =
          groupModeRef.current === 'directory' ? 'state' : 'directory'
        setGroupMode(mode)
        saveGlobalConfig(config =>
          config.fleetViewGroupMode === mode
            ? config
            : { ...config, fleetViewGroupMode: mode },
        )
        return
      }
      if (e.ctrl && e.key === 'g' && !isPeeking) {
        consume()
        const edited = editPromptInEditor(queryRef.current)
        if (edited.content !== null && edited.content !== queryRef.current) {
          setQuery(edited.content)
        }
        if (edited.error) setError(edited.error)
        return
      }
      if (e.ctrl && e.key === 't') {
        consume()
        if (
          !focusedJob ||
          dispatchingJobs.some(pending => pending.id === focusedJob.id)
        ) {
          return
        }
        if (focusedJob.state.backend === 'peer') {
          setError("Can't pin a session that's running in another terminal")
          logFeatureOk('fleet_view_pin_toggle')
          return
        }
        const id = focusedJob.id,
          pinned = !focusedJob.state.pinned
        followIdRef.current = id
        // Unfold the pinned group when pinning
        if (pinned) {
          setCollapsedGroups(prev => {
            if (!prev.has('pinned')) return prev
            const next = new Set(prev)
            next.delete('pinned')
            return next
          })
        }
        appliedSeqRef.current = ++refreshSeqRef.current
        setJobs(
          prev =>
            prev?.map(job =>
              job.id === id
                ? { ...job, state: { ...job.state, pinned } }
                : job,
            ) ?? prev,
        )
        const release = holdRow(id)
        void setJobPinned(id, pinned)
          .then(() => {
            logFeatureOk('fleet_view_pin_toggle')
          })
          .catch(err => {
            logError(err)
            setError(
              `Couldn't ${pinned ? 'pin' : 'unpin'} — ${errorMessage(err)}`,
            )
            logFeatureBad('fleet_view_pin_toggle', 'pin_write_failed')
            void refresh()
          })
          .finally(release)
        return
      }
      if (e.key === 'up' || (e.ctrl && e.key === 'p')) {
        consume()
        if (suggestions.length > 0) {
          setHoveredSuggestionId(null)
          setSelectedSuggestion(index => Math.max(0, index - 1))
          return
        }
        if (e.key === 'up' && !isPeeking && queryRef.current.includes('\n')) {
          handleKeyDown(e)
          return
        }
        setError(null)
        setHoverIndex(null)
        setFocusIndex(index => {
          const next = moveIndex(index, -1),
            row = rows[next]
          if (row?.kind === 'job') {
            followIdRef.current = row.job.id
            followGroupRef.current = null
          } else if (row?.kind === 'header') {
            followIdRef.current = null
            followGroupRef.current = row.group
          } else {
            followIdRef.current = null
            followGroupRef.current = null
          }
          return next
        })
        return
      }
      if (e.key === 'down' || (e.ctrl && e.key === 'n')) {
        consume()
        if (suggestions.length > 0) {
          setHoveredSuggestionId(null)
          setSelectedSuggestion(index =>
            Math.min(suggestions.length - 1, index + 1),
          )
          return
        }
        if (
          e.key === 'down' &&
          !isPeeking &&
          queryRef.current.includes('\n')
        ) {
          handleKeyDown(e)
          return
        }
        setError(null)
        setHoverIndex(null)
        setFocusIndex(index => {
          const next = moveIndex(index, 1),
            row = rows[next]
          if (row?.kind === 'job') {
            followIdRef.current = row.job.id
            followGroupRef.current = null
          } else if (row?.kind === 'header') {
            followIdRef.current = null
            followGroupRef.current = row.group
          } else {
            followIdRef.current = null
            followGroupRef.current = null
          }
          return next
        })
        return
      }
      if (isPeeking && e.ctrl && e.key === 'x') {
        consume()
        if (
          focusedJob &&
          dispatchingJobs.some(pending => pending.id === focusedJob.id)
        ) {
          return
        }
        runRowAction('x', focusedJob)
        return
      }
      if (isPeeking) return
      if (e.key === 'tab') {
        consume()
        if (
          !queryRef.current &&
          inputModeRef.current === 'prompt' &&
          agents.length > 0
        ) {
          setShowAgentList(shown => !shown)
        } else if (suggestions.length > 0) {
          acceptSuggestion(currentSuggestion())
        }
        return
      }
      if (
        e.key === 'right' &&
        !e.shift &&
        !queryRef.current &&
        inputModeRef.current === 'prompt' &&
        !isPeeking
      ) {
        consume()
        openJob(focusedJob)
        return
      }
      // meta/super+N opens the Nth job of the focused directory
      if ((e.meta || e.superKey) && e.key >= '1' && e.key <= '9') {
        consume()
        let remaining = Number(e.key)
        const row = rows.find(
          r =>
            r.kind === 'job' &&
            r.origin === focusedOrigin &&
            --remaining === 0,
        )
        if (row?.kind === 'job') openJob(row.job)
        return
      }
      if (e.key === 'return') {
        if (
          !e.shift &&
          (e.meta || queryRef.current[cursorOffset - 1] === '\\')
        ) {
          handleKeyDown(e)
          return
        }
        consume()
        const command =
            inputModeRef.current === 'bash'
              ? '!'
              : queryRef.current.trim().toLowerCase(),
          clearPrompt = () => {
            skipQueryResetRef.current = true
            setQuery('')
            void saveDraft(canonicalCwd, {
              q: '',
              collapsed: [...collapsedGroupsRef.current],
            })
          }
        if (
          command === '/exit' ||
          command === '/quit' ||
          EXIT_COMMAND_ALIASES.includes(command)
        ) {
          clearPrompt()
          exit()
          return
        }
        if (suggestions.length > 0) {
          acceptSuggestion(currentSuggestion())
          setShowAgentList(false)
          return
        }
        const text = queryRef.current,
          isBash = inputModeRef.current === 'bash',
          dispatch =
            text === query && !isBash
              ? parsed
              : parseDispatch(
                  isBash ? `!${text}` : text,
                  agents,
                  mentionRepos,
                  routines,
                )
        if (dispatch?.intent || dispatch?.routine || dispatch?.matched) {
          const intent = expandPastedTextRefs(
            dispatch.intent,
            pastedContentsRef.current,
          )
          // A named agent or routine may run without a description
          if (
            !dispatch.routine &&
            !dispatch.matched &&
            intent.trim().length < MIN_DISPATCH_LENGTH
          ) {
            setError(null)
            setHint('Too short — describe the task')
            return
          }
          const attachAfter = e.shift,
            dispatchCwd = dispatch.cwd ?? focusedDir,
            spare = getSpareSession()
          // A prompt with a pasted image is dispatched to a new session
          const hasImage = Object.values(pastedContentsRef.current).some(
            content => content.type === 'image',
          )
          const isShort =
              !hasImage &&
              intent.length <= PASTE_THRESHOLD &&
              !intent.includes('\n'),
            useSpare =
              !!spare &&
              spare.ready &&
              !dispatch.matched &&
              !dispatch.routine &&
              dispatchCwd === spare.cwd &&
              isShort,
            sessionId = useSpare ? spare.sessionId : randomUUID(),
            short = sessionId.slice(0, 8)
          followIdRef.current = short
          skipQueryResetRef.current = true
          const agentName =
              dispatch.matched && !dispatch.exec
                ? dispatch.template.name
                : null,
            pasted = pastedContentsRef.current,
            execCommand = dispatch.exec
              ? expandPastedTextRefs(dispatch.exec, pasted)
              : undefined
          let optimistic: Job = {
              id: short,
              state: createJobRecord({
                template: (execCommand
                  ? { name: 'exec', description: '' }
                  : dispatch.routine
                    ? { name: dispatch.routine, description: '' }
                    : dispatch.template) as FleetViewAgent,
                intent: execCommand ?? intent,
                sessionId,
                cwd: dispatchCwd,
                originCwd: dispatchCwd,
              }),
              activity: 'flowing',
            }
          setDispatchingJobs(prev => [...prev, optimistic])
          const draft = text,
            savedMode = inputModeRef.current,
            savedJobId = dispatchJobIdRef.current,
            savedGroup = followGroupRef.current
          dispatchJobIdRef.current = null
          followGroupRef.current = null
          setQuery('')
          setInputMode('prompt')
          void saveDraft(canonicalCwd, {
            q: '',
            collapsed: [...collapsedGroupsRef.current],
          })
          pastedContentsRef.current = {}
          const fail = (message: string) => {
            setDispatchingJobs(prev => {
              const others = prev.filter(job => job.id !== short)
              if (!queryRef.current && others.length === 0) {
                // Put the prompt back
                skipQueryResetRef.current = true
                pastedContentsRef.current = pasted
                dispatchJobIdRef.current = savedJobId
                followGroupRef.current = savedGroup
                setInputMode(savedMode)
                setQuery(draft)
                setShowShortcuts(false)
              }
              return others
            })
            setError(message)
          }
          void (
            execCommand
              ? dispatchExecJob(execCommand, sessionId, dispatchCwd)
              : useSpare
                ? claimSpareSession(intent)
                : replaceImageRefsWithPaths(intent, pasted, short).then(
                    prompt =>
                      dispatchFleetViewJob(
                        dispatch.template,
                        prompt,
                        sessionId,
                        dispatchCwd,
                        dispatch.routine,
                        dispatchDefaults,
                      ),
                  )
          ).then(
            result => {
              if (useSpare) {
                void prewarmSpareSession(homeDir, false, dispatchDefaults)
              }
              if (!result.ok) return fail(result.error)
              markAgentsFleetUsed()
              // A claim that fell back to a new session runs under another id
              if (useSpare && result.jobId !== short) {
                followIdRef.current = result.jobId
                optimistic = {
                  ...optimistic,
                  id: result.jobId,
                  state: {
                    ...optimistic.state,
                    sessionId: result.sessionId,
                  },
                }
                setDispatchingJobs(prev =>
                  prev.map(job => (job.id === short ? optimistic : job)),
                )
              }
              if (useSpare) {
                const claimedSessionId = result.sessionId
                replyingRef.current.add(claimedSessionId)
                clock.setTimeout(
                  () => replyingRef.current.delete(claimedSessionId),
                  30000,
                )
              }
              if (agentName) {
                let changed = false
                saveGlobalConfig(config => {
                  const now = Date.now(),
                    lastUsed = config.agentLastUsed?.[agentName]
                  if (lastUsed !== undefined && now - lastUsed < 60000) {
                    return config
                  }
                  changed = true
                  return {
                    ...config,
                    agentLastUsed: {
                      ...(config.agentLastUsed ?? {}),
                      [agentName]: now,
                    },
                  }
                })
                if (changed) bumpSortNonce()
              }
              if (attachAfter) {
                setAttachingId(optimistic.id)
                onAction({
                  type: 'open',
                  job: optimistic,
                  collapsed: [...collapsedGroupsRef.current],
                  groupMode,
                  jobs: jobsRef.current,
                  loopKicks: loopKicksRef.current,
                  statuses: statusesRef.current,
                  statusesTs: statusesTsRef.current,
                  prStatuses: prStatusesRef.current,
                  freshDispatch: true,
                })
              } else {
                void refresh()
                if (!useSpare) {
                  stateWatcherRef.current?.()
                  stateWatcherRef.current = watchJobState(
                    short,
                    () => void refresh(),
                  )
                }
              }
            },
            (err: unknown) => {
              if (useSpare) {
                void prewarmSpareSession(homeDir, false, dispatchDefaults)
              }
              fail(errorMessage(err))
            },
          )
        } else if (!dispatch?.cwd && dispatch?.exec === undefined) {
          if (focusedRow?.kind === 'fold') {
            followGroupRef.current = null
            followIdRef.current = null
            setExpandedGroups(prev => new Set(prev).add(focusedRow.group))
            logEvent('tengu_fleetview_fold_expand', {
              hidden_count: focusedRow.hidden,
              ms_since_mount: Date.now() - mountedAtRef.current,
            })
          } else if (focusedRow?.kind === 'header') {
            followGroupRef.current = focusedRow.group
            followIdRef.current = null
            toggleGroup(focusedRow.group)
          } else {
            openJob(focusedJob)
          }
        }
        return
      }
      if (e.ctrl && e.key === 'x') {
        consume()
        if (suggestions.length > 0) return
        if (
          !isDispatchMode &&
          focusedRow?.kind === 'header' &&
          focusedGroupJobs.length > 0
        ) {
          followGroupRef.current = focusedRow.group
          followIdRef.current = null
          if (deleteArmedRef.current?.id !== focusedRow.group) {
            armDelete(focusedRow.group)
            return
          }
          armDelete(null)
          for (const job of focusedGroupJobs) {
            if (dispatchingJobs.some(pending => pending.id === job.id)) continue
            runRowAction('x', job, true)
          }
          return
        }
        if (
          focusedJob &&
          dispatchingJobs.some(pending => pending.id === focusedJob.id)
        ) {
          return
        }
        runRowAction('x', focusedJob)
        return
      }
      // Reads the modifier and the key and acts on neither
      e.ctrl && e.key
      if (
        e.key === '?' &&
        queryRef.current === '' &&
        inputModeRef.current === 'prompt'
      ) {
        consume()
        setShowShortcuts(shown => !shown)
        logEvent('tengu_bg_agent_action', {
          action:
            'help_toggled' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        })
        return
      }
      // Behind the exec gate, `!` on an empty prompt enters shell mode
      if (
        isBgExecEnabled() &&
        isInputModeCharacter(e.key) &&
        !queryRef.current &&
        inputModeRef.current === 'prompt'
      ) {
        consume()
        setInputMode('bash')
        return
      }
      // Backspace on an empty prompt leaves shell mode
      if (
        e.name === 'backspace' &&
        !queryRef.current &&
        inputModeRef.current === 'bash'
      ) {
        consume()
        setInputMode('prompt')
        return
      }
      handleKeyDown(e)
    },
    // Long text is folded into a reference; a pasted image becomes one
    { handleKeyDown: handleBoardKeyDown, handlePaste: handleBoardPaste } =
      usePasteHandler({
        handleKeyDown: onKeyDown,
        onPaste: pasted => {
          const text = pasted.replace(/\r\n|\r/g, '\n'),
            lines = getPastedTextRefNumLines(text)
          if (text.length > PASTE_THRESHOLD || lines > 2) {
            const id = nextPasteIdRef.current++
            pastedContentsRef.current[id] = { id, type: 'text', content: text }
            handlePaste(new PasteEvent(formatPastedTextRef(id, lines)))
            return
          }
          handlePaste(new PasteEvent(text))
        },
        onImagePaste: (content, mediaType, filename, dimensions, sourcePath) => {
          const id = nextPasteIdRef.current++
          pastedContentsRef.current[id] = {
            id,
            type: 'image',
            content,
            mediaType: mediaType ?? 'image/png',
            filename,
            dimensions,
            sourcePath,
          }
          handlePaste(new PasteEvent(formatImageRef(id)))
        },
      }),
    onPaste = (e: PasteEvent) => {
      if (renamingId !== null) {
        handleRenamePaste(e)
        return
      }
      if (showShortcuts) setShowShortcuts(false)
      handleBoardPaste(e)
    }

  if (jobs === null) {
    return (
      <Box
        tabIndex={0}
        autoFocus
        onKeyDown={handleKeyDown}
        onPaste={onPaste}
      />
    )
  }
  const suggestionList =
      suggestions.length > 0 ? (
        <Box paddingLeft={2} marginBottom={1}>
          <PromptInputFooterSuggestions
            suggestions={suggestions.map(suggestion => ({
              id: `${suggestion.kind}:${suggestion.name}`,
              displayText:
                suggestion.kind === 'skill'
                  ? `/${suggestion.name}`
                  : `@${suggestion.name}`,
              description: `${SUGGESTION_KIND_LABELS[suggestion.kind]} · ${suggestion.description}`,
            }))}
            selectedSuggestion={Math.min(
              selectedSuggestion,
              suggestions.length - 1,
            )}
            maxColumnWidth={35}
            noPad
            hoveredId={hoveredSuggestionId}
            onHoverChange={setHoveredSuggestionId}
            onSelect={index => {
              const suggestion = suggestions[index]
              if (suggestion) {
                acceptSuggestion(suggestion)
                setShowAgentList(false)
              }
            }}
          />
        </Box>
      ) : null,
    // Whether the session this view was opened from has a row
    hasCurrentSessionRow = sortedJobs.some(job => job.id === initialJobId),
    emptyState = (
      <Box flexDirection="column" gap={1}>
        <Text dimColor>
          {hasCurrentSessionRow
            ? `Press ${figures.arrowRight} to return to your session anytime. Type a task below to dispatch a session alongside it. Sessions keep running even after you close the terminal${enteredViaLeftArrow ? ' — run `claude agents` to manage them' : ''}.`
            : 'Type a task below to start a background session. It keeps running even after you close this terminal.'}
        </Text>
        <Text dimColor>
          {'Try: paste a PR or issue URL · "investigate why test/auth.test.ts is flaky" · "address the review comments on #1234"'}
        </Text>
      </Box>
    ),
    waitingForPrompt = !canDispatch && parsed?.cwd !== undefined,
    mentionNames = new Set([
      ...templateNames,
      ...routines.map(routine => routine.name.toLowerCase()),
      ...repoNames.map(name => name.toLowerCase()),
    ]),
    mentions = isShellPrompt ? [] : mentionRanges(query, mentionNames),
    highlights: [number, number][] = isShellPrompt
      ? []
      : parsed?.matched && firstWord === parsed.template.name.toLowerCase()
        ? [[0, firstWord.length], ...mentions]
        : isSlashQuery
          ? [[0, firstWord.length], ...mentions]
          : [...filterPrefixRanges(query), ...mentions],
    isFocusedPending =
      !!focusedJob &&
      dispatchingJobs.some(pending => pending.id === focusedJob.id),
    runningCount = count(candidateJobs, job => {
      const bucket = stateBucket(
        job,
        prStatusesRef.current,
        statusOf(job.state),
      )
      return bucket === 'blocked' || bucket === 'working'
    }),
    enterAction = canDispatch
      ? 'create'
      : focusedJob && needsRespawn(focusedJob.state)
        ? 'resume'
        : 'open',
    focusedGroupJobs =
      focusedRow?.kind === 'header'
        ? sortedJobs.filter(job => groupOf.get(job.id) === focusedRow.group)
        : [],
    { version, cwd: displayCwd } = getLogoDisplayData(),
    modelName = renderModelSetting(
      dispatchDefaults?.model ?? getMainLoopModel(),
    )
  // The header names the directory a dispatch would start in, when it is
  // another one
  const isElsewhere =
    !!displayCwd && targetDir !== cwd && targetDir !== canonicalCwd
  const cwdLabel = truncatePath(
    isElsewhere ? shortenHomePath(targetDir) : displayCwd,
    Math.max(columns - 11 - (modelName ? stringWidth(modelName) + 3 : 0), 10),
  )

  return (
    <Box
      ref={rootRef}
      flexDirection="column"
      flexGrow={1}
      tabIndex={0}
      autoFocus
      onKeyDownCapture={handleVoiceKeyDown}
      onKeyDown={handleBoardKeyDown}
      onPaste={onPaste}
      onWheel={(e: WheelEvent) => {
        if (isPeeking) return
        e.preventDefault()
        scrollRef.current?.scrollBy(e.deltaY > 0 ? 3 : -3)
      }}
    >
      <ScrollBox
        ref={scrollRef}
        flexGrow={1}
        flexDirection="column"
        paddingTop={1}
        stickyScroll
      >
        <Box gap={2} marginBottom={1}>
          {columns >= 70 && <Clawd />}
          <Box flexDirection="column">
            <Text>
              <Text bold>Claude Code</Text>{' '}
              <Text dimColor>v{version}</Text>
            </Text>
            <Text dimColor>
              {[modelName, cwdLabel].filter(Boolean).join(' · ')}
            </Text>
            <Text dimColor>
              <Byline>
                {`${count(cwdJobs, job => deriveBand(job.state, statusOf(job.state)) === 'blocked')} awaiting input`}
                {`${count(cwdJobs, job => deriveBand(job.state, statusOf(job.state)) === 'active')} working`}
                {`${count(cwdJobs, job => deriveBand(job.state, statusOf(job.state)) === 'completed')} completed`}
              </Byline>
            </Text>
          </Box>
        </Box>
        {rows.map((row, i) => {
          const isFocused = i === focusIndex,
            // In dispatch mode the target header is marked, not the selection
            isMarked =
              row.kind === 'header'
                ? isDispatchMode
                  ? row.group === markedGroup
                  : isFocused
                : !isDispatchMode && isFocused,
            background =
              !isDispatchMode && isFocused && i !== hoverIndex
                ? 'userMessageBackground'
                : undefined,
            onHover = () => {
              if (i === focusIndex || (isPeeking && row.kind !== 'job')) {
                return
              }
              if (row.kind === 'job') {
                followIdRef.current = row.job.id
                followGroupRef.current = null
              } else if (row.kind === 'header') {
                followIdRef.current = null
                followGroupRef.current = row.group
              } else {
                followIdRef.current = null
                followGroupRef.current = null
              }
              setError(null)
              setHoverIndex(i)
              setFocusIndex(i)
            }
          if (row.kind === 'header') {
            const isCurrent =
                !isDispatchMode &&
                hasManyGroups &&
                row.group === focusedGroup,
              jobCount = groupCounts.get(row.group) ?? 0,
              isCollapsed = collapsedGroups.has(row.group)
            return (
              <Box
                key={`h:${row.group}`}
                ref={isFocused ? focusedRowRef : undefined}
                marginTop={i > 0 ? 1 : 0}
                backgroundColor={background}
                onMouseEnter={query || isPeeking ? undefined : onHover}
                onClick={() => {
                  onHover()
                  followGroupRef.current = row.group
                  followIdRef.current = null
                  toggleGroup(row.group)
                }}
              >
                <Text bold={isCurrent || isMarked} dimColor={!isMarked}>
                  {row.group === 'pinned'
                    ? 'Pinned'
                    : isStateView
                      ? STATE_VIEW_LABELS[row.group]
                      : truncatePath(
                          repoGroupLabel(row.group),
                          Math.max(columns - 10, 10),
                        )}
                  {isCollapsed && (
                    <>
                      {' '}
                      <Text dimColor>{jobCount}</Text>
                    </>
                  )}
                </Text>
              </Box>
            )
          }
          if (row.kind === 'fold') {
            return (
              <Box
                key={`f:${row.group}`}
                ref={isFocused ? focusedRowRef : undefined}
                paddingLeft={rowPadding}
                backgroundColor={background}
                onMouseEnter={query || isPeeking ? undefined : onHover}
                onClick={() => {
                  onHover()
                  setExpandedGroups(prev => new Set(prev).add(row.group))
                  logEvent('tengu_fleetview_fold_expand', {
                    hidden_count: row.hidden,
                    ms_since_mount: Date.now() - mountedAtRef.current,
                    via_click: true,
                  })
                }}
              >
                <Text dimColor={!isMarked}>… {row.hidden} more</Text>
              </Box>
            )
          }
          const job = row.job
          return (
            <Box
              key={job.id}
              ref={isFocused ? focusedRowRef : undefined}
              width="100%"
              paddingLeft={rowPadding}
              backgroundColor={background}
              onMouseEnter={query || isPeeking ? undefined : onHover}
              onClick={(e: ClickEvent) => {
                if (e.hyperlinkUrl) return e.allowDefault()
                onHover()
                openJob(job)
              }}
            >
              <JobRow
                job={job}
                isFocused={isFocused}
                isOrigin={job.id === initialJobId}
                logTail={logTails[job.id]}
                cols={widths}
                status={statusOf(job.state)}
                loopKickCount={
                  loopJobIds.has(job.id)
                    ? loopKicks.get(job.state.sessionId)?.count
                    : undefined
                }
                age={formatJobAge(
                  job,
                  loopJobIds.has(job.id)
                    ? loopKicks.get(job.state.sessionId)?.nextAt
                    : undefined,
                )}
                childRows={
                  job.state.children
                    ? buildChildRows(job.state.children, prStatuses)
                    : []
                }
                renaming={
                  renamingId === job.id
                    ? { draft: renameDraft, cursor: renameCursor }
                    : undefined
                }
                deleteArmed={
                  deleteArmed &&
                  (deleteArmed.id === job.id || deleteArmed.id === row.group)
                    ? { justKilled: deleteArmed.justKilled }
                    : undefined
                }
                attaching={attachingId === job.id}
              />
            </Box>
          )
        })}
        {sortedJobs.every(job => job.id === initialJobId) && !query && (
          <Box paddingLeft={2} marginTop={1}>
            {emptyState}
          </Box>
        )}
        {sortedJobs.length === 0 && !!query && !parsed && (
          <Box paddingLeft={2}>
            <Text dimColor>no sessions match</Text>
          </Box>
        )}
      </ScrollBox>
      <Box flexShrink={0} flexDirection="column" marginTop={1}>
        {/* Notifications show on the line above the prompt */}
        <Box
          position="absolute"
          marginTop={-1}
          height={1}
          width="100%"
          paddingLeft={2}
          paddingRight={1}
          flexDirection="column"
          alignItems="flex-end"
          justifyContent="flex-end"
          overflow="hidden"
        >
          <CurrentNotification />
        </Box>
        {suggestionList}
        <Box
          flexDirection="column"
          borderStyle="round"
          borderLeft={false}
          borderRight={false}
          borderColor={isShellPrompt ? 'bashBorder' : undefined}
          borderDimColor={!isShellPrompt}
        >
          <SearchBox
            query={query}
            cursorOffset={cursorOffset}
            onCursorOffsetChange={setCursorOffset}
            placeholder={
              isShellPrompt ||
              (voiceEnabled && (voiceState !== 'idle' || voiceWarmingUp))
                ? ''
                : 'start a task in the background'
            }
            prefix={
              inputMode === 'bash' ? '!' : parsed ? figures.pointer : undefined
            }
            prefixDim={!canDispatch && !isShellPrompt}
            prefixColor={isShellPrompt ? 'bashBorder' : undefined}
            highlights={highlights}
            dimRange={
              voice.interimRange
                ? [voice.interimRange.start, voice.interimRange.end]
                : undefined
            }
            cursorChar={showVoiceCursor ? <VoiceCursorChar /> : undefined}
            isFocused={!isPeeking && renamingId === null}
            isTerminalFocused={isTerminalFocused}
            width="100%"
            borderless
          />
        </Box>
      </Box>
      {showShortcuts && !isPeeking ? (
        <ShortcutsPanel
          focusedPinned={focusedJob?.state.pinned ?? false}
          canReorder={
            !!focusedJob &&
            (!isStateView || (focusedJob.state.pinned ?? false))
          }
          canRename={
            !!focusedJob &&
            !isFocusedPending &&
            !(focusedJob.state.backend === 'peer' && !focusedJob.state.sock)
          }
          canPin={!!focusedJob && !isFocusedPending}
          canMention={
            agents.length + routines.length + Object.keys(mentionRepos).length >
            0
          }
          altOpenCount={Math.min(
            9,
            count(rows, r => r.kind === 'job' && r.origin === focusedOrigin),
          )}
        />
      ) : showDetails && !isPeeking ? (
        <JobDetails job={focusedJob} />
      ) : (
        <Box flexShrink={0} paddingLeft={2} height={1}>
          {isExitPending ? (
            <Text dimColor>
              Press Ctrl-C again to exit
              {runningCount > 0 &&
                ` · ${runningCount} ${plural(runningCount, 'agent')} will keep running`}
            </Text>
          ) : renamingId !== null ? (
            <Text dimColor>
              <Byline>
                <KeyboardShortcutHint
                  chord="enter"
                  action="save"
                  format={{ keyCase: 'lower' }}
                />
                <KeyboardShortcutHint
                  chord="escape"
                  action="cancel"
                  format={{ keyCase: 'lower' }}
                />
              </Byline>
            </Text>
          ) : deleteArmed ? (
            <Text dimColor>
              <KeyboardShortcutHint chord="ctrl+x" action="confirm" />
            </Text>
          ) : error ? (
            <Text color="error" wrap="truncate-end">
              {error}
            </Text>
          ) : voiceEnabled && voiceWarmingUp ? (
            <VoiceWarmupHint />
          ) : voiceEnabled && voiceState !== 'idle' ? (
            <VoiceIndicator voiceState={voiceState} />
          ) : hint ? (
            <Text dimColor>{hint}</Text>
          ) : !isPeeking && suggestions.length === 0 ? (
            <Text dimColor>
              <Byline>
                {dispatchDefaults && (
                  <FleetDispatchDefaultsByline defaults={dispatchDefaults} />
                )}
                {((focusedJob && !isFocusedPending) || canDispatch) &&
                  !waitingForPrompt &&
                  !isShellPrompt && (
                    <KeyboardShortcutHint
                      chord="enter"
                      action={enterAction}
                      format={{ keyCase: 'lower' }}
                    />
                  )}
                {focusedRow?.kind === 'header' && query === '' && (
                  <KeyboardShortcutHint
                    chord="enter"
                    action={
                      collapsedGroups.has(focusedRow.group)
                        ? 'expand'
                        : 'collapse'
                    }
                    format={{ keyCase: 'lower' }}
                  />
                )}
                {focusedRow?.kind === 'fold' && query === '' && (
                  <KeyboardShortcutHint
                    chord="enter"
                    action="show all"
                    format={{ keyCase: 'lower' }}
                  />
                )}
                {focusedJob && query === '' && !isShellPrompt && columns >= 55 && (
                  <KeyboardShortcutHint
                    chord=" "
                    action="reply"
                    format={{ keyCase: 'lower' }}
                  />
                )}
                {voiceEnabled &&
                query === '' &&
                !isShellPrompt &&
                columns >= 55 ? (
                  <Text>hold space to speak</Text>
                ) : null}
                {columns >= 80 &&
                  (focusedJob && !isFocusedPending && query === '' ? (
                    <KeyboardShortcutHint chord="ctrl+x" action="delete" />
                  ) : !isDispatchMode && focusedGroupJobs.length > 0 ? (
                    <KeyboardShortcutHint chord="ctrl+x" action="delete all" />
                  ) : null)}
                {isShellPrompt ? (
                  <Text color="bashBorder">! for shell mode</Text>
                ) : query !== '' ? (
                  <KeyboardShortcutHint
                    chord="escape"
                    action="clear"
                    format={{ keyCase: 'lower' }}
                  />
                ) : (
                  <Text>? for shortcuts</Text>
                )}
              </Byline>
            </Text>
          ) : null}
        </Box>
      )}
      <AutoUpdaterWrapper
        isUpdating={isUpdating}
        onChangeIsUpdating={setIsUpdating}
        showSuccessMessage
        verbose={false}
      />
      {isPeeking && focusedJob && (
        <Box
          position="absolute"
          bottom={0}
          left={0}
          right={0}
          flexDirection="column"
          opaque
        >
          <PeekPanel
            key={focusedJob.id}
            job={focusedJob}
            renaming={renamingId !== null}
            replyDrafts={replyDraftsRef.current}
            replyError={
              replyError?.id === focusedJob.id ? replyError.error : null
            }
            onReplyError={error =>
              setReplyError(error ? { id: focusedJob.id, error } : null)
            }
            status={statusOf(focusedJob.state)}
            isPending={isFocusedPending}
            deleteArmed={
              deleteArmed?.id === focusedJob.id
                ? { justKilled: deleteArmed.justKilled }
                : undefined
            }
            onBack={() => setIsPeeking(false)}
            onAttach={() => {
              setIsPeeking(false)
              openJob(focusedJob)
            }}
            childRows={focusedChildRows}
            onReply={async message => {
              const release = holdRow(focusedJob.id),
                sessionId =
                  focusedJob.state.resumeSessionId ??
                  focusedJob.state.sessionId
              replyingRef.current.add(sessionId)
              clock.setTimeout(
                () => replyingRef.current.delete(sessionId),
                30000,
              )
              setJobs(prev => {
                if (!prev?.some(job => job.id === focusedJob.id)) return prev
                return prev.map(job => {
                  if (job.id !== focusedJob.id) return job
                  const state = withPendingReply(job.state, message)
                  return { ...job, state, activity: deriveActivity(state) }
                })
              })
              let failure: Awaited<ReturnType<typeof replyToJob>>
              let respawnFailed = false
              try {
                failure = await replyToJob(
                  focusedJob.id,
                  message,
                  focusedJob.state,
                )
                if (
                  failure === JOB_NOT_RUNNING_MESSAGE &&
                  getModeFromInput(message) === 'prompt'
                ) {
                  const respawned = await respawnOrError(focusedJob.id, {
                    knownState: focusedJob.state,
                    initialPrompt: message,
                  })
                  respawnFailed = !respawned.ok
                  failure = respawned.ok ? null : respawned.error
                }
                if (failure) replyingRef.current.delete(sessionId)
              } finally {
                release()
              }
              if (failure === null) {
                logFeatureOk('fleet_view_reply')
                markAgentsFleetUsed()
                replyFailedAtRef.current.delete(sessionId)
              } else if (failure === JOB_IN_OTHER_TERMINAL_MESSAGE) {
                logFeatureOk('fleet_view_reply')
                replyFailedAtRef.current.delete(sessionId)
              } else {
                if (respawnFailed) {
                  logForDebugging(
                    `[fleetview] peek-reply respawn failed: ${failure}`,
                  )
                }
                const failedAt = replyFailedAtRef.current.get(sessionId),
                  now = Date.now()
                if (
                  failedAt !== undefined &&
                  now - failedAt < REPLY_RETRY_WINDOW_MS
                ) {
                  logFeatureSad('fleet_view_reply', 'retry_of_recent_failure')
                } else if (failure === JOB_NOT_RUNNING_MESSAGE) {
                  logFeatureSad('fleet_view_reply', 'not_running_no_respawn')
                } else if (respawnFailed) {
                  logFeatureBad('fleet_view_reply', 'respawn_failed')
                } else if (isSupervisorUnreachableMessage(failure)) {
                  logFeatureSad('fleet_view_reply', 'daemon_restarting')
                } else logFeatureBad('fleet_view_reply', 'send_failed')
                replyFailedAtRef.current.set(sessionId, now)
              }
              void refresh()
              return failure
            }}
            isTerminalFocused={isTerminalFocused}
          />
        </Box>
      )}
    </Box>
  )
}

/** The level cursor shown in the prompt while recording. */
function VoiceCursorChar(): React.ReactNode {
  const [, cursor] = useVoiceCursor()
  return cursor ? (
    <Text color={cursor.hex as `#${string}`}>{cursor.char}</Text>
  ) : null
}

/** The `?` panel. */
function ShortcutsPanel({
  focusedPinned,
  canReorder,
  canRename,
  canPin,
  canMention,
  altOpenCount,
}: {
  focusedPinned: boolean
  canReorder: boolean
  canRename: boolean
  canPin: boolean
  /** Whether there is anything to `@`-mention. */
  canMention: boolean
  /** How many jobs of the focused directory alt+digit can open. */
  altOpenCount: number
}): React.ReactNode {
  const shortcuts: string[] = []
  if (canReorder) {
    shortcuts.push(`shift+${figures.arrowUp + figures.arrowDown} to reorder`)
  }
  if (canRename) shortcuts.push('ctrl+r to rename')
  shortcuts.push('ctrl+s to switch views')
  if (canMention) shortcuts.push('@ to mention')
  if (canPin) {
    shortcuts.push(`ctrl+t to ${focusedPinned ? 'unpin' : 'pin to top'}`)
  }
  if (altOpenCount > 0) {
    shortcuts.push(
      `alt+1${altOpenCount > 1 ? `-${altOpenCount}` : ''} to open`,
    )
  }
  shortcuts.push('esc to quit')
  shortcuts.push('? to close')
  const columns: string[][] = []
  for (let i = 0; i < shortcuts.length; i += 2) {
    columns.push(shortcuts.slice(i, i + 2))
  }
  return (
    <Box flexShrink={0} paddingX={2} flexDirection="row" gap={4}>
      {columns.map((column, i) => (
        <Box key={i} flexDirection="column">
          {column.map(line => (
            <Text key={line} dimColor>
              {line}
            </Text>
          ))}
        </Box>
      ))}
    </Box>
  )
}

/** Where a job lives and which version runs it. */
function JobDetails({ job }: { job: Job | undefined }): React.ReactNode {
  // The age of the last update is redrawn like the peek panel's
  const updatedAt = job ? Date.parse(job.state.updatedAt) : 0
  const [now, setNow] = useState(() => Date.now())
  useInterval(
    () => setNow(Date.now()),
    !job ? null : now - updatedAt < 60000 ? 1000 : 30000,
  )
  if (!job) {
    return (
      <Box flexShrink={0} paddingX={2}>
        <Text dimColor>no job focused</Text>
      </Box>
    )
  }
  const state = job.state
  const ageLabel = formatDuration(Math.max(0, now - updatedAt), {
    mostSignificantOnly: true,
  })
  return (
    <Box flexShrink={0} paddingX={2} flexDirection="row" gap={4}>
      <Box flexDirection="column">
        <Text>
          <Text dimColor>backend </Text>
          {state.backend}
        </Text>
        <Text>
          <Text dimColor>dir </Text>
          {getJobDir(job.id)}
        </Text>
        <Text>
          <Text dimColor>cwd </Text>
          {state.worktreePath ?? state.cwd}
        </Text>
      </Box>
      <Box flexDirection="column">
        {state.backend === 'daemon' ? (
          <Text>
            <Text dimColor>shell </Text>claude attach {job.id}
          </Text>
        ) : null}
        <Text>
          <Text dimColor>session </Text>
          {state.sessionId}
        </Text>
        <Text>
          <Text dimColor>version </Text>
          {state.cliVersion === undefined ? (
            <Text dimColor>—</Text>
          ) : state.cliVersion === MACRO.VERSION ? (
            state.cliVersion
          ) : (
            <>
              <Text color="warning">{state.cliVersion}</Text>
              <Text dimColor> · current {MACRO.VERSION}</Text>
            </>
          )}
        </Text>
        <Text>
          <Text dimColor>updated </Text>
          {ageLabel} ago
        </Text>
      </Box>
    </Box>
  )
}

/** The alternate screen when the view runs fullscreen. */
function FullscreenGate({
  children,
}: {
  children: React.ReactNode
}): React.ReactNode {
  if (isFleetViewFullscreen()) {
    return (
      <AlternateScreen mouseTracking={isMouseTrackingEnabled()}>
        {children}
      </AlternateScreen>
    )
  }
  return children
}

/**
 * Run the view: render it, attach to the chosen job (respawning it first when
 * needed) and render it again with the previous filter, until it is closed.
 */
export async function mountFleetView(
  root: Root,
  options?: {
    cwdFilter?: string
    dispatchExtraArgs?: string[]
    dispatchDefaults?: DispatchDefaults
  },
): Promise<void> {
  setDispatchExtraArgs(options?.dispatchExtraArgs ?? [])
  logEvent('tengu_bg_agent_action', {
    action:
      'list_open' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
  // What is typed before the first frame is held back for the view. A Ctrl+C
  // byte read here is turned into SIGINT
  const heldInput: Buffer[] = []
  function holdInput(): void {
    let chunk: Buffer | string | null
    while ((chunk = process.stdin.read()) !== null) {
      if (
        (typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk).includes(
          3,
        )
      ) {
        process.emit('SIGINT')
        return
      }
      heldInput.push(chunk as Buffer)
    }
  }
  process.stdin.on('readable', holdInput)
  const cwdFilter = options?.cwdFilter
      ? await canonicalizePath(resolvePath(options.cwdFilter))
      : undefined,
    dispatchDefaults = normalizeDispatchDefaults(options?.dispatchDefaults)
  registerCleanup(discardSpareSession)
  registerCleanup(holdDaemonLease('claude agents'))
  let currentRoot = root,
    selectedId = process.env.CLAUDE_AGENTS_SELECT
  const enteredViaLeftArrow = !!selectedId
  delete process.env.CLAUDE_AGENTS_SELECT
  // The draft left by the last run in this directory
  const draft = await readDraft(await canonicalizePath(getCwd()))
  let query = draft?.q || undefined,
    collapsed = draft?.collapsed
  void sweepExpiredDrafts()
  let error: string | undefined,
    groupMode: GroupMode | undefined,
    appState: AppState | undefined
  process.stdin.off('readable', holdInput)
  while (heldInput.length) process.stdin.unshift(heldInput.pop())
  for (;;) {
    const action = await new Promise<FleetAction>(resolve => {
        currentRoot.render(
          <FullscreenGate>
            <AppStateProvider
              // Notifications from before the attach are not shown again
              initialState={
                appState && {
                  ...appState,
                  notifications: { current: null, queue: [] },
                }
              }
              onChangeAppState={({ newState }) => {
                appState = newState
              }}
            >
              <NotificationsProvider>
                <KeybindingSetup>
                  <FleetView
                    onAction={resolve}
                    initialJobId={selectedId}
                    enteredViaLeftArrow={enteredViaLeftArrow}
                    initialQuery={query}
                    initialCollapsed={collapsed}
                    initialError={error}
                    initialGroupMode={groupMode}
                    cwdFilter={cwdFilter}
                    dispatchDefaults={dispatchDefaults}
                  />
                </KeybindingSetup>
              </NotificationsProvider>
            </AppStateProvider>
          </FullscreenGate>,
        )
      }),
      fullscreen = isFleetViewFullscreen()
    // The attach client takes the alt screen over as it is
    if (fullscreen && action.type === 'open') {
      instances.get(process.stdout)?.handoffAltScreen()
    }
    // Windows: unmounting then leaves raw mode on, for the attach
    if (getPlatform() === 'windows' && action.type === 'open') {
      instances.get(process.stdout)?.handoffRawMode()
    }
    if (!fullscreen) currentRoot.render(null)
    currentRoot.unmount()
    error = undefined
    if (action.type === 'done') break
    // Windows: back to raw mode, with stdin referenced, before the attach
    if (getPlatform() === 'windows' && process.stdin.isTTY) {
      safeSetRawMode(process.stdin, true)
      process.stdin.ref()
    }
    // Leave the alternate screen if the process dies while attached
    const removeExitHandler = fullscreen
      ? onExit(
          () => void process.stdout.write(leaveAltScreenSequence()),
        )
      : () => {}
    selectedId = action.job.id
    query = action.query
    collapsed = action.collapsed
    groupMode = action.groupMode
    lastJobs = action.jobs
    lastLoopKicks = action.loopKicks
    lastStatuses = action.statuses
    lastStatusesAt = action.statusesTs
    lastPrStatuses = action.prStatuses
    hasRemounted = true
    const startedAt = Date.now(),
      respawned =
        action.respawnResult ??
        (await respawnOrError(
          action.job.id,
          action.freshDispatch
            ? undefined
            : {
                knownState: action.job.state,
                knownAlive:
                  Date.now() - action.statusesTs < 1500 &&
                  action.statuses.get(
                    action.job.state.resumeSessionId ??
                      action.job.state.sessionId,
                  ) !== undefined
                    ? true
                    : undefined,
              },
        ))
    logForDebugging(
      `[FV-attach] respawnJob ${action.job.id}: ok=${respawned.ok} alive=${!respawned.ok && respawned.alive} err=${respawned.ok ? '' : respawned.error}`,
    )
    if (respawned.ok || respawned.alive) {
      logAgentAction('attach', action.job.state)
      process.stdout.write(
        osc(OSC.SET_TITLE_AND_ICON, jobLabel(action.job.state, true)),
      )
      const attachedAt = Date.now(),
        // A thrown error is shown in the list too
        attach = (id: string) =>
          attachToJob(id, { alreadyInAlt: fullscreen }).catch(
            (err): Awaited<ReturnType<typeof attachToJob>> => {
              logError(err)
              logFeatureBad('job_attach', 'threw')
              return {
                kind: 'error',
                msg: `Couldn't attach — ${errorMessage(err)}`,
              }
            },
          )
      let result = await attach(respawned.short ?? action.job.id),
        recovered = false
      // An exec job is not run again on its own
      if (
        result.kind === 'error' &&
        result.orphaned &&
        !isExecJob(action.job.state)
      ) {
        const forced = await respawnOrError(action.job.id, {
          force: true,
          knownState: action.job.state,
        })
        // A session that turns out to be running can be attached to as well
        if (forced.ok || forced.alive) {
          recovered = true
          result = await attach(forced.short ?? action.job.id)
        } else result = { kind: 'error', msg: forced.error }
      }
      if (result.kind === 'error' && !result.ended) {
        error = result.msg
        if (recovered && result.orphaned) {
          logFeatureSad('fleet_view_open', 'recovered_then_crashed')
        } else {
          logFeatureBad(
            'fleet_view_open',
            recovered ? 'orphan_recovery_failed' : 'attach_failed',
          )
        }
      } else {
        // A job that ended, or a detach with a reason, is reported in the list
        if (result.msg) error = result.msg
        logFeatureOk('fleet_view_open')
      }
      logAgentAction('detach', action.job.state, {
        attachDurationMs: Date.now() - attachedAt,
      })
      logForDebugging(
        `[FV-attach] attachJob returned after ${Date.now() - startedAt}ms — remounting list`,
      )
    } else {
      error = respawned.error
      logFeatureBad('fleet_view_open', 'respawn_failed')
    }
    // Opening is not an interaction the presence pulse should report
    resetInteractionBaseline()
    if (fullscreen) process.stdout.write(enterAltScreenSequence())
    currentRoot = await createRoot({ exitOnCtrlC: false })
    logForDebugging('[PERF:bg-remount-start]')
    removeExitHandler()
  }
}
