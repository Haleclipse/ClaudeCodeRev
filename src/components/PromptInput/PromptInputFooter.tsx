import * as React from 'react'
import { memo, type ReactNode, useMemo } from 'react'
import { isBridgeEnabled } from '../../bridge/bridgeEnabled.js'
import { getBridgeStatus } from '../../bridge/bridgeStatusUtil.js'
import { useSetPromptOverlay } from '../../context/promptOverlayContext.js'
import type { VerificationStatus } from '../../hooks/useApiKeyVerification.js'
import type { IDESelection } from '../../hooks/useIdeSelection.js'
import { useSettings } from '../../hooks/useSettings.js'
import { useTerminalSize } from '../../hooks/useTerminalSize.js'
import { Box, Text } from '../../ink.js'
import type { MCPServerConnection } from '../../services/mcp/types.js'
// Side-effect import; no visible usage.
import '../../services/claudeAiLimits.js'
import '../../services/rateLimitMessages.js'
import { useAppState } from '../../state/appStoreContext.js'
import type { ToolPermissionContext } from '../../Tool.js'
import type { Message } from '../../types/message.js'
import type { PromptInputMode, VimMode } from '../../types/textInputTypes.js'
// Side-effect import; no visible usage.
import '../../utils/footerUnusedGate.js'
import { isFullscreenEnvEnabled } from '../../utils/fullscreen.js'
import { isUndercover } from '../../utils/undercover.js'
import {
  CoordinatorTaskPanel,
  useCoordinatorTaskCount,
} from '../CoordinatorAgentStatus.js'
import { KeyboardShortcutHint } from '../design-system/KeyboardShortcutHint.js'
import { StatusLine, statusLineShouldDisplay } from '../StatusLine.js'
// Side-effect import; no visible usage.
import '../TerminalFrameLinks.js'
import { Notifications } from './Notifications.js'
import { PromptInputFooterLeftSide } from './PromptInputFooterLeftSide.js'
import {
  PromptInputFooterSuggestions,
  type SuggestionItem,
} from './PromptInputFooterSuggestions.js'
import { PromptInputHelpMenu } from './PromptInputHelpMenu.js'

// Fullscreen terminals shorter than this drop the StatusLine row.
const SHORT_TERMINAL_ROWS = 15

type Props = {
  apiKeyStatus: VerificationStatus
  debug: boolean
  exitMessage: {
    show: boolean
    key?: string
    action?: 'clear'
  }
  leftArrowPending: boolean
  vimMode: VimMode | undefined
  mode: PromptInputMode
  isAutoUpdating: boolean
  verbose: boolean
  onChangeIsUpdating: (isUpdating: boolean) => void
  suggestions: SuggestionItem[]
  selectedSuggestion: number
  /** Shown in place of the suggestion list when it is empty */
  suggestionsEmptyMessage?: string
  maxColumnWidth?: number
  toolPermissionContext: ToolPermissionContext
  helpOpen: boolean
  suppressHint: boolean
  isLoading: boolean
  tasksSelected: boolean
  teamsSelected: boolean
  bridgeSelected: boolean
  tmuxSelected: boolean
  teammateFooterIndex?: number
  ideSelection: IDESelection | undefined
  mcpClients: MCPServerConnection[]
  isPasting?: boolean
  showExpandPasteHint?: boolean
  isInputWrapped?: boolean
  /** The history, for the status line */
  messagesRef: React.RefObject<Message[]>
  lastAssistantMessageId: string | null
  tokenUsage: number
  isSearching: boolean
  historyQuery: string
  setHistoryQuery: (query: string) => void
  historyFailedMatch: boolean
  onOpenTasksDialog?: (taskId?: string) => void
}

function PromptInputFooter({
  apiKeyStatus,
  debug,
  exitMessage,
  leftArrowPending,
  vimMode,
  mode,
  isAutoUpdating,
  verbose,
  onChangeIsUpdating,
  suggestions,
  selectedSuggestion,
  suggestionsEmptyMessage,
  maxColumnWidth,
  toolPermissionContext,
  helpOpen,
  suppressHint: suppressHintFromProps,
  isLoading,
  tasksSelected,
  teamsSelected,
  bridgeSelected,
  tmuxSelected,
  teammateFooterIndex,
  ideSelection,
  mcpClients,
  isPasting = false,
  showExpandPasteHint = false,
  isInputWrapped,
  messagesRef,
  lastAssistantMessageId,
  tokenUsage,
  isSearching,
  historyQuery,
  setHistoryQuery,
  historyFailedMatch,
  onOpenTasksDialog,
}: Props): ReactNode {
  const settings = useSettings()
  const { columns, rows } = useTerminalSize()
  // In fullscreen the bottom slot is flexShrink:0, so every row here is a row
  // stolen from the ScrollBox. Drop the optional StatusLine first. Non-fullscreen
  // has terminal scrollback to absorb overflow, so we never hide StatusLine there.
  const isFullscreen = isFullscreenEnvEnabled()
  const briefTranscript = useAppState(s => s.briefTranscript)
  const isShort = isFullscreen && rows < SHORT_TERMINAL_ROWS
  // Mode labels shown under the notifications at the right end of the footer,
  // joined with " & "
  const modeLabels = [
    "external" === 'ant' && isUndercover() && 'undercover',
    isFullscreen && briefTranscript && 'focus',
  ].filter(label => Boolean(label))

  // Pill highlights when tasks is the active footer item AND no specific
  // agent row is selected. When coordinatorTaskIndex >= 0 the pointer has
  // moved into CoordinatorTaskPanel, so the pill should un-highlight.
  // coordinatorTaskCount === 0 covers the bash-only case (no agent rows
  // exist, pill is the only selectable item).
  const coordinatorTaskCount = useCoordinatorTaskCount()
  const coordinatorTaskIndex = useAppState(s => s.coordinatorTaskIndex)
  const pillSelected =
    tasksSelected && (coordinatorTaskCount === 0 || coordinatorTaskIndex < 0)

  // Hide `? for shortcuts` if the user has a custom status line, or during ctrl-r
  const statusLineShown = statusLineShouldDisplay(settings)
  const suppressHint =
    suppressHintFromProps || statusLineShown || isSearching
  // Fullscreen: portal data to FullscreenLayout — see promptOverlayContext.tsx
  const hasSuggestionsContent =
    suggestions.length > 0 || !!suggestionsEmptyMessage
  const overlayData = useMemo(
    () =>
      isFullscreen && hasSuggestionsContent
        ? {
            suggestions,
            selectedSuggestion,
            maxColumnWidth,
            emptyMessage: suggestionsEmptyMessage,
          }
        : null,
    [
      isFullscreen,
      hasSuggestionsContent,
      suggestions,
      selectedSuggestion,
      maxColumnWidth,
      suggestionsEmptyMessage,
    ],
  )
  useSetPromptOverlay(overlayData)
  // Gated; what it reads is not visible.
  // biome-ignore lint/correctness/useHookAtTopLevel: the condition is a constant
  const frameExpanded = !!(0 as number) ? useAppState(() => false) : false

  if (hasSuggestionsContent && !isFullscreen) {
    return (
      <Box paddingX={2} paddingY={0}>
        <PromptInputFooterSuggestions
          suggestions={suggestions}
          selectedSuggestion={selectedSuggestion}
          maxColumnWidth={maxColumnWidth}
          emptyMessage={suggestionsEmptyMessage}
        />
      </Box>
    )
  }

  if (helpOpen) {
    return (
      <PromptInputHelpMenu dimColor={true} fixedWidth={true} paddingX={2} />
    )
  }

  return (
    <>
      <Box
        width={columns}
        flexWrap="wrap"
        alignItems="flex-start"
        paddingLeft={2}
        paddingRight={isFullscreen ? 1 : 2}
        columnGap={1}
      >
        <Box flexDirection="column" flexShrink={1}>
          {mode === 'prompt' &&
            !isShort &&
            !exitMessage.show &&
            !isPasting &&
            statusLineShown && (
              <StatusLine
                messagesRef={messagesRef}
                lastAssistantMessageId={lastAssistantMessageId}
                tokenUsage={tokenUsage}
                vimMode={vimMode}
              />
            )}
          <PromptInputFooterLeftSide
            exitMessage={exitMessage}
            leftArrowPending={leftArrowPending}
            vimMode={vimMode}
            // Only while the status line is actually on screen, which can
            // then show the vim mode itself
            hideVimModeIndicator={
              !isShort &&
              statusLineShown &&
              (settings?.statusLine?.hideVimModeIndicator ?? false)
            }
            mode={mode}
            toolPermissionContext={toolPermissionContext}
            suppressHint={suppressHint}
            isInputEmpty={!suppressHintFromProps}
            isLoading={isLoading}
            tasksSelected={pillSelected}
            teamsSelected={teamsSelected}
            teammateFooterIndex={teammateFooterIndex}
            tmuxSelected={tmuxSelected}
            isPasting={isPasting}
            showExpandPasteHint={showExpandPasteHint}
            isSearching={isSearching}
            historyQuery={historyQuery}
            setHistoryQuery={setHistoryQuery}
            historyFailedMatch={historyFailedMatch}
            onOpenTasksDialog={onOpenTasksDialog}
          />
          {/* Gated; contents not visible. */}
          {false && <></>}
        </Box>
        <FooterRightColumn
          bridgeSelected={bridgeSelected}
          modeLabels={modeLabels}
          frameExpanded={frameExpanded}
          notifications={
            isFullscreen ? null : (
              <Notifications
                apiKeyStatus={apiKeyStatus}
                debug={debug}
                isAutoUpdating={isAutoUpdating}
                verbose={verbose}
                tokenUsage={tokenUsage}
                onChangeIsUpdating={onChangeIsUpdating}
                ideSelection={ideSelection}
                mcpClients={mcpClients}
                isInputWrapped={isInputWrapped}
              />
            )
          }
        />
      </Box>
      <CoordinatorTaskPanel />
    </>
  )
}

export default memo(PromptInputFooter)

type BridgeStatusProps = {
  bridgeSelected: boolean
}

// Subscribes to the rest of the bridge state only while the bridge is on
function BridgeStatusIndicator({
  bridgeSelected,
}: BridgeStatusProps): React.ReactNode {
  const enabled = useAppState(s => s.replBridgeEnabled)
  if (!enabled) return null
  return <BridgeStatusContent bridgeSelected={bridgeSelected} />
}

const BridgeStatusContent = memo(function BridgeStatusContent({
  bridgeSelected,
}: BridgeStatusProps): React.ReactNode {
  const connected = useAppState(s => s.replBridgeConnected)
  const sessionActive = useAppState(s => s.replBridgeSessionActive)
  const reconnecting = useAppState(s => s.replBridgeReconnecting)
  const explicit = useAppState(s => s.replBridgeExplicit)
  const error = useAppState(s => s.replBridgeError)

  // Failed state is surfaced via notification (useReplBridge), not a footer pill:
  // nothing is shown while there is an error.
  if (!isBridgeEnabled() || error) return null

  const status = getBridgeStatus({
    error: undefined,
    connected,
    sessionActive,
    reconnecting,
  })

  // For implicit (config-driven) remote, only show the reconnecting state
  if (!explicit && status.label !== 'Remote Control reconnecting') {
    return null
  }

  return (
    <Text
      color={bridgeSelected ? 'background' : status.color}
      inverse={bridgeSelected}
      wrap="truncate"
    >
      {status.label}
      {bridgeSelected && (
        <Text dimColor>
          {' · '}
          <KeyboardShortcutHint chord="enter" action="view" />
        </Text>
      )}
    </Text>
  )
})

type FooterRightColumnProps = {
  notifications: ReactNode
  bridgeSelected: boolean
  modeLabels: (string | false)[]
  frameExpanded: boolean
}

// Notifications on top, then one row with the bridge status and mode labels
function FooterRightColumn({
  notifications,
  bridgeSelected,
  modeLabels,
  frameExpanded,
}: FooterRightColumnProps): React.ReactNode {
  return (
    <Box
      flexShrink={0}
      marginLeft="auto"
      flexDirection="column"
      alignItems="flex-end"
    >
      {notifications}
      <Box gap={1}>
        <BridgeStatusIndicator bridgeSelected={bridgeSelected} />
        {modeLabels.length > 0 && (
          <Text dimColor>{modeLabels.join(' & ')}</Text>
        )}
      </Box>
      {/* Gated; contents not visible. */}
      {!!(0 as number) && frameExpanded ? <Text /> : null}
    </Box>
  )
}
