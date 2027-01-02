import { feature } from 'bun:bundle'
import * as React from 'react'
import { memo, useCallback, useEffect, useRef } from 'react'
import { logEvent } from 'src/services/analytics/index.js'
import { useAppState, useSetAppState } from 'src/state/appStoreContext.js'
import type { PermissionMode } from 'src/utils/permissions/PermissionMode.js'
import {
  getIsRemoteMode,
  getKairosActive,
  getMainThreadAgentType,
  getOriginalCwd,
  getSdkBetas,
  getSessionId,
} from '../bootstrap/state.js'
import { DEFAULT_OUTPUT_STYLE_NAME } from '../constants/outputStyles.js'
import { useNotifications } from '../context/notifications.js'
import {
  getTotalAPIDuration,
  getTotalCost,
  getTotalDuration,
  getTotalLinesAdded,
  getTotalLinesRemoved,
} from '../cost-tracker.js'
import { useMainLoopModel } from '../hooks/useMainLoopModel.js'
import { type ReadonlySettings, useSettings } from '../hooks/useSettings.js'
import { stringWidth } from '../ink/stringWidth.js'
import {
  Ansi,
  Box,
  Text,
  useDebouncedCallback,
  useInterval,
} from '../ink.js'
import { getRawUtilization } from '../services/claudeAiLimits.js'
import type { AppState } from '../state/AppStateStore.js'
import type { Message } from '../types/message.js'
import type { StatusLineCommandInput } from '../types/statusLine.js'
import type { VimMode } from '../types/textInputTypes.js'
import { checkHasTrustDialogAccepted } from '../utils/config.js'
import {
  calculateContextPercentages,
  getContextWindowForModel,
} from '../utils/context.js'
import { getCwd } from '../utils/cwd.js'
import { logForDebugging } from '../utils/debug.js'
import {
  type ParsedRepository,
  parseGitRemote,
} from '../utils/detectRepository.js'
import {
  type EffortValue,
  getDisplayedEffortLevel,
  modelSupportsEffort,
} from '../utils/effort.js'
import { isFullscreenEnvEnabled } from '../utils/fullscreen.js'
import { getGitWorktreeName, getRemoteUrl } from '../utils/git.js'
import {
  createBaseHookInput,
  executeStatusLineCommand,
} from '../utils/hooks.js'
import {
  getLastAssistantMessage,
  getMessagesAfterCompactBoundary,
} from '../utils/messages.js'
import {
  getRuntimeMainLoopModel,
  type ModelName,
  renderModelName,
} from '../utils/model/model.js'
import {
  getCurrentSessionAiTitle,
  getCurrentSessionTitle,
} from '../utils/sessionStorage.js'
import {
  doesMostRecentAssistantMessageExceed200k,
  getCurrentUsage,
} from '../utils/tokens.js'
import { getCurrentWorktreeSession } from '../utils/worktree.js'
import { isVimModeEnabled } from './PromptInput/utils.js'

type LogEventFn = typeof logEvent
type LogEventMetadata = Parameters<LogEventFn>[1]

/**
 * Logs an event once per arming of `pendingRef`: no-op unless the ref is true,
 * then clears it. Metadata is built lazily.
 */
function logEventOnce(
  pendingRef: React.RefObject<boolean>,
  eventName: string,
  getMetadata: () => LogEventMetadata,
  logFn: LogEventFn = logEvent,
): void {
  if (!pendingRef.current) return
  pendingRef.current = false
  logFn(eventName, getMetadata())
}

/**
 * Runs the status line command and hands the result to `onResult` unless the
 * run was aborted. The first non-empty result after `pendingResultLogRef` is
 * armed is logged as tengu_status_line_result. Errors are swallowed.
 */
async function runStatusLineCommand(options: {
  signal: AbortSignal
  executeCommand: () => Promise<string | undefined>
  getCommandLength: () => number | undefined
  pendingResultLogRef: React.RefObject<boolean>
  onResult: (text: string | undefined) => void
  logFn?: LogEventFn
}): Promise<void> {
  const {
    signal,
    executeCommand,
    getCommandLength,
    pendingResultLogRef,
    onResult,
    logFn = logEvent,
  } = options
  const commandLength = getCommandLength()
  try {
    const text = await executeCommand()
    if (signal.aborted) return
    onResult(text)
    if (text) {
      logEventOnce(
        pendingResultLogRef,
        'tengu_status_line_result',
        () => {
          const lines = text.split('\n')
          let visualWidth = 0
          for (const line of lines) {
            const width = stringWidth(line)
            if (width > visualWidth) visualWidth = width
          }
          return {
            char_length: text.length,
            visual_width: visualWidth,
            line_count: lines.length,
            command_length: commandLength,
          }
        },
        logFn,
      )
    }
  } catch {
    // Silently ignore errors in status line updates
  }
}

export function statusLineShouldDisplay(settings: ReadonlySettings): boolean {
  // Assistant mode: statusline fields (model, permission mode, cwd) reflect the
  // REPL/daemon process, not what the agent child is actually running. Hide it.
  if (feature('KAIROS') && getKairosActive()) return false
  return settings?.statusLine !== undefined
}

/** The `context_window` field: the tokens now in the context window. */
function buildContextWindow(
  currentUsage: ReturnType<typeof getCurrentUsage>,
  contextWindowSize: number,
) {
  const percentages = calculateContextPercentages(
    currentUsage,
    contextWindowSize,
  )
  return {
    total_input_tokens: currentUsage
      ? currentUsage.input_tokens +
        currentUsage.cache_creation_input_tokens +
        currentUsage.cache_read_input_tokens
      : 0,
    total_output_tokens: currentUsage?.output_tokens ?? 0,
    context_window_size: contextWindowSize,
    current_usage: currentUsage,
    used_percentage: percentages.used,
    remaining_percentage: percentages.remaining,
  }
}

function buildStatusLineCommandInput(
  permissionMode: PermissionMode,
  exceeds200kTokens: boolean,
  fastMode: boolean,
  settings: ReadonlySettings,
  messages: Message[],
  addedDirs: string[],
  mainLoopModel: ModelName,
  gitWorktree: string | null,
  repo: ParsedRepository | null,
  prStatus: AppState['prStatus'],
  vimMode: VimMode | undefined,
  cwd: string,
  effortValue: EffortValue | undefined,
  thinkingEnabled: boolean | undefined,
): StatusLineCommandInput {
  const agentType = getMainThreadAgentType()
  const worktreeSession = getCurrentWorktreeSession()
  const runtimeModel = getRuntimeMainLoopModel({
    permissionMode,
    mainLoopModel,
    exceeds200kTokens,
  })
  const outputStyleName = settings?.outputStyle || DEFAULT_OUTPUT_STYLE_NAME

  const currentUsage = getCurrentUsage(messages)
  const contextWindowSize = getContextWindowForModel(
    runtimeModel,
    getSdkBetas(),
  )

  const sessionId = getSessionId()
  const sessionName =
    getCurrentSessionTitle(sessionId) ?? getCurrentSessionAiTitle(sessionId)
  const rawUtil = getRawUtilization()
  const rateLimits: StatusLineCommandInput['rate_limits'] = {
    ...(rawUtil.five_hour && {
      five_hour: {
        used_percentage: rawUtil.five_hour.utilization * 100,
        resets_at: rawUtil.five_hour.resets_at,
      },
    }),
    ...(rawUtil.seven_day && {
      seven_day: {
        used_percentage: rawUtil.seven_day.utilization * 100,
        resets_at: rawUtil.seven_day.resets_at,
      },
    }),
  }
  return {
    ...createBaseHookInput(),
    cwd,
    ...(sessionName && { session_name: sessionName }),
    model: {
      id: runtimeModel,
      display_name: renderModelName(runtimeModel),
    },
    workspace: {
      current_dir: cwd,
      project_dir: getOriginalCwd(),
      added_dirs: addedDirs,
      ...(gitWorktree && { git_worktree: gitWorktree }),
      ...(repo && { repo }),
    },
    version: MACRO.VERSION,
    output_style: {
      name: outputStyleName,
    },
    cost: {
      total_cost_usd: getTotalCost(),
      total_duration_ms: getTotalDuration(),
      total_api_duration_ms: getTotalAPIDuration(),
      total_lines_added: getTotalLinesAdded(),
      total_lines_removed: getTotalLinesRemoved(),
    },
    context_window: buildContextWindow(currentUsage, contextWindowSize),
    exceeds_200k_tokens: exceeds200kTokens,
    fast_mode: fastMode,
    ...(modelSupportsEffort(runtimeModel) && {
      effort: {
        level: getDisplayedEffortLevel(runtimeModel, effortValue),
      },
    }),
    thinking: {
      enabled: thinkingEnabled !== false,
    },
    ...((rateLimits.five_hour || rateLimits.seven_day) && {
      rate_limits: rateLimits,
    }),
    ...(isVimModeEnabled() && {
      vim: {
        mode: vimMode ?? 'INSERT',
      },
    }),
    ...(agentType && {
      agent: {
        name: agentType,
      },
    }),
    ...(getIsRemoteMode() && {
      remote: {
        session_id: getSessionId(),
      },
    }),
    ...(prStatus && {
      pr: {
        number: prStatus.number,
        url: prStatus.url,
        ...(prStatus.reviewState && { review_state: prStatus.reviewState }),
      },
    }),
    ...(worktreeSession && {
      worktree: {
        name: worktreeSession.worktreeName,
        path: worktreeSession.worktreePath,
        branch: worktreeSession.worktreeBranch,
        original_cwd: worktreeSession.originalCwd,
        original_branch: worktreeSession.originalBranch,
      },
    }),
  }
}

type Props = {
  // messages stays behind a ref (read only in the debounced callback);
  // lastAssistantMessageId and tokenUsage are the actual re-render triggers.
  messagesRef: React.RefObject<Message[]>
  lastAssistantMessageId: string | null
  tokenUsage: number
  vimMode?: VimMode
}

export function getLastAssistantMessageId(messages: Message[]): string | null {
  return getLastAssistantMessage(messages)?.uuid ?? null
}

function StatusLineInner({
  messagesRef,
  lastAssistantMessageId,
  tokenUsage,
  vimMode,
}: Props): React.ReactNode {
  const abortControllerRef = useRef<AbortController | undefined>(undefined)
  const permissionMode = useAppState(s => s.toolPermissionContext.mode)
  const additionalWorkingDirectories = useAppState(
    s => s.toolPermissionContext.additionalWorkingDirectories,
  )
  const statusLineText = useAppState(s => s.statusLineText)
  const setAppState = useSetAppState()
  const settings = useSettings()
  const { addNotification } = useNotifications()
  // AppState-sourced model — same source as API requests
  // (anthropics/claude-code#37596).
  const mainLoopModel = useMainLoopModel()
  const fastMode = useAppState(s => s.fastMode ?? false)
  const effortValue = useAppState(s => s.effortValue)
  const thinkingEnabled = useAppState(s => s.thinkingEnabled)
  const prStatus = useAppState(s => s.prStatus)

  // Keep latest values in refs for stable callback access
  const settingsRef = useRef(settings)
  settingsRef.current = settings
  const vimModeRef = useRef(vimMode)
  vimModeRef.current = vimMode
  const permissionModeRef = useRef(permissionMode)
  permissionModeRef.current = permissionMode
  const addedDirsRef = useRef(additionalWorkingDirectories)
  addedDirsRef.current = additionalWorkingDirectories
  const mainLoopModelRef = useRef(mainLoopModel)
  mainLoopModelRef.current = mainLoopModel
  const fastModeRef = useRef(fastMode)
  fastModeRef.current = fastMode
  const effortValueRef = useRef(effortValue)
  effortValueRef.current = effortValue
  const thinkingEnabledRef = useRef(thinkingEnabled)
  thinkingEnabledRef.current = thinkingEnabled
  const prStatusRef = useRef(prStatus)
  prStatusRef.current = prStatus

  // Track previous state to detect changes and cache expensive calculations
  const previousStateRef = useRef<{
    messageId: string | null
    tokenUsage: number
    exceeds200kTokens: boolean
    permissionMode: PermissionMode
    vimMode: VimMode | undefined
    mainLoopModel: ModelName
    fastMode: boolean
    effortValue: EffortValue | undefined
    thinkingEnabled: boolean | undefined
    prStatus: AppState['prStatus']
  }>({
    messageId: null,
    tokenUsage,
    exceeds200kTokens: false,
    permissionMode,
    vimMode,
    mainLoopModel,
    fastMode,
    effortValue,
    thinkingEnabled,
    prStatus,
  })

  // True when the next invocation should log its result (first run or after settings reload)
  const logNextResultRef = useRef(true)
  // Armed until tengu_status_line_mount / tengu_status_line_result are logged;
  // re-armed when the statusLine command changes
  const pendingMountLogRef = useRef(true)
  const pendingResultLogRef = useRef(true)

  // Stable update function — reads latest values from refs
  const doUpdate = useCallback(async () => {
    // Cancel any in-flight requests
    abortControllerRef.current?.abort()

    const controller = new AbortController()
    abortControllerRef.current = controller

    // Usage from before a compaction no longer describes the context
    const msgs = getMessagesAfterCompactBoundary(messagesRef.current)

    const logResult = logNextResultRef.current
    logNextResultRef.current = false

    let exceeds200kTokens = previousStateRef.current.exceeds200kTokens

    // Only recalculate 200k check if messages changed
    const currentMessageId = getLastAssistantMessageId(msgs)
    if (currentMessageId !== previousStateRef.current.messageId) {
      exceeds200kTokens = doesMostRecentAssistantMessageExceed200k(msgs)
      previousStateRef.current.messageId = currentMessageId
      previousStateRef.current.exceeds200kTokens = exceeds200kTokens
    }

    // One cwd snapshot for the worktree name, cwd and workspace.current_dir
    const cwd = getCwd()
    const [gitWorktree, remoteUrl] = await Promise.all([
      getGitWorktreeName(cwd),
      getIsRemoteMode() ? Promise.resolve(null) : getRemoteUrl(),
    ])
    const repo = remoteUrl ? parseGitRemote(remoteUrl) : null
    await runStatusLineCommand({
      signal: controller.signal,
      executeCommand: () =>
        executeStatusLineCommand(
          buildStatusLineCommandInput(
            permissionModeRef.current,
            exceeds200kTokens,
            fastModeRef.current,
            settingsRef.current,
            msgs,
            Array.from(addedDirsRef.current.keys()),
            mainLoopModelRef.current,
            gitWorktree,
            repo,
            prStatusRef.current,
            vimModeRef.current,
            cwd,
            effortValueRef.current,
            thinkingEnabledRef.current,
          ),
          controller.signal,
          undefined,
          logResult,
        ),
      getCommandLength: () => settingsRef.current?.statusLine?.command.length,
      pendingResultLogRef,
      onResult: text => {
        setAppState(prev => {
          if (prev.statusLineText === text) return prev
          return { ...prev, statusLineText: text }
        })
      },
    })
  }, [messagesRef, setAppState])

  // Debounced update through the shared clock
  const scheduleUpdate = useDebouncedCallback(() => {
    void doUpdate()
  }, 300)

  // Only trigger update when assistant message, token usage, permission mode,
  // vim mode, model, fast mode, effort, thinking or PR status actually changes
  useEffect(() => {
    if (
      lastAssistantMessageId !== previousStateRef.current.messageId ||
      tokenUsage !== previousStateRef.current.tokenUsage ||
      permissionMode !== previousStateRef.current.permissionMode ||
      vimMode !== previousStateRef.current.vimMode ||
      mainLoopModel !== previousStateRef.current.mainLoopModel ||
      fastMode !== previousStateRef.current.fastMode ||
      effortValue !== previousStateRef.current.effortValue ||
      thinkingEnabled !== previousStateRef.current.thinkingEnabled ||
      prStatus !== previousStateRef.current.prStatus
    ) {
      // Don't update messageId here — let doUpdate handle it so
      // exceeds200kTokens is recalculated with the latest messages
      previousStateRef.current.tokenUsage = tokenUsage
      previousStateRef.current.permissionMode = permissionMode
      previousStateRef.current.vimMode = vimMode
      previousStateRef.current.mainLoopModel = mainLoopModel
      previousStateRef.current.fastMode = fastMode
      previousStateRef.current.effortValue = effortValue
      previousStateRef.current.thinkingEnabled = thinkingEnabled
      previousStateRef.current.prStatus = prStatus
      scheduleUpdate()
    }
  }, [
    lastAssistantMessageId,
    tokenUsage,
    permissionMode,
    vimMode,
    mainLoopModel,
    fastMode,
    effortValue,
    thinkingEnabled,
    prStatus,
    scheduleUpdate,
  ])

  // Re-run the command every refreshInterval seconds (statusLine.refreshInterval)
  const refreshInterval = settings?.statusLine?.refreshInterval
  useInterval(
    scheduleUpdate,
    refreshInterval !== undefined
      ? Math.max(1, refreshInterval) * 1000
      : null,
  )

  // When the statusLine command changes (hot reload), log the next result
  const statusLineCommand = settings?.statusLine?.command
  const isFirstSettingsRender = useRef(true)
  useEffect(() => {
    if (isFirstSettingsRender.current) {
      isFirstSettingsRender.current = false
      return
    }
    logNextResultRef.current = true
    pendingMountLogRef.current = true
    pendingResultLogRef.current = true
    void doUpdate()
  }, [statusLineCommand, doUpdate])

  // Log tengu_status_line_mount once whenever a statusLine is configured
  // (including mid-session, and again after the command changes)
  const statusLine = settings?.statusLine
  useEffect(() => {
    if (!statusLine) return
    logEventOnce(pendingMountLogRef, 'tengu_status_line_mount', () => ({
      command_length: statusLine.command.length,
      padding: statusLine.padding,
    }))
  }, [statusLine])

  // One-time checks when a statusLine first appears
  const hasCheckedStatusLineRef = useRef(false)
  useEffect(() => {
    if (hasCheckedStatusLineRef.current) return
    if (!statusLine) return
    hasCheckedStatusLineRef.current = true
    // Log if status line is configured but disabled by disableAllHooks
    if (settings?.disableAllHooks === true) {
      logForDebugging('Status line is configured but disableAllHooks is true', {
        level: 'warn',
      })
    }
    // executeStatusLineCommand (hooks.ts) returns undefined when trust is
    // blocked — statusLineText stays undefined forever, user sees nothing,
    // and tengu_status_line_mount above fires anyway so telemetry looks fine.
    if (!checkHasTrustDialogAccepted()) {
      addNotification({
        key: 'statusline-trust-blocked',
        text: 'statusline skipped · restart to fix',
        color: 'warning',
        priority: 'low',
      })
      logForDebugging(
        'Status line command skipped: workspace trust not accepted',
        { level: 'warn' },
      )
    }
  }, [statusLine, settings?.disableAllHooks, addNotification])

  // Initial update on mount + cleanup on unmount
  useEffect(() => {
    void doUpdate()

    return () => {
      abortControllerRef.current?.abort()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
    // biome-ignore lint/correctness/useExhaustiveDependencies: intentional
  }, []) // Only run once on mount, not when doUpdate changes

  // Get padding from settings or default to 0
  const paddingX = settings?.statusLine?.padding ?? 0

  // StatusLine must have stable height in fullscreen — the footer is
  // flexShrink:0 so a 0→1 row change when the command finishes steals
  // a row from ScrollBox and shifts content. Reserve the row while loading
  // (same trick as PromptInputFooterLeftSide).
  return (
    <Box paddingX={paddingX} gap={2}>
      {statusLineText ? (
        <StatusLineText text={statusLineText} />
      ) : isFullscreenEnvEnabled() ? (
        <Text> </Text>
      ) : null}
    </Box>
  )
}

/**
 * Status line output, one truncated line each: a single `<Text>` truncates the
 * whole output, so an over-wide line would take the following ones with it.
 */
function StatusLineText({ text }: { text: string }): React.ReactNode {
  const lines = splitStatusLines(text)
  if (lines.length === 1) {
    return (
      <Text dimColor wrap="truncate">
        <Ansi>{text}</Ansi>
      </Text>
    )
  }
  return (
    <Box flexDirection="column">
      {lines.map((line, i) => (
        <Text key={i} dimColor wrap="truncate">
          <Ansi>{line}</Ansi>
        </Text>
      ))}
    </Box>
  )
}

// SGR styles and OSC 8 hyperlink sequences
const SGR_OR_OSC8_RE = /\x1b\[[\d;]*m|\x1b\]8;[^\x07\x1b]*(?:\x07|\x1b\\)/g

/**
 * Split on newlines, carrying the styles and links of the earlier lines over to
 * each following one.
 */
function splitStatusLines(text: string): string[] {
  const lines = text.split('\n')
  if (lines.length === 1) return lines
  const styled = [lines[0]!]
  let carried = ''
  for (let i = 1; i < lines.length; i++) {
    carried += (lines[i - 1]!.match(SGR_OR_OSC8_RE) ?? []).join('')
    styled.push(carried + lines[i])
  }
  return styled
}

// Parent (PromptInputFooter) re-renders on every setMessages, but StatusLine's
// own props now only change when lastAssistantMessageId flips — memo keeps it
// from being dragged along (previously ~18 no-prop-change renders per session).
export const StatusLine = memo(StatusLineInner)
