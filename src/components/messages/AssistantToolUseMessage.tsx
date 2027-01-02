import type { ToolUseBlockParam } from '@anthropic-ai/sdk/resources/index.mjs'
import { feature } from 'bun:bundle'
import React, { useContext, useMemo, useState } from 'react'
import { useTerminalSize } from 'src/hooks/useTerminalSize.js'
import type { ThemeName } from 'src/utils/theme.js'
import type { Command } from '../../commands.js'
import { BLACK_CIRCLE, UP_ARROW } from '../../constants/figures.js'
import { stringWidth } from '../../ink/stringWidth.js'
import { Box, NoSelect, Text, useTheme } from '../../ink.js'
import {
  useAppStateMaybeOutsideOfProvider,
} from '../../state/appStoreContext.js'
import {
  findToolByName,
  getRegisteredBaseTools,
  type Tool,
  type ToolProgressData,
  type Tools,
} from '../../Tool.js'
import type { ProgressMessage } from '../../types/message.js'
import { useIsClassifierChecking } from '../../utils/classifierApprovalsHook.js'
import { logForDebugging } from '../../utils/debug.js'
import { isFullscreenEnvEnabled } from '../../utils/fullscreen.js'
import { logError } from '../../utils/log.js'
import type { buildMessageLookups } from '../../utils/messages.js'
import { Badge } from '../design-system/Badge.js'
import { MessageResponse } from '../MessageResponse.js'
import { SentryErrorBoundary } from '../SentryErrorBoundary.js'
import { ToolUseLoader } from '../ToolUseLoader.js'
import { HookProgressMessage } from './HookProgressMessage.js'
import {
  RateMessageContext,
  useHoveredToolUseId,
  useMessageRating,
  useSetHoveredToolUseId,
} from '../messageRating.js'

type Props = {
  param: ToolUseBlockParam
  addMargin: boolean
  tools: Tools
  commands: Command[]
  verbose: boolean
  inProgressToolUseIDs: Set<string>
  progressMessagesForMessage: ProgressMessage[]
  shouldAnimate: boolean
  shouldShowDot: boolean
  inProgressToolCallCount?: number
  lookups: ReturnType<typeof buildMessageLookups>
  isTranscriptMode?: boolean
  /** uuid of the assistant message containing this tool_use, for rating */
  messageUuid?: string
}

export function AssistantToolUseMessage({
  param,
  addMargin,
  tools,
  commands,
  verbose,
  inProgressToolUseIDs,
  progressMessagesForMessage,
  shouldAnimate,
  shouldShowDot,
  inProgressToolCallCount,
  lookups,
  isTranscriptMode,
  messageUuid,
}: Props): React.ReactNode {
  const rateMessage = useContext(RateMessageContext)
  const hoveredToolUseId = useHoveredToolUseId()
  const setHoveredToolUseId = useSetHoveredToolUseId()
  const isHovered = hoveredToolUseId === param.id
  const rating = useMessageRating(messageUuid)
  const [isArrowHovered, setIsArrowHovered] = useState(false)
  const terminalSize = useTerminalSize()
  const [theme] = useTheme()
  const pendingWorkerRequest = useAppStateMaybeOutsideOfProvider(
    state => state.pendingWorkerRequest,
  )
  const isClassifierCheckingRaw = useIsClassifierChecking(param.id)
  const permissionMode = useAppStateMaybeOutsideOfProvider(
    state => state.toolPermissionContext.mode,
  )
  // strippedDangerousRules is set by stripDangerousPermissionsForAutoMode
  // (even to {}) whenever auto is active, and cleared by restoreDangerousPermissions
  // on deactivation — a reliable proxy for isAutoModeActive() during plan.
  // prePlanMode would be stale after transitionPlanAutoMode deactivates mid-plan.
  const hasStrippedRules = useAppStateMaybeOutsideOfProvider(
    state => !!state.toolPermissionContext.strippedDangerousRules,
  )
  const isAutoClassifier =
    permissionMode === 'auto' || (permissionMode === 'plan' && hasStrippedRules)
  const isClassifierChecking =
    "external" === 'ant' &&
    isClassifierCheckingRaw &&
    permissionMode !== 'auto'

  // Memoize on param identity (stable — from the persisted message object).
  // Zod safeParse allocates per call, and some tools' userFacingName()
  // (BashTool → shouldUseSandbox → shell-quote parse) are expensive. Without
  // this, ~50 bash messages × shell-quote-per-render pushed transition
  // render past the shimmer tick → abort → infinite retry (#21605).
  const parsed = useMemo(() => {
    if (!tools) return { notFound: 'no-tools' as const }
    const tool = findToolByName(tools, param.name)
    if (!tool) {
      const isExpectedAbsent =
        param.name.startsWith('mcp__') ||
        param.name.startsWith('skill__') ||
        param.name.startsWith('eval_registered__') ||
        findToolByName(getRegisteredBaseTools() ?? [], param.name) !== undefined
      return {
        notFound: isExpectedAbsent
          ? ('expected-absent' as const)
          : ('unknown' as const),
      }
    }
    const input = tool.inputSchema.safeParse(param.input)
    const data = input.success ? input.data : undefined
    return {
      tool,
      input,
      userFacingToolName: tool.userFacingName(data),
      userFacingToolNameBackgroundColor:
        tool.userFacingNameBackgroundColor?.(data),
      isTransparentWrapper: tool.isTransparentWrapper?.() ?? false,
    }
  }, [tools, param])

  if ('notFound' in parsed) {
    // Guard against undefined tools (required prop) or unknown tool name.
    // A missing MCP, skill, eval_registered or built-in tool only goes to the
    // debug log.
    if (parsed.notFound === 'no-tools') {
      logError(new Error(`Tools array is undefined for tool ${param.name}`))
    } else if (parsed.notFound === 'expected-absent') {
      logForDebugging(`Tool ${param.name} not found in render-time tools`, {
        level: 'error',
      })
    } else {
      logError(new Error(`Tool ${param.name} not found`))
    }
    return null
  }

  const {
    tool,
    input,
    userFacingToolName,
    userFacingToolNameBackgroundColor,
    isTransparentWrapper,
  } = parsed

  const isResolved = lookups.resolvedToolUseIDs.has(param.id)
  const isQueued = !inProgressToolUseIDs.has(param.id) && !isResolved
  const isWaitingForPermission = pendingWorkerRequest?.toolUseId === param.id

  if (isTransparentWrapper) {
    if (isResolved) return null
    return (
      <Box flexDirection="column" width="100%">
        {renderToolUseProgressMessage(
          tool,
          tools,
          lookups,
          param.id,
          progressMessagesForMessage,
          { verbose, inProgressToolCallCount, isTranscriptMode },
          terminalSize,
        )}
      </Box>
    )
  }

  if (userFacingToolName === '') {
    return null
  }

  const renderedToolUseMessage = input.success
    ? renderToolUseMessage(tool, input.data, { theme, verbose, commands })
    : null
  if (renderedToolUseMessage === null) {
    return null
  }

  return (
    <Box
      flexDirection="row"
      justifyContent="space-between"
      marginTop={addMargin ? 1 : 0}
      width="100%"
      onMouseEnter={
        feature('MESSAGE_ACTIONS')
          ? () => setHoveredToolUseId?.(param.id)
          : undefined
      }
      onMouseLeave={
        feature('MESSAGE_ACTIONS')
          ? () => setHoveredToolUseId?.(null)
          : undefined
      }
    >
      <Box flexDirection="column">
        <Box
          flexDirection="row"
          flexWrap="nowrap"
          minWidth={stringWidth(userFacingToolName) + (shouldShowDot ? 2 : 0)}
        >
          {shouldShowDot &&
            // Rating: once the tool finished cleanly, hovering the block swaps
            // the dot for ↑ (↓ is rendered under the tool result)
            (isResolved &&
            !lookups.erroredToolUseIDs.has(param.id) &&
            feature('MESSAGE_ACTIONS') &&
            isFullscreenEnvEnabled() &&
            messageUuid !== undefined &&
            rateMessage !== null &&
            (isHovered || rating !== undefined) ? (
              <NoSelect
                fromLeftEdge
                minWidth={2}
                onClick={() => rateMessage(messageUuid, 'positive')}
                onMouseEnter={() => setIsArrowHovered(true)}
                onMouseLeave={() => setIsArrowHovered(false)}
              >
                <Text
                  color={
                    rating === 'positive' || isArrowHovered
                      ? 'success'
                      : undefined
                  }
                  dimColor={rating !== 'positive' && !isArrowHovered}
                >
                  {UP_ARROW}
                </Text>
              </NoSelect>
            ) : isQueued ? (
              <Box minWidth={2}>
                <Text dimColor={isQueued}>{BLACK_CIRCLE}</Text>
              </Box>
            ) : (
              // WARNING: The code here and in ToolUseLoader is particularly
              // sensitive to what *should* just be trivial refactorings. See
              // the comment in ToolUseLoader for more details.
              <ToolUseLoader
                shouldAnimate={shouldAnimate}
                isUnresolved={!isResolved}
                isError={lookups.erroredToolUseIDs.has(param.id)}
              />
            ))}
          <Box flexShrink={0}>
            <Badge
              color={userFacingToolNameBackgroundColor}
              bold
              wrap="truncate-end"
            >
              {userFacingToolName}
            </Badge>
          </Box>
          {renderedToolUseMessage !== '' && (
            <Box flexWrap="nowrap">
              <Text>({renderedToolUseMessage})</Text>
            </Box>
          )}
          {/* Render tool-specific tags (timeout, model, resume ID, etc.) */}
          {input.success &&
            tool.renderToolUseTag &&
            tool.renderToolUseTag(input.data)}
        </Box>
        {!isResolved &&
          (isClassifierChecking && !isQueued ? (
            <MessageResponse height={1}>
              <Text dimColor>
                {isAutoClassifier
                  ? 'Auto classifier checking\u2026'
                  : 'Bash classifier checking\u2026'}
              </Text>
            </MessageResponse>
          ) : isWaitingForPermission ? (
            <MessageResponse height={1}>
              <Text dimColor>Waiting for permission…</Text>
            </MessageResponse>
          ) : isQueued ? (
            renderToolUseQueuedMessage(tool)
          ) : (
            renderToolUseProgressMessage(
              tool,
              tools,
              lookups,
              param.id,
              progressMessagesForMessage,
              {
                verbose,
                inProgressToolCallCount,
                isTranscriptMode,
              },
              terminalSize,
            )
          ))}
      </Box>
    </Box>
  )
}

function renderToolUseMessage(
  tool: Tool,
  input: unknown,
  {
    theme,
    verbose,
    commands,
  }: { theme: ThemeName; verbose: boolean; commands: Command[] },
): React.ReactNode {
  try {
    return tool.renderToolUseMessage(input, { theme, verbose, commands })
  } catch (error) {
    logError(
      new Error(`Error rendering tool use message for ${tool.name}: ${error}`),
    )
    return ''
  }
}

function renderToolUseProgressMessage(
  tool: Tool,
  tools: Tools,
  lookups: ReturnType<typeof buildMessageLookups>,
  toolUseID: string,
  progressMessagesForMessage: ProgressMessage[],
  {
    verbose,
    inProgressToolCallCount,
    isTranscriptMode,
  }: {
    verbose: boolean
    inProgressToolCallCount?: number
    isTranscriptMode?: boolean
  },
  terminalSize: { columns: number; rows: number },
): React.ReactNode {
  const toolProgressMessages = progressMessagesForMessage.filter(
    (msg): msg is ProgressMessage<ToolProgressData> =>
      msg.data.type !== 'hook_progress',
  )
  try {
    const toolMessages =
      tool.renderToolUseProgressMessage?.(toolProgressMessages, {
        tools,
        verbose,
        terminalSize,
        inProgressToolCallCount: inProgressToolCallCount ?? 1,
        isTranscriptMode,
      }) ?? null
    return (
      <>
        <SentryErrorBoundary>
          <HookProgressMessage
            hookEvent="PreToolUse"
            lookups={lookups}
            toolUseID={toolUseID}
            verbose={verbose}
            isTranscriptMode={isTranscriptMode}
          />
        </SentryErrorBoundary>
        {toolMessages}
      </>
    )
  } catch (error) {
    logError(
      new Error(
        `Error rendering tool use progress message for ${tool.name}: ${error}`,
      ),
    )
    return null
  }
}

function renderToolUseQueuedMessage(tool: Tool): React.ReactNode {
  try {
    return tool.renderToolUseQueuedMessage?.()
  } catch (error) {
    logError(
      new Error(
        `Error rendering tool use queued message for ${tool.name}: ${error}`,
      ),
    )
    return null
  }
}
