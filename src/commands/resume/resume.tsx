import chalk from 'chalk'
import type { UUID } from 'crypto'
import figures from 'figures'
import * as React from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { getOriginalCwd, getSessionId } from '../../bootstrap/state.js'
import type { CommandResultDisplay, ResumeEntrypoint } from '../../commands.js'
import { LoadingState } from '../../components/design-system/LoadingState.js'
import { Pane } from '../../components/design-system/Pane.js'
import { LogSelector } from '../../components/LogSelector.js'
import { MessageResponse } from '../../components/MessageResponse.js'
import { useIsInsideModal } from '../../context/modalContext.js'
import { useTerminalSize } from '../../hooks/useTerminalSize.js'
import { setClipboard } from '../../ink/termio/osc.js'
import { Box, Text } from '../../ink.js'
import { useKeybinding } from '../../keybindings/useKeybinding.js'
import type { LocalJSXCommandCall } from '../../types/command.js'
import type { LogOption } from '../../types/logs.js'
import { agenticSessionSearch } from '../../utils/agenticSessionSearch.js'
import { findLiveNonInteractiveSession } from '../../utils/conversationRecovery.js'
import { checkCrossProjectResume } from '../../utils/crossProjectResume.js'
import { errorMessage } from '../../utils/errors.js'
import { getWorktreePaths } from '../../utils/getWorktreePaths.js'
import { logError } from '../../utils/log.js'
import {
  getLastSessionLog,
  getSessionIdFromLog,
  isCustomTitleEnabled,
  isLiteLog,
  loadAllProjectsMessageLogs,
  loadFullLog,
  loadSameRepoMessageLogs,
  searchSessionsByCustomTitle,
} from '../../utils/sessionStorage.js'
import { validateUuid } from '../../utils/uuid.js'

type ResumeResult =
  | { resultType: 'sessionNotFound'; arg: string }
  | { resultType: 'multipleMatches'; arg: string; count: number }

function resumeHelpMessage(result: ResumeResult): string {
  switch (result.resultType) {
    case 'sessionNotFound':
      return `Session ${chalk.bold(result.arg)} was not found.`
    case 'multipleMatches':
      return `Found ${result.count} sessions matching ${chalk.bold(result.arg)}. Please use /resume to pick a specific session.`
  }
}

function ResumeError({
  message,
  args,
  onDone,
}: {
  message: string
  args: string
  onDone: () => void
}): React.ReactNode {
  useEffect(() => {
    const timer = setTimeout(onDone, 0)
    return () => clearTimeout(timer)
  }, [onDone])

  return (
    <Box flexDirection="column">
      <Text dimColor>
        {figures.pointer} /resume {args}
      </Text>
      <MessageResponse>
        <Text>{message}</Text>
      </MessageResponse>
    </Box>
  )
}

function ResumeCommand({
  onDone,
  onResume,
}: {
  onDone: (
    result?: string,
    options?: { display?: CommandResultDisplay },
  ) => void
  onResume: (
    sessionId: UUID,
    log: LogOption,
    entrypoint: ResumeEntrypoint,
  ) => Promise<void>
}): React.ReactNode {
  const [logs, setLogs] = useState<LogOption[]>([])
  const [worktreePaths, setWorktreePaths] = useState<string[]>([])
  const [loading, setLoading] = useState(true)
  const [resuming, setResuming] = useState(false)
  const [showAllProjects, setShowAllProjects] = useState(false)
  const { rows } = useTerminalSize()
  const insideModal = useIsInsideModal()
  // Set on cancel; the results of steps still in flight are then dropped
  const cancelledRef = useRef(false)

  // Loads this repo's sessions (including its worktrees) by default, or every
  // project's sessions when showAll is set.
  const loadLogs = useCallback(
    async (showAll: boolean, paths: string[]) => {
      setLoading(true)
      try {
        const allLogs = showAll
          ? await loadAllProjectsMessageLogs()
          : await loadSameRepoMessageLogs(paths)
        if (cancelledRef.current) return
        const resumable = filterResumableSessions(allLogs, getSessionId())
        if (resumable.length === 0) {
          onDone('No conversations found to resume')
          return
        }
        setLogs(resumable)
      } catch (_err) {
        if (cancelledRef.current) return
        onDone('Failed to load conversations')
      } finally {
        setLoading(false)
      }
    },
    [onDone],
  )

  useEffect(() => {
    async function init() {
      const paths = await getWorktreePaths(getOriginalCwd())
      if (cancelledRef.current) return
      setWorktreePaths(paths)
      void loadLogs(false, paths)
    }
    void init()
  }, [loadLogs])

  const handleToggleAllProjects = useCallback(() => {
    const newValue = !showAllProjects
    setShowAllProjects(newValue)
    void loadLogs(newValue, worktreePaths)
  }, [showAllProjects, loadLogs, worktreePaths])

  async function handleSelect(log: LogOption) {
    const sessionId = validateUuid(getSessionIdFromLog(log))
    if (!sessionId) {
      onDone('Failed to resume conversation')
      return
    }

    // Load full messages for lite logs
    const fullLog = isLiteLog(log) ? await loadFullLog(log) : log
    if (cancelledRef.current) return

    // Check if this conversation is from a different directory
    const crossProjectCheck = checkCrossProjectResume(
      fullLog,
      showAllProjects,
      worktreePaths,
    )
    if (crossProjectCheck.isCrossProject) {
      if (crossProjectCheck.isSameRepoWorktree) {
        // Same repo worktree - can resume directly
        setResuming(true)
        void onResume(sessionId, fullLog, 'slash_command_picker')
        return
      }

      // Different project - show command instead of resuming
      const raw = await setClipboard(crossProjectCheck.command)
      if (cancelledRef.current) return
      if (raw) process.stdout.write(raw)

      // Format the output message
      const message = [
        '',
        'This conversation is from a different directory.',
        '',
        'To resume, run:',
        `  ${crossProjectCheck.command}`,
        '',
        '(Command copied to clipboard)',
        '',
      ].join('\n')

      onDone(message, { display: 'user' })
      return
    }

    // Same directory - proceed with resume
    setResuming(true)
    void onResume(sessionId, fullLog, 'slash_command_picker')
  }

  function handleCancel() {
    cancelledRef.current = true
    onDone('Resume cancelled', { display: 'system' })
  }

  // Esc cancels while the session list loads
  useKeybinding('confirm:no', handleCancel, {
    context: 'Confirmation',
    isActive: loading && !resuming,
  })

  if (loading || resuming) {
    return (
      <Pane color="suggestion">
        <Text bold color="suggestion">
          Resume session
        </Text>
        <Box marginTop={1}>
          <LoadingState
            message={
              resuming ? 'Resuming conversation…' : 'Loading conversations…'
            }
          />
        </Box>
      </Pane>
    )
  }

  return (
    <LogSelector
      logs={logs}
      maxHeight={insideModal ? Math.floor(rows / 2) : rows - 2}
      onCancel={handleCancel}
      onSelect={handleSelect}
      onLogsChanged={() => loadLogs(showAllProjects, worktreePaths)}
      showAllProjects={showAllProjects}
      onToggleAllProjects={handleToggleAllProjects}
      onAgenticSearch={agenticSessionSearch}
    />
  )
}

export function filterResumableSessions(
  logs: LogOption[],
  currentSessionId: string,
): LogOption[] {
  return logs.filter(
    l => !l.isSidechain && getSessionIdFromLog(l) !== currentSessionId,
  )
}

export const call: LocalJSXCommandCall = async (onDone, context, args) => {
  const onResume = async (
    sessionId: UUID,
    log: LogOption,
    entrypoint: ResumeEntrypoint,
  ) => {
    if (await findLiveNonInteractiveSession(sessionId)) {
      onDone(
        'That session is still running as a background agent. Open `claude agents` to attach to it, or stop it there first to resume here.',
        { display: 'user' },
      )
      return
    }
    try {
      await context.resume?.(sessionId, log, entrypoint)
      onDone(undefined, { display: 'skip' })
    } catch (error) {
      logError(error as Error)
      onDone(`Failed to resume: ${errorMessage(error)}`)
    }
  }

  const arg = args?.trim()

  // No argument provided - show picker
  if (!arg) {
    return (
      <ResumeCommand key={Date.now()} onDone={onDone} onResume={onResume} />
    )
  }

  // Load logs to search (includes same-repo worktrees)
  const worktreePaths = await getWorktreePaths(getOriginalCwd())
  const logs = await loadSameRepoMessageLogs(worktreePaths)
  if (logs.length === 0) {
    const message = 'No conversations found to resume.'
    return (
      <ResumeError
        message={message}
        args={arg}
        onDone={() => onDone(message)}
      />
    )
  }

  // First, check if arg is a valid UUID
  const maybeSessionId = validateUuid(arg)
  if (maybeSessionId) {
    const matchingLogs = logs
      .filter(l => getSessionIdFromLog(l) === maybeSessionId)
      .sort((a, b) => b.modified.getTime() - a.modified.getTime())

    if (matchingLogs.length > 0) {
      const log = matchingLogs[0]!
      const fullLog = isLiteLog(log) ? await loadFullLog(log) : log
      void onResume(maybeSessionId, fullLog, 'slash_command_session_id')
      return null
    }

    // Enriched logs didn't find it — try direct file lookup. This handles
    // sessions filtered out by enrichLogs (e.g., first message >16KB makes
    // firstPrompt extraction fail, causing the session to be dropped).
    const directLog = await getLastSessionLog(maybeSessionId)
    if (directLog) {
      void onResume(maybeSessionId, directLog, 'slash_command_session_id')
      return null
    }
  }

  // Next, try exact custom title match (only if feature is enabled)
  if (isCustomTitleEnabled()) {
    const titleMatches = await searchSessionsByCustomTitle(arg, {
      exact: true,
    })
    if (titleMatches.length === 1) {
      const log = titleMatches[0]!
      const sessionId = getSessionIdFromLog(log)
      if (sessionId) {
        const fullLog = isLiteLog(log) ? await loadFullLog(log) : log
        void onResume(sessionId, fullLog, 'slash_command_title')
        return null
      }
    }

    // Multiple matches - show error
    if (titleMatches.length > 1) {
      const message = resumeHelpMessage({
        resultType: 'multipleMatches',
        arg,
        count: titleMatches.length,
      })
      return (
        <ResumeError
          message={message}
          args={arg}
          onDone={() => onDone(message)}
        />
      )
    }
  }

  // No match found - show error
  const message = resumeHelpMessage({ resultType: 'sessionNotFound', arg })
  return (
    <ResumeError message={message} args={arg} onDone={() => onDone(message)} />
  )
}
