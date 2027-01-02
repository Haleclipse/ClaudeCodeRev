// biome-ignore-all assist/source/organizeImports: ANT-ONLY import markers must not be reordered
import { feature } from 'bun:bundle'
// Dead code elimination: conditional import for COORDINATOR_MODE
/* eslint-disable @typescript-eslint/no-require-imports */
const coordinatorModule = feature('COORDINATOR_MODE')
  ? (require('../../coordinator/coordinatorMode.js') as typeof import('../../coordinator/coordinatorMode.js'))
  : undefined
/* eslint-enable @typescript-eslint/no-require-imports */
import { Box, Text, Link } from '../../ink.js'
import * as React from 'react'
import figures from 'figures'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { VimMode, PromptInputMode } from '../../types/textInputTypes.js'
import type { TerminalFocusState } from '../../ink/terminal-focus-state.js'
import type { ToolPermissionContext } from '../../Tool.js'
import type { PrReviewState } from '../../utils/ghPrStatus.js'
import { isVimModeEnabled } from './utils.js'
import { useShortcutDisplay } from '../../keybindings/useShortcutDisplay.js'
import {
  isDefaultMode,
  permissionModeSymbol,
  permissionModeTitle,
  getModeColor,
} from '../../utils/permissions/PermissionMode.js'
import { BackgroundTaskStatus } from '../tasks/BackgroundTaskStatus.js'
import { isBackgroundTask } from '../../tasks/types.js'
import { isPanelAgentTask } from '../../tasks/LocalAgentTask/LocalAgentTask.js'
import { getDisplayedAgentTasks } from '../CoordinatorAgentStatus.js'
import { count } from '../../utils/array.js'
import { shouldHideTasksFooter } from '../tasks/taskStatusUtils.js'
import { isAgentSwarmsEnabled } from '../../utils/agentSwarmsEnabled.js'
import { TeamStatus } from '../teams/TeamStatus.js'
import { isInProcessEnabled } from '../../utils/swarm/backends/registry.js'
import { useSubagentStatusLine } from '../../hooks/useSubagentStatusLine.js'
import {
  useAppState,
  useAppStateStore,
  useSetAppState,
} from 'src/state/appStoreContext.js'
import { getIsRemoteMode } from '../../bootstrap/state.js'
import { isBgSession } from '../../utils/concurrentSessions.js'
import { isFgLeftArrowAgentsAvailable } from '../../cli/fleetUsage.js'
import { LEFT_ARROW } from '../../constants/figures.js'
import HistorySearchInput from './HistorySearchInput.js'
import { useBgSessionPr } from '../../hooks/useBgSessionPr.js'
import { usePrStatus } from '../../hooks/usePrStatus.js'
import { useTerminalFocusState } from '../../ink/hooks/use-terminal-focus.js'
import { KeyboardShortcutHint } from '../design-system/KeyboardShortcutHint.js'
import { Byline } from '../design-system/Byline.js'
import { useTerminalSize } from '../../hooks/useTerminalSize.js'
import { useTasksV2 } from '../../hooks/useTasksV2.js'
import { VoiceWarmupHint } from './VoiceIndicator.js'
import { useVoiceEnabled } from '../../hooks/useVoiceEnabled.js'
import { useVoiceState } from '../../context/voice.js'
import { isFullscreenEnvEnabled } from '../../utils/fullscreen.js'
import { isXtermJs } from '../../ink/terminal.js'
import { useHasSelection, useSelection } from '../../ink/hooks/use-selection.js'
import { getGlobalConfig, saveGlobalConfig } from '../../utils/config.js'
import { getPlatform } from '../../utils/platform.js'
import { PrBadge } from '../PrBadge.js'
import { isAgentPanelEnabled } from '../../utils/agentPanelEnabled.js'

const MAX_VOICE_HINT_SHOWS = 3

type Props = {
  exitMessage: {
    show: boolean
    key?: string
    /** 'clear': pressing again submits /clear rather than exiting */
    action?: 'clear'
  }
  leftArrowPending: boolean
  vimMode: VimMode | undefined
  hideVimModeIndicator?: boolean
  mode: PromptInputMode
  toolPermissionContext: ToolPermissionContext
  suppressHint: boolean
  isInputEmpty: boolean
  isLoading: boolean
  showMemoryTypeSelector?: boolean
  tasksSelected: boolean
  teamsSelected: boolean
  tmuxSelected: boolean
  teammateFooterIndex?: number
  isPasting?: boolean
  showExpandPasteHint?: boolean
  isSearching: boolean
  historyQuery: string
  setHistoryQuery: (query: string) => void
  historyFailedMatch: boolean
  onOpenTasksDialog?: (taskId?: string) => void
}

export function PromptInputFooterLeftSide({
  exitMessage,
  leftArrowPending,
  vimMode,
  hideVimModeIndicator,
  mode,
  toolPermissionContext,
  suppressHint,
  isInputEmpty,
  isLoading,
  tasksSelected,
  teamsSelected,
  tmuxSelected,
  teammateFooterIndex,
  isPasting,
  showExpandPasteHint,
  isSearching,
  historyQuery,
  setHistoryQuery,
  historyFailedMatch,
  onOpenTasksDialog,
}: Props): React.ReactNode {
  useSubagentStatusLine()
  const focusState = useTerminalFocusState()
  const prStatusEnabled = isPrStatusEnabled(focusState)
  const prStatus = usePrStatus(
    isLoading,
    prStatusEnabled && !getIsRemoteMode(),
  )
  const bgSessionPr = useBgSessionPr()
  // Without a branch pull request, a background session shows the one its job
  // recorded
  const displayedPr =
    prStatusEnabled && prStatus.pr
      ? prStatus.pr
      : bgSessionPr
        ? {
            number: bgSessionPr.number,
            url: bgSessionPr.url,
            reviewState: undefined,
          }
        : null
  const prNeedsAuth = !displayedPr && prStatusEnabled && prStatus.needsAuth

  // The status line command is given the PR the footer shows
  const setAppState = useSetAppState()
  const prNumber = displayedPr?.number
  const prUrl = displayedPr?.url
  const prReviewState = displayedPr?.reviewState
  const queryResolved = prStatus.lastUpdated > 0
  useEffect(() => {
    setAppState(prev => {
      // Until the first lookup returns, a status already there is neither
      // cleared nor stripped of its review state
      if (!queryResolved && prev.prStatus !== null) {
        if (
          prNumber === undefined ||
          (prNumber === prev.prStatus.number &&
            prReviewState === undefined &&
            prev.prStatus.reviewState !== undefined)
        ) {
          return prev
        }
      }
      if (
        prev.prStatus?.number === prNumber &&
        prev.prStatus?.url === prUrl &&
        prev.prStatus?.reviewState === prReviewState
      ) {
        return prev
      }
      return {
        ...prev,
        prStatus:
          prNumber !== undefined && prUrl !== undefined
            ? { number: prNumber, url: prUrl, reviewState: prReviewState }
            : null,
      }
    })
  }, [prNumber, prUrl, prReviewState, queryResolved, setAppState])

  if (exitMessage.show) {
    // Exiting a background session detaches; it keeps running
    const pressAction =
      exitMessage.action === 'clear'
        ? '/clear'
        : isBgSession()
          ? 'detach (session keeps running)'
          : 'exit'
    return (
      <Text dimColor key="exit-message">
        Press {exitMessage.key} again to{' '}
        {pressAction}
      </Text>
    )
  }
  if (isPasting) {
    return (
      <Text dimColor key="pasting-message">
        Pasting…
      </Text>
    )
  }
  if (showExpandPasteHint && !isSearching) {
    return (
      <Text dimColor key="expand-paste-hint">
        paste again to expand
      </Text>
    )
  }

  const showVim =
    isVimModeEnabled() &&
    !hideVimModeIndicator &&
    vimMode !== 'NORMAL' &&
    !isSearching

  return (
    <Box justifyContent="flex-start" gap={1}>
      {isSearching && (
        <HistorySearchInput
          value={historyQuery}
          onChange={setHistoryQuery}
          historyFailedMatch={historyFailedMatch}
        />
      )}
      {showVim ? (
        <Text dimColor key="vim-indicator">
          -- {vimMode} --
        </Text>
      ) : null}
      <ModeIndicator
        mode={mode}
        toolPermissionContext={toolPermissionContext}
        showHint={!suppressHint && !showVim}
        isInputEmpty={isInputEmpty}
        isLoading={isLoading}
        leftArrowPending={leftArrowPending}
        tasksSelected={tasksSelected}
        teamsSelected={teamsSelected}
        teammateFooterIndex={teammateFooterIndex}
        tmuxSelected={tmuxSelected}
        onOpenTasksDialog={onOpenTasksDialog}
        displayedPr={displayedPr}
        prNeedsAuth={prNeedsAuth}
      />
    </Box>
  )
}

type ModeIndicatorProps = {
  mode: PromptInputMode
  toolPermissionContext: ToolPermissionContext
  showHint: boolean
  isInputEmpty: boolean
  isLoading: boolean
  /** A first left arrow press is waiting for the second */
  leftArrowPending: boolean
  tasksSelected: boolean
  teamsSelected: boolean
  tmuxSelected: boolean
  teammateFooterIndex?: number
  onOpenTasksDialog?: (taskId?: string) => void
  /** The pull request of the PR badge, if any */
  displayedPr: {
    number: number
    url: string
    reviewState?: PrReviewState
  } | null
  /** No PR to show for want of a token for the remote's host */
  prNeedsAuth: boolean
}

function ModeIndicator({
  mode,
  toolPermissionContext,
  showHint,
  isInputEmpty,
  isLoading,
  leftArrowPending,
  tasksSelected,
  teamsSelected,
  tmuxSelected,
  teammateFooterIndex,
  onOpenTasksDialog,
  displayedPr,
  prNeedsAuth,
}: ModeIndicatorProps): React.ReactNode {
  const { columns } = useTerminalSize()
  const modeCycleShortcut = useShortcutDisplay(
    'chat:cycleMode',
    'Chat',
    'shift+tab',
  )
  const tasks = useAppState(s => s.tasks)
  // subagentStatusLine decorations
  const taskDecorations = useAppState(s => s.taskDecorations)
  const teamContext = useAppState(s => s.teamContext)
  // A row is selected in the agent panel, which shows its own key hints
  const isPanelRowSelected = useAppState(
    s => s.footerSelection === 'tasks' && s.coordinatorTaskIndex >= 0,
  )
  // Any footer item is selected: the left arrow hints are hidden then
  const hasFooterSelection = useAppState(s => s.footerSelection !== null)
  // Set once in initialState (main.tsx --remote mode) and never mutated — lazy
  // init captures the immutable value without a subscription.
  const store = useAppStateStore()
  const [remoteSessionUrl] = useState(() => store.getState().remoteSessionUrl)
  const viewSelectionMode = useAppState(s => s.viewSelectionMode)
  const viewingAgentTaskId = useAppState(s => s.viewingAgentTaskId)
  const expandedView = useAppState(s => s.expandedView)
  const showSpinnerTree = expandedView === 'teammates'
  const hasTmuxSession = useAppState(
    s =>
      "external" === 'ant' && s.tungstenActiveSession !== undefined,
  )

  // biome-ignore lint/correctness/useHookAtTopLevel: feature() is a compile-time constant
  const voiceEnabled = feature('VOICE_MODE') ? useVoiceEnabled() : false
  const voiceState = feature('VOICE_MODE')
    ? // biome-ignore lint/correctness/useHookAtTopLevel: feature() is a compile-time constant
      useVoiceState(s => s.voiceState)
    : ('idle' as const)
  const voiceWarmingUp = feature('VOICE_MODE')
    ? // biome-ignore lint/correctness/useHookAtTopLevel: feature() is a compile-time constant
      useVoiceState(s => s.voiceWarmingUp)
    : false
  const hasSelection = useHasSelection()
  const selGetState = useSelection().getState
  const isCoordinator = feature('COORDINATOR_MODE')
    ? coordinatorModule?.isCoordinatorMode() === true
    : false
  const runningTaskCount = useMemo(
    () =>
      count(
        Object.values(tasks),
        t => isBackgroundTask(t) && !(isAgentPanelEnabled() && isPanelAgentTask(t)),
      ),
    [tasks],
  )
  const tasksV2 = useTasksV2()
  const hasTaskItems = tasksV2 !== undefined && tasksV2.length > 0
  const escShortcut = useShortcutDisplay(
    'chat:cancel',
    'Chat',
    'esc',
  ).toLowerCase()
  const todosShortcut = useShortcutDisplay(
    'app:toggleTodos',
    'Global',
    'ctrl+t',
  )
  const voiceKeyShortcut = feature('VOICE_MODE')
    ? // biome-ignore lint/correctness/useHookAtTopLevel: feature() is a compile-time constant
      useShortcutDisplay('voice:pushToTalk', 'Chat', 'Space')
    : ''
  // Captured at mount so the hint doesn't flicker mid-session if another
  // CC instance increments the counter. Incremented once via useEffect the
  // first time voice is enabled in this session — approximates "hint was
  // shown" without tracking the exact render-time condition (which depends
  // on parts/hintParts computed after the early-return hooks boundary).
  const [voiceHintUnderCap] = feature('VOICE_MODE')
    ? // biome-ignore lint/correctness/useHookAtTopLevel: feature() is a compile-time constant
      useState(
        () =>
          (getGlobalConfig().voiceFooterHintSeenCount ?? 0) <
          MAX_VOICE_HINT_SHOWS,
      )
    : [false]
  // biome-ignore lint/correctness/useHookAtTopLevel: feature() is a compile-time constant
  const voiceHintIncrementedRef = feature('VOICE_MODE') ? useRef(false) : null
  useEffect(() => {
    if (feature('VOICE_MODE')) {
      if (!voiceEnabled || !voiceHintUnderCap) return
      if (voiceHintIncrementedRef?.current) return
      if (voiceHintIncrementedRef) voiceHintIncrementedRef.current = true
      const newCount = (getGlobalConfig().voiceFooterHintSeenCount ?? 0) + 1
      saveGlobalConfig(prev => {
        if ((prev.voiceFooterHintSeenCount ?? 0) >= newCount) return prev
        return { ...prev, voiceFooterHintSeenCount: newCount }
      })
    }
  }, [voiceEnabled, voiceHintUnderCap])
  // Derive team info from teamContext (no filesystem I/O needed)
  // Match the same logic as TeamStatus to avoid trailing separator
  // In-process mode uses Shift+Down/Up navigation, not footer teams menu
  const hasTeams =
    isAgentSwarmsEnabled() &&
    !isInProcessEnabled() &&
    teamContext !== undefined &&
    count(Object.values(teamContext.teammates), t => t.name !== 'team-lead') > 0

  if (mode === 'bash') {
    return <Text color="bashBorder">! for shell mode</Text>
  }

  const currentMode = toolPermissionContext?.mode
  const hasActiveMode = !isDefaultMode(currentMode)
  const viewedTask = viewingAgentTaskId ? tasks[viewingAgentTaskId] : undefined
  const isViewingTeammate =
    viewSelectionMode === 'viewing-agent' &&
    viewedTask?.type === 'in_process_teammate'
  const isViewingCompletedTeammate =
    isViewingTeammate && viewedTask != null && viewedTask.status !== 'running'
  const hasBackgroundTasks = runningTaskCount > 0 || isViewingTeammate

  // Count primary items (permission mode or coordinator mode, background tasks, and teams)
  const primaryItemCount =
    (isCoordinator || hasActiveMode ? 1 : 0) +
    (hasBackgroundTasks ? 1 : 0) +
    (hasTeams ? 1 : 0)

  // The PR badge renders as its own Box sibling (not a parts entry), so it is
  // shown however many primary items there are.
  const prBadge = displayedPr ? (
    <PrBadge
      key="pr-status"
      number={displayedPr.number}
      url={displayedPr.url}
      reviewState={displayedPr.reviewState}
    />
  ) : prNeedsAuth ? (
    <Text key="pr-status" dimColor>
      gh auth login
    </Text>
  ) : null

  // Hide the shift+tab hint when there are 2 primary items, or when a narrow
  // terminal also has the PR badge to fit
  const shouldShowModeHint =
    primaryItemCount < 2 && !(prBadge && columns < 60)

  // Check if we have in-process teammates (showing pills)
  // In spinner-tree mode, pills are disabled - teammates appear in the spinner tree instead
  const hasInProcessTeammates =
    !showSpinnerTree &&
    hasBackgroundTasks &&
    Object.values(tasks).some(t => t.type === 'in_process_teammate')
  const hasTeammatePills =
    hasInProcessTeammates || (!showSpinnerTree && isViewingTeammate)

  // In remote mode (`claude assistant`, --teleport) the agent runs elsewhere;
  // the local permission mode shown here doesn't reflect the agent's state.
  // Rendered before the tasks pill so a long pill label (e.g. ultraplan URL)
  // doesn't push the mode indicator off-screen.
  const modePart =
    currentMode && hasActiveMode && !getIsRemoteMode() ? (
      <Text color={getModeColor(currentMode)} key="mode">
        {permissionModeSymbol(currentMode)}{' '}
        {permissionModeTitle(currentMode).toLowerCase()} on
        {shouldShowModeHint && (
          <Text dimColor>
            {' '}
            <KeyboardShortcutHint
              chord={modeCycleShortcut}
              action="cycle"
              parens
              format={{ keyCase: 'lower' }}
            />
          </Text>
        )}
      </Text>
    ) : null

  // Build parts array - exclude BackgroundTaskStatus when we have teammate pills
  // (teammate pills get their own row)
  const parts = [
    // Remote session indicator
    ...(remoteSessionUrl
      ? [
          <Link url={remoteSessionUrl} key="remote">
            <Text color="ide">{figures.circleDouble} remote</Text>
          </Link>,
        ]
      : []),
    // BackgroundTaskStatus is NOT in parts — it renders as a Box sibling so
    // its click-target Box isn't nested inside the <Text wrap="truncate">
    // wrapper (reconciler throws on Box-in-Text).
    // Tmux pill (ant-only) — appears right after tasks in nav order
    ...("external" === 'ant' && hasTmuxSession
      ? [<TungstenPill key="tmux" selected={tmuxSelected} />]
      : []),
    ...(isAgentSwarmsEnabled() && hasTeams
      ? [
          <TeamStatus
            key="teams"
            teamsSelected={teamsSelected}
            showHint={showHint && !hasBackgroundTasks}
          />,
        ]
      : []),
  ]

  // Check if any in-process teammates exist (for hint text cycling)
  const hasAnyInProcessTeammates = Object.values(tasks).some(
    t => t.type === 'in_process_teammate' && t.status === 'running',
  )

  // Get hint parts separately for potential second-line rendering
  const hintParts = showHint
    ? getSpinnerHintParts(
        isLoading,
        escShortcut,
        todosShortcut,
        hasTaskItems,
        expandedView,
        hasAnyInProcessTeammates,
        hasSelection,
      )
    : []

  if (isViewingCompletedTeammate) {
    parts.push(
      <Text dimColor key="esc-return">
        <KeyboardShortcutHint
          chord={escShortcut}
          action="return to team lead"
          format={{ keyCase: 'lower' }}
        />
      </Text>,
    )
  } else if (!hasTeammatePills && showHint) {
    parts.push(...hintParts)
  }

  // Rendered as its own Box sibling so the truncation of parts can't cut it
  const detachHint =
    isBgSession() && isInputEmpty && !hasFooterSelection ? (
      <Text dimColor key="bg-detach">
        {LEFT_ARROW} for agents
      </Text>
    ) : null

  // When we have teammate pills, always render them on their own line above other parts
  if (hasTeammatePills) {
    // Don't append spinner hints when viewing a completed teammate —
    // the "esc to return to team lead" hint already replaces "esc to interrupt"
    const otherParts = [
      ...(modePart ? [modePart] : []),
      ...(detachHint ? [detachHint] : []),
      ...(prBadge ? [prBadge] : []),
      ...parts,
      ...(isViewingCompletedTeammate ? [] : hintParts),
    ]
    return (
      <Box flexDirection="column">
        <Box>
          <BackgroundTaskStatus
            tasksSelected={tasksSelected}
            isViewingTeammate={isViewingTeammate}
            teammateFooterIndex={teammateFooterIndex}
            isLeaderIdle={!isLoading}
            onOpenDialog={onOpenTasksDialog}
          />
        </Box>
        {otherParts.length > 0 && (
          <Box>
            <Byline>{otherParts}</Byline>
          </Box>
        )}
      </Box>
    )
  }

  // Add "↓ to manage tasks" hint when panel has visible rows
  const hasCoordinatorTasks =
    getDisplayedAgentTasks(tasks, taskDecorations).length > 0

  // Tasks pill renders as a Box sibling (not a parts entry) so its
  // click-target Box isn't nested inside <Text wrap="truncate"> — the
  // reconciler throws on Box-in-Text. Computed here so the empty-checks
  // below still treat "pill present" as non-empty.
  const tasksPart =
    hasBackgroundTasks &&
    !hasTeammatePills &&
    !shouldHideTasksFooter(tasks, showSpinnerTree) ? (
      <BackgroundTaskStatus
        tasksSelected={tasksSelected}
        isViewingTeammate={isViewingTeammate}
        teammateFooterIndex={teammateFooterIndex}
        isLeaderIdle={!isLoading}
        onOpenDialog={onOpenTasksDialog}
      />
    ) : null

  if (
    parts.length === 0 &&
    !tasksPart &&
    !modePart &&
    !prBadge &&
    !detachHint &&
    showHint
  ) {
    parts.push(
      <Text dimColor key="shortcuts-hint">
        ? for shortcuts
      </Text>,
    )
  }

  if (
    !isBgSession() &&
    !isLoading &&
    isInputEmpty &&
    !hasFooterSelection &&
    isFgLeftArrowAgentsAvailable() &&
    getGlobalConfig().leftArrowOpensAgents !== false
  ) {
    parts.push(
      <Text dimColor key="fg-agents">
        {LEFT_ARROW} {leftArrowPending ? 'again ' : ''}for agents
      </Text>,
    )
  }

  // Only replace the idle voice hint when there's something to say — otherwise
  // fall through instead of showing an empty Byline. "esc to clear" was removed
  // (looked like "esc to interrupt" when idle; esc-clears-selection is standard
  // UX) leaving only ctrl+c (copyOnSelect off) and the xterm.js native-select hint.
  const copyOnSelect = getGlobalConfig().copyOnSelect ?? true
  const selectionHintHasContent = hasSelection && (!copyOnSelect || isXtermJs())

  // Warmup hint takes priority — when the user is actively holding
  // the activation key, show feedback regardless of other hints.
  if (feature('VOICE_MODE') && voiceEnabled && voiceWarmingUp) {
    parts.push(<VoiceWarmupHint key="voice-warmup" />)
  } else if (isFullscreenEnvEnabled() && selectionHintHasContent) {
    // xterm.js (VS Code/Cursor/Windsurf) force-selection modifier is
    // platform-specific and gated on macOS (SelectionService.shouldForceSelection):
    //   macOS:     altKey && macOptionClickForcesSelection (VS Code default: false)
    //   non-macOS: shiftKey
    // On macOS, if we RECEIVED an alt+click (lastPressHadAlt), the VS Code
    // setting is off — xterm.js would have consumed the event otherwise.
    // Tell the user the exact setting to flip instead of repeating the
    // option+click hint they just tried.
    // Non-reactive getState() read is safe: lastPressHadAlt is immutable
    // while hasSelection is true (set pre-drag, cleared with selection).
    const isMac = getPlatform() === 'macos'
    const altClickFailed = isMac && (selGetState()?.lastPressHadAlt ?? false)
    parts.push(
      <Text dimColor key="selection-copy">
        <Byline>
          {!copyOnSelect && (
            <KeyboardShortcutHint chord="ctrl+c" action="copy" />
          )}
          {isXtermJs() &&
            (altClickFailed ? (
              <Text>set macOptionClickForcesSelection in VS Code settings</Text>
            ) : (
              <Text>
                {isMac ? 'option+click' : 'shift+click'} to native select
              </Text>
            ))}
        </Byline>
      </Text>,
    )
  } else if (
    feature('VOICE_MODE') &&
    parts.length > 0 &&
    showHint &&
    voiceEnabled &&
    voiceState === 'idle' &&
    hintParts.length === 0 &&
    voiceHintUnderCap
  ) {
    parts.push(
      <Text dimColor key="voice-hint">
        hold {voiceKeyShortcut} to speak
      </Text>,
    )
  }

  if (
    (tasksPart || hasCoordinatorTasks) &&
    showHint &&
    !hasTeams &&
    !isPanelRowSelected
  ) {
    parts.push(
      <Text dimColor key="manage-tasks">
        {tasksSelected ? (
          <KeyboardShortcutHint chord="enter" action="view tasks" />
        ) : (
          <KeyboardShortcutHint chord="down" action="manage" />
        )}
      </Text>,
    )
  }

  // In fullscreen the bottom section is flexShrink:0 — every row here
  // is a row stolen from the ScrollBox. This component must have a STABLE
  // height so the footer never grows/shrinks and shifts scroll content.
  // Returning null when parts is empty (e.g. StatusLine on → suppressHint
  // → showHint=false → no "? for shortcuts") would let a later-added
  // part (e.g. the selection copy/native-select hints) grow the column
  // from 0→1 row. Always render 1 row in fullscreen; return a space when
  // empty so Yoga reserves the row without painting anything visible.
  if (
    parts.length === 0 &&
    !tasksPart &&
    !modePart &&
    !prBadge &&
    !detachHint
  ) {
    return isFullscreenEnvEnabled() ? <Text> </Text> : null
  }

  // flexShrink=0 keeps mode, PR badge and pill at natural width; the remaining
  // parts truncate at the tail as one string inside the Text wrapper.
  return (
    <Box height={1} overflow="hidden">
      {modePart && (
        <Box flexShrink={0}>
          {modePart}
          {(detachHint || prBadge || tasksPart || parts.length > 0) && (
            <Text dimColor> · </Text>
          )}
        </Box>
      )}
      {detachHint && (
        <Box flexShrink={0}>
          {detachHint}
          {(prBadge || tasksPart || parts.length > 0) && (
            <Text dimColor> · </Text>
          )}
        </Box>
      )}
      {prBadge && (
        <Box flexShrink={0}>
          {prBadge}
          {(tasksPart || parts.length > 0) && <Text dimColor> · </Text>}
        </Box>
      )}
      {tasksPart && (
        <Box flexShrink={0}>
          {tasksPart}
          {parts.length > 0 && <Text dimColor> · </Text>}
        </Box>
      )}
      {parts.length > 0 && (
        <Text wrap="truncate">
          <Byline>{parts}</Byline>
        </Text>
      )}
    </Box>
  )
}

function getSpinnerHintParts(
  isLoading: boolean,
  escShortcut: string,
  todosShortcut: string,
  hasTaskItems: boolean,
  expandedView: 'none' | 'tasks' | 'teammates',
  hasTeammates: boolean,
  hasSelection: boolean,
): React.ReactElement[] {
  let toggleAction: string
  if (hasTeammates) {
    // Cycling: none → tasks → teammates → none
    switch (expandedView) {
      case 'none':
        toggleAction = 'show tasks'
        break
      case 'tasks':
        toggleAction = 'show teammates'
        break
      case 'teammates':
        toggleAction = 'hide'
        break
    }
  } else {
    toggleAction = expandedView === 'tasks' ? 'hide tasks' : 'show tasks'
  }

  // Show the toggle hint only when there are task items to display or
  // teammates to cycle to
  const showToggleHint = hasTaskItems || hasTeammates

  return [
    ...(isLoading && !hasSelection
      ? [
          <Text dimColor key="esc">
            <KeyboardShortcutHint
              chord={escShortcut}
              action="interrupt"
              format={{ keyCase: 'lower' }}
            />
          </Text>,
        ]
      : []),
    ...(showToggleHint
      ? [
          <Text dimColor key="toggle-tasks">
            <KeyboardShortcutHint
              chord={todosShortcut}
              action={toggleAction}
              format={{ keyCase: 'lower' }}
            />
          </Text>,
        ]
      : []),
  ]
}

function isPrStatusEnabled(focusState: TerminalFocusState): boolean {
  // Not for a background session whose terminal focus is unknown
  if (isBgSession() && focusState === 'unknown') return false
  return getGlobalConfig().prStatusFooterEnabled ?? true
}
