import { feature } from 'bun:bundle'
import { dirname } from 'path'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTerminalSize } from 'src/hooks/useTerminalSize.js'
import {
  getOriginalCwd,
  setMainLoopModelOverride,
  switchSession,
} from '../bootstrap/state.js'
import type { Command } from '../commands.js'
import { EmptyState } from '../components/design-system/EmptyState.js'
import { KeyboardShortcutHint } from '../components/design-system/KeyboardShortcutHint.js'
import { LoadingState } from '../components/design-system/LoadingState.js'
import { LogSelector } from '../components/LogSelector.js'
import { restoreCostStateForSession } from '../cost-tracker.js'
import { useTerminalTitle } from '../ink/hooks/use-terminal-title.js'
import { setClipboard } from '../ink/termio/osc.js'
import { Box, Text, useTimeout } from '../ink.js'
import { useKeybinding } from '../keybindings/useKeybinding.js'
import {
  logFeatureBad,
  logFeatureOk,
} from '../services/analytics/featureHealth.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import type {
  MCPServerConnection,
  ScopedMcpServerConfig,
} from '../services/mcp/types.js'
import { useAppState, useSetAppState } from '../state/appStoreContext.js'
import type { Tool } from '../Tool.js'
import type { AgentColorName } from '../tools/AgentTool/agentColorManager.js'
import type { AgentDefinition } from '../tools/AgentTool/loadAgentsDir.js'
import { asSessionId } from '../types/ids.js'
import type { LogOption } from '../types/logs.js'
import type { Message } from '../types/message.js'
import { agenticSessionSearch } from '../utils/agenticSessionSearch.js'
import { mergeAgentMcpServers } from '../utils/agentMcpServers.js'
import { renameRecordingForSession } from '../utils/asciicast.js'
import { quote } from '../utils/bash/shellQuote.js'
import { updateSessionName } from '../utils/concurrentSessions.js'
import {
  findLiveNonInteractiveSession,
  loadConversationForResume,
} from '../utils/conversationRecovery.js'
import {
  checkCrossProjectResume,
  getCommandSeparator,
} from '../utils/crossProjectResume.js'
import { isEnvTruthy } from '../utils/envUtils.js'
import { toError } from '../utils/errors.js'
import type { FileHistorySnapshot } from '../utils/fileHistory.js'
import { logError } from '../utils/log.js'
import { createSystemMessage } from '../utils/messages.js'
import {
  computeStandaloneAgentContext,
  getTranscriptModel,
  restoreAgentFromSession,
  restoreWorktreeForResume,
} from '../utils/sessionRestore.js'
import {
  adoptResumedSessionFile,
  enrichLogs,
  getSessionIdFromLog,
  isCustomTitleEnabled,
  loadAllProjectsMessageLogsProgressive,
  loadSameRepoMessageLogsProgressive,
  recordContentReplacement,
  resetSessionFilePointer,
  restoreSessionMetadata,
  type SessionLogResult,
} from '../utils/sessionStorage.js'
import type { ThinkingConfig } from '../utils/thinking.js'
import type { ContentReplacementRecord } from '../utils/toolResultStorage.js'
import { REPL } from './REPL.js'

export function parsePrIdentifier(value: string): number | null {
  const directNumber = parseInt(value, 10)
  if (!isNaN(directNumber) && directNumber > 0) {
    return directNumber
  }
  const urlMatch = value.match(
    /(?:https?:\/\/)?[^/\s]+\/[^\s]+?\/(?:pull|pull-requests|-\/merge_requests)\/(\d+)/,
  )
  if (urlMatch?.[1]) {
    return parseInt(urlMatch[1], 10)
  }
  return null
}

type Props = {
  commands: Command[]
  worktreePaths: string[]
  initialTools: Tool[]
  mcpClients?: MCPServerConnection[]
  dynamicMcpConfig?: Record<string, ScopedMcpServerConfig>
  debug: boolean
  mainThreadAgentDefinition?: AgentDefinition
  autoConnectIdeFlag?: boolean
  strictMcpConfig?: boolean
  systemPrompt?: string
  appendSystemPrompt?: string
  initialSearchQuery?: string
  disableSlashCommands?: boolean
  forkSession?: boolean
  filterByPr?: boolean | number | string
  thinkingConfig: ThinkingConfig
  onTurnComplete?: (messages: Message[]) => void | Promise<void>
}

export function ResumeConversation({
  commands,
  worktreePaths,
  initialTools,
  mcpClients,
  dynamicMcpConfig,
  debug,
  mainThreadAgentDefinition,
  autoConnectIdeFlag,
  strictMcpConfig = false,
  systemPrompt,
  appendSystemPrompt,
  initialSearchQuery,
  disableSlashCommands = false,
  forkSession,
  filterByPr,
  thinkingConfig,
  onTurnComplete,
}: Props): React.ReactNode {
  const { rows } = useTerminalSize()
  const agentDefinitions = useAppState(s => s.agentDefinitions)
  const currentStandaloneAgentContext = useAppState(
    s => s.standaloneAgentContext,
  )
  const setAppState = useSetAppState()
  const [logs, setLogs] = useState<LogOption[]>([])
  const [loading, setLoading] = useState(true)
  const [resuming, setResuming] = useState(false)
  const [showAllProjects, setShowAllProjects] = useState(false)
  const [resumeData, setResumeData] = useState<{
    messages: Message[]
    fileHistorySnapshots?: FileHistorySnapshot[]
    contentReplacements?: ContentReplacementRecord[]
    agentName?: string
    agentColor?: AgentColorName
    mainThreadAgentDefinition?: AgentDefinition
  } | null>(null)
  // Set when the selected session still runs as a background agent
  const [liveBgSession, setLiveBgSession] = useState<{
    sessionId: string
    projectPath: string | undefined
  } | null>(null)
  const [crossProjectCommand, setCrossProjectCommand] = useState<
    string | null
  >(null)
  const sessionLogResultRef = useRef<SessionLogResult | null>(null)
  const [reloadGeneration, setReloadGeneration] = useState(0)
  // Mirror of logs.length so loadMoreLogs can compute value indices outside
  // the setLogs updater (keeping it pure per React's contract).
  const logCountRef = useRef(0)
  const loadRequestIdRef = useRef(0)

  const filteredLogs = useMemo(() => {
    let result = logs.filter(l => !l.isSidechain)
    if (filterByPr !== undefined) {
      if (filterByPr === true) {
        result = result.filter(l => l.prNumber !== undefined)
      } else if (typeof filterByPr === 'number') {
        result = result.filter(l => l.prNumber === filterByPr)
      } else if (typeof filterByPr === 'string') {
        const prNumber = parsePrIdentifier(filterByPr)
        if (prNumber !== null) {
          result = result.filter(l => l.prNumber === prNumber)
        }
      }
    }
    return result
  }, [logs, filterByPr])
  const isResumeWithRenameEnabled = isCustomTitleEnabled()
  const terminalTitleDisabled = useMemo(
    () => isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_TERMINAL_TITLE),
    [],
  )
  // Set the title while the picker is showing; null (after a session is
  // chosen, or when disabled) leaves the title untouched.
  useTerminalTitle(
    resumeData || terminalTitleDisabled ? null : 'claude · resume',
  )

  useEffect(() => {
    loadSameRepoMessageLogsProgressive(worktreePaths)
      .then(result => {
        sessionLogResultRef.current = result
        logCountRef.current = result.logs.length
        setLogs(result.logs)
        setLoading(false)
        logFeatureOk('screen_resume_conversation')
      })
      .catch(error => {
        logFeatureBad(
          'screen_resume_conversation',
          'resume_conversation_load_failed',
        )
        logError(error)
        setLoading(false)
      })
  }, [worktreePaths])

  // In-flight guard: one enrichLogs batch at a time.
  const loadingMoreRef = useRef(false)
  const loadMoreLogs = useCallback((count: number) => {
    if (loadingMoreRef.current) return
    const ref = sessionLogResultRef.current
    if (!ref || ref.nextIndex >= ref.allStatLogs.length) return

    loadingMoreRef.current = true
    let loadAgain = false
    void enrichLogs(ref.allStatLogs, ref.nextIndex, count)
      .then(result => {
        if (sessionLogResultRef.current !== ref) return
        ref.nextIndex = result.nextIndex
        if (result.logs.length > 0) {
          // enrichLogs returns fresh unshared objects — safe to mutate in place.
          // Offset comes from logCountRef so the setLogs updater stays pure.
          const offset = logCountRef.current
          result.logs.forEach((log, i) => {
            log.value = offset + i
          })
          setLogs(prev => prev.concat(result.logs))
          logCountRef.current += result.logs.length
        } else if (ref.nextIndex < ref.allStatLogs.length) {
          loadAgain = true
        }
      })
      .finally(() => {
        loadingMoreRef.current = false
        if (loadAgain) loadMoreLogs(count)
      })
  }, [])

  const loadLogs = useCallback(
    (showAll: boolean) => {
      setLoading(true)
      const requestId = ++loadRequestIdRef.current
      const previousResult = sessionLogResultRef.current
      sessionLogResultRef.current = null
      setReloadGeneration(n => n + 1)
      const loadPromise = showAll
        ? loadAllProjectsMessageLogsProgressive()
        : loadSameRepoMessageLogsProgressive(worktreePaths)
      loadPromise
        .then(result => {
          if (loadRequestIdRef.current !== requestId) return
          sessionLogResultRef.current = result
          logCountRef.current = result.logs.length
          setLogs(result.logs)
        })
        .catch(error => {
          if (loadRequestIdRef.current !== requestId) return
          if (previousResult !== null) {
            sessionLogResultRef.current = previousResult
          }
          setLogs(prev => prev.slice())
          logError(error)
        })
        .finally(() => {
          if (loadRequestIdRef.current !== requestId) return
          setLoading(false)
        })
    },
    [worktreePaths],
  )

  const handleToggleAllProjects = useCallback(() => {
    const newValue = !showAllProjects
    setShowAllProjects(newValue)
    loadLogs(newValue)
  }, [showAllProjects, loadLogs])

  function onCancel() {
    // eslint-disable-next-line custom-rules/no-process-exit
    process.exit(1)
  }

  async function onSelect(log: LogOption) {
    setResuming(true)
    const resumeStart = performance.now()

    const crossProjectCheck = checkCrossProjectResume(
      log,
      showAllProjects,
      worktreePaths,
    )
    if (crossProjectCheck.isCrossProject) {
      if (!crossProjectCheck.isSameRepoWorktree) {
        const raw = await setClipboard(crossProjectCheck.command)
        if (raw) process.stdout.write(raw)
        setCrossProjectCommand(crossProjectCheck.command)
        return
      }
    }

    // A session still running as a background agent is not resumed in place;
    // --fork-session branches off a copy instead.
    if (!forkSession) {
      const sessionId = getSessionIdFromLog(log)
      if (sessionId && (await findLiveNonInteractiveSession(sessionId))) {
        setLiveBgSession({ sessionId, projectPath: log.projectPath })
        return
      }
    }

    // Set once the not_found_picker failure has been logged, so the catch below
    // doesn't log the same failure again.
    let failureLogged = false
    let failureReason: 'load_error' | 'processing_error' = 'load_error'
    try {
      const result = await loadConversationForResume(log, undefined)
      if (!result) {
        logEvent('tengu_session_resumed', {
          entrypoint:
            'picker' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          success: false,
          failure_reason:
            'not_found_picker' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        })
        failureLogged = true
        throw new Error('Failed to load conversation')
      }
      failureReason = 'processing_error'

      if (feature('COORDINATOR_MODE')) {
        /* eslint-disable @typescript-eslint/no-require-imports */
        const coordinatorModule =
          require('../coordinator/coordinatorMode.js') as typeof import('../coordinator/coordinatorMode.js')
        /* eslint-enable @typescript-eslint/no-require-imports */
        const warning = coordinatorModule.matchSessionMode(result.mode)
        if (warning) {
          /* eslint-disable @typescript-eslint/no-require-imports */
          const { getAgentDefinitionsWithOverrides, getActiveAgentsFromList } =
            require('../tools/AgentTool/loadAgentsDir.js') as typeof import('../tools/AgentTool/loadAgentsDir.js')
          /* eslint-enable @typescript-eslint/no-require-imports */
          getAgentDefinitionsWithOverrides.cache.clear?.()
          const freshAgentDefs = await getAgentDefinitionsWithOverrides(
            getOriginalCwd(),
          )
          setAppState(prev => ({
            ...prev,
            agentDefinitions: {
              ...freshAgentDefs,
              allAgents: freshAgentDefs.allAgents,
              activeAgents: getActiveAgentsFromList(freshAgentDefs.allAgents),
            },
          }))
          result.messages.push(createSystemMessage(warning, 'warning'))
        }
      }

      if (result.sessionId && !forkSession) {
        switchSession(
          asSessionId(result.sessionId),
          log.fullPath ? dirname(log.fullPath) : null,
        )
        await renameRecordingForSession()
        await resetSessionFilePointer()
        restoreCostStateForSession(result.sessionId)
      } else if (forkSession && result.contentReplacements?.length) {
        await recordContentReplacement(result.contentReplacements)
      }

      const { agentDefinition: resolvedAgentDef } = restoreAgentFromSession(
        result.agentSetting,
        mainThreadAgentDefinition,
        agentDefinitions,
      )
      setAppState(prev => ({ ...prev, agent: resolvedAgentDef?.agentType }))

      const transcriptModel = getTranscriptModel(result.messages)
      if (transcriptModel) {
        setMainLoopModelOverride(transcriptModel)
        setAppState(prev =>
          prev.mainLoopModel === transcriptModel
            ? prev
            : { ...prev, mainLoopModel: transcriptModel },
        )
      }

      if (feature('COORDINATOR_MODE')) {
        /* eslint-disable @typescript-eslint/no-require-imports */
        const { saveMode } = require('../utils/sessionStorage.js')
        const { isCoordinatorMode } =
          require('../coordinator/coordinatorMode.js') as typeof import('../coordinator/coordinatorMode.js')
        /* eslint-enable @typescript-eslint/no-require-imports */
        saveMode(isCoordinatorMode() ? 'coordinator' : 'normal')
      }

      const resumedStandaloneAgentContext = computeStandaloneAgentContext(
        result.agentName,
        result.agentColor,
      )
      // A context already in AppState takes precedence over the transcript's
      // name and color.
      const standaloneAgentContext = currentStandaloneAgentContext
        ? {
            ...resumedStandaloneAgentContext,
            ...currentStandaloneAgentContext,
          }
        : resumedStandaloneAgentContext
      if (standaloneAgentContext) {
        setAppState(prev => ({ ...prev, standaloneAgentContext }))
      }
      void updateSessionName(standaloneAgentContext?.name)

      restoreSessionMetadata(
        forkSession
          ? {
              ...result,
              worktreeSession: undefined,
              bridgeSessionId: undefined,
              bridgeLastSeq: undefined,
            }
          : result,
      )
      // Reconnect the Remote Control session the resumed session was on
      if (!forkSession && result.bridgeSessionId) {
        setAppState(prev =>
          prev.replBridgeEnabled && !prev.replBridgeOutboundOnly
            ? prev
            : {
                ...prev,
                replBridgeEnabled: true,
                replBridgeOutboundOnly: false,
              },
        )
      }

      if (!forkSession) {
        restoreWorktreeForResume(result.worktreeSession)
        if (result.sessionId) {
          adoptResumedSessionFile()
        }
      }

      if (feature('CONTEXT_COLLAPSE')) {
        /* eslint-disable @typescript-eslint/no-require-imports */
        ;(
          require('../services/contextCollapse/persist.js') as typeof import('../services/contextCollapse/persist.js')
        ).restoreFromEntries(
          result.contextCollapseCommits ?? [],
          result.contextCollapseSnapshot,
        )
        /* eslint-enable @typescript-eslint/no-require-imports */
      }

      logEvent('tengu_session_resumed', {
        entrypoint:
          'picker' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        success: true,
        resume_duration_ms: Math.round(performance.now() - resumeStart),
      })

      setLogs([])
      setResumeData({
        messages: result.messages,
        fileHistorySnapshots: result.fileHistorySnapshots,
        contentReplacements: result.contentReplacements,
        agentName: result.agentName,
        agentColor: (result.agentColor === 'default'
          ? undefined
          : result.agentColor) as AgentColorName | undefined,
        mainThreadAgentDefinition: resolvedAgentDef,
      })
    } catch (e) {
      if (!failureLogged) {
        logEvent('tengu_session_resumed', {
          entrypoint:
            'picker' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          success: false,
          failure_reason:
            failureReason as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          error_name: toError(e)
            .name as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        })
      }
      logError(e as Error)
      throw e
    }
  }

  if (liveBgSession) {
    return <LiveBgMessage {...liveBgSession} />
  }

  if (crossProjectCommand) {
    return <CrossProjectMessage command={crossProjectCommand} />
  }

  if (resumeData) {
    return (
      <REPL
        debug={debug}
        commands={commands}
        initialTools={initialTools}
        initialMessages={resumeData.messages}
        initialFileHistorySnapshots={resumeData.fileHistorySnapshots}
        initialContentReplacements={resumeData.contentReplacements}
        initialAgentName={resumeData.agentName}
        initialAgentColor={resumeData.agentColor}
        mcpClients={mcpClients}
        dynamicMcpConfig={mergeAgentMcpServers(
          dynamicMcpConfig ?? {},
          resumeData.mainThreadAgentDefinition,
          { strictMcpConfig },
        )}
        strictMcpConfig={strictMcpConfig}
        systemPrompt={systemPrompt}
        appendSystemPrompt={appendSystemPrompt}
        mainThreadAgentDefinition={resumeData.mainThreadAgentDefinition}
        autoConnectIdeFlag={autoConnectIdeFlag}
        disableSlashCommands={disableSlashCommands}
        thinkingConfig={thinkingConfig}
        onTurnComplete={onTurnComplete}
      />
    )
  }

  if (loading && (logs.length === 0 || filteredLogs.length === 0)) {
    return <LoadingState message="Loading conversations…" />
  }

  if (resuming) {
    return <LoadingState message="Resuming conversation…" />
  }

  if (filteredLogs.length === 0 && !loading) {
    return <NoConversationsMessage />
  }

  return (
    <LogSelector
      logs={filteredLogs}
      maxHeight={rows}
      onCancel={onCancel}
      onSelect={onSelect}
      onLogsChanged={
        isResumeWithRenameEnabled ? () => loadLogs(showAllProjects) : undefined
      }
      onLoadMore={loadMoreLogs}
      initialSearchQuery={initialSearchQuery}
      isLoading={loading}
      reloadGeneration={reloadGeneration}
      showAllProjects={showAllProjects}
      onToggleAllProjects={handleToggleAllProjects}
      onAgenticSearch={agenticSessionSearch}
    />
  )
}

function NoConversationsMessage(): React.ReactNode {
  useKeybinding(
    'app:interrupt',
    () => {
      // eslint-disable-next-line custom-rules/no-process-exit
      process.exit(1)
    },
    { context: 'Global' },
  )

  return (
    <Box flexDirection="column">
      <EmptyState>No conversations found to resume.</EmptyState>
      <Text dimColor>
        Press{' '}
        <KeyboardShortcutHint
          chord="ctrl+c"
          action="exit and start a new conversation"
          format={{ modCase: 'title', charCase: 'upper' }}
        />
        .
      </Text>
    </Box>
  )
}

function CrossProjectMessage({
  command,
}: {
  command: string
}): React.ReactNode {
  useTimeout(
    () => {
      // eslint-disable-next-line custom-rules/no-process-exit
      process.exit(0)
    },
    100,
    [],
  )

  return (
    <Box flexDirection="column" gap={1}>
      <Text>This conversation is from a different directory.</Text>
      <Box flexDirection="column">
        <Text>To resume, run:</Text>
        <Text> {command}</Text>
      </Box>
      <Text dimColor>(Command copied to clipboard)</Text>
    </Box>
  )
}

/** Shown in place of resuming a session that still runs in the background */
export function LiveBgMessage({
  sessionId,
  projectPath,
}: {
  sessionId: string
  projectPath: string | undefined
}): React.ReactNode {
  useTimeout(
    () => {
      // eslint-disable-next-line custom-rules/no-process-exit
      process.exit(0)
    },
    100,
    [],
  )

  const cd =
    projectPath && projectPath !== getOriginalCwd()
      ? `cd ${quote([projectPath])} ${getCommandSeparator()} `
      : ''

  return (
    <Box flexDirection="column" gap={1}>
      <Text>That session is still running as a background agent.</Text>
      <Box flexDirection="column">
        <Text>
          Open <Text bold>claude agents</Text> to attach to it, or run:
        </Text>
        <Text>
          {' '}
          {cd}claude --resume {sessionId} --fork-session
        </Text>
      </Box>
      <Text dimColor>to branch off a copy.</Text>
    </Box>
  )
}
