import * as React from 'react'
import { useEffect, useRef, useState } from 'react'
import type { CommandResultDisplay } from '../../commands.js'
import { Byline } from '../../components/design-system/Byline.js'
import { ErrorText } from '../../components/design-system/ErrorText.js'
import { KeyboardShortcutHint } from '../../components/design-system/KeyboardShortcutHint.js'
import { Markdown } from '../../components/Markdown.js'
import { SpinnerGlyph } from '../../components/Spinner/SpinnerGlyph.js'
import { FORK_GLYPH } from '../../constants/figures.js'
import { getSystemPrompt } from '../../constants/prompts.js'
import { useModalOrTerminalSize } from '../../context/modalContext.js'
import { getSystemContext, getUserContext } from '../../context.js'
import { useTerminalSize } from '../../hooks/useTerminalSize.js'
import ScrollBox, {
  type ScrollBoxHandle,
} from '../../ink/components/ScrollBox.js'
import type { KeyboardEvent } from '../../ink/events/keyboard-event.js'
import { useInterval } from '../../ink/hooks/use-interval.js'
import { Box, Text } from '../../ink.js'
import { getRemoteSessionHandle } from '../../remote/remoteSessionHandle.js'
import { isForkSubagentEnabled } from '../../tools/AgentTool/forkSubagent.js'
import type { LocalJSXCommandOnDone } from '../../types/command.js'
import type { Message } from '../../types/message.js'
import { createAbortController } from '../../utils/abortController.js'
import { saveGlobalConfig } from '../../utils/config.js'
import { errorMessage } from '../../utils/errors.js'
import {
  type CacheSafeParams,
  getLastCacheSafeParams,
} from '../../utils/forkedAgent.js'
import {
  createAssistantMessage,
  createUserMessage,
  getMessagesAfterCompactBoundary,
} from '../../utils/messages.js'
import type { ProcessUserInputContext } from '../../utils/processUserInput/processUserInput.js'
import {
  appendBtwHistory,
  type BtwHistoryEntry,
  getBtwHistory,
  runSideQuestion,
  type SideQuestionRetry,
  setBtwHistory,
} from '../../utils/sideQuestion.js'
import { asSystemPrompt } from '../../utils/systemPromptType.js'
import { truncateToWidth } from '../../utils/truncate.js'

type BtwComponentProps = {
  question: string
  context: ProcessUserInputContext
  onDone: (
    result?: string,
    options?: { display?: CommandResultDisplay },
  ) => void
}

const CHROME_ROWS = 5
const OUTER_CHROME_ROWS = 6
const SCROLL_LINES = 3
// Earlier /btw questions listed above the current one
const MAX_VISIBLE_HISTORY = 5

type RetryState = SideQuestionRetry & { retryAt: number }

function BtwSideQuestion({
  question,
  context,
  onDone,
}: BtwComponentProps): React.ReactNode {
  'use no memo'
  const [response, setResponse] = useState<string | null>(null)
  const [synthetic, setSynthetic] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [retry, setRetry] = useState<RetryState | null>(null)
  const [frame, setFrame] = useState(0)
  const [history, setHistory] = useState<BtwHistoryEntry[]>(() =>
    getBtwHistory(),
  )
  const historyRef = useRef(history)
  // Set while forking; swallows keys until the fork finishes or fails.
  const forkingRef = useRef(false)
  const [forking, setForking] = useState(false)
  const scrollRef = useRef<ScrollBoxHandle>(null)
  const { rows, columns } = useModalOrTerminalSize(useTerminalSize())
  const remoteSession = getRemoteSessionHandle()

  // Animate spinner while loading
  useInterval(() => setFrame(f => f + 1), response || error ? null : 80)

  function handleKeyDown(e: KeyboardEvent): void {
    if (forkingRef.current) {
      e.preventDefault()
      return
    }
    if (
      e.key === 'escape' ||
      e.key === 'return' ||
      e.key === ' ' ||
      (e.ctrl && (e.key === 'c' || e.key === 'd'))
    ) {
      e.preventDefault()
      onDone(undefined, { display: 'skip' })
      return
    }
    // x: clear the /btw history (keeps only the current answered question)
    if (e.key === 'x' && historyRef.current.length > 0) {
      e.preventDefault()
      setBtwHistory(response && !synthetic ? [{ question, response }] : [])
      historyRef.current = []
      setHistory([])
      return
    }
    // f: fork this exchange, as a background agent when subagent forks are
    // available and as a new session otherwise
    if (e.key === 'f' && response && !synthetic && !remoteSession) {
      e.preventDefault()
      forkingRef.current = true
      setForking(true)
      const extraMessages = [
        createUserMessage({ content: question }),
        createAssistantMessage({ content: response }),
      ]
      const stopForking = () => {
        forkingRef.current = false
        setForking(false)
      }
      if (isForkSubagentEnabled()) {
        void Promise.all([
          import('../../tools/AgentTool/spawnFork.js'),
          import('../../utils/permissions/permissions.js'),
        ])
          .then(([{ spawnForkFromDirective }, { hasPermissionsToUseTool }]) =>
            spawnForkFromDirective(
              question,
              context,
              context.canUseTool ?? hasPermissionsToUseTool,
              extraMessages,
            ),
          )
          .then(forked => {
            if (forked) {
              onDone(
                `${FORK_GLYPH} forked ${forked.name} (${forked.agentId.slice(-4)})`,
                { display: 'system' },
              )
            } else {
              stopForking()
              onDone('Cannot fork before the first conversation turn', {
                display: 'system',
              })
            }
          })
          .catch(err => {
            stopForking()
            onDone(`Failed to fork: ${errorMessage(err)}`)
          })
      } else {
        void import('../branch/branch.js')
          .then(({ branchAndResume }) =>
            branchAndResume(
              context as unknown as Parameters<typeof branchAndResume>[0],
              onDone,
              {
                customTitle: collapseToWidth(`btw: ${question}`, 80),
                extraMessages: extraMessages as unknown as Parameters<
                  typeof branchAndResume
                >[2]['extraMessages'],
              },
            ).then(branched => {
              if (!branched) stopForking()
            }),
          )
          .catch(err => {
            stopForking()
            onDone(`Failed to branch conversation: ${errorMessage(err)}`)
          })
      }
      return
    }
    if (e.key === 'up' || (e.ctrl && e.key === 'p')) {
      e.preventDefault()
      scrollRef.current?.scrollBy(-SCROLL_LINES)
    }
    if (e.key === 'down' || (e.ctrl && e.key === 'n')) {
      e.preventDefault()
      scrollRef.current?.scrollBy(SCROLL_LINES)
    }
  }

  useEffect(() => {
    const abortController = createAbortController()

    async function fetchResponse(): Promise<void> {
      try {
        // An attached remote session answers from its own conversation.
        const remote = getRemoteSessionHandle()
        const result = remote
          ? ((await remote.sendControlRequest({
              subtype: 'side_question',
              question,
            })) as { response?: string; synthetic?: boolean })
          : await runSideQuestion({
              question,
              cacheSafeParams: await buildCacheSafeParams(context),
              parentController: abortController,
              onRetry: retryInfo => {
                if (abortController.signal.aborted) return
                setRetry({
                  ...retryInfo,
                  retryAt: Date.now() + retryInfo.retryInMs,
                })
              },
            })

        if (!abortController.signal.aborted) {
          if (result.response) {
            setResponse(result.response)
            setSynthetic(result.synthetic ?? false)
            // runSideQuestion records local rounds itself
            if (remote && !result.synthetic) {
              appendBtwHistory(question, result.response)
            }
          } else {
            setError('No response received')
          }
        }
      } catch (err) {
        if (!abortController.signal.aborted) {
          setError(errorMessage(err) || 'Failed to get response')
        }
      }
    }

    void fetchResponse()

    return () => {
      abortController.abort()
    }
  }, [question, context])

  const visibleHistory = history.slice(-MAX_VISIBLE_HISTORY)
  const hiddenHistoryCount = history.length - visibleHistory.length
  const historyRows = visibleHistory.length + (hiddenHistoryCount > 0 ? 1 : 0)
  const questionWidth = Math.max(20, columns - 7)
  const maxContentHeight = Math.max(
    5,
    rows - CHROME_ROWS - OUTER_CHROME_ROWS - historyRows,
  )

  return (
    <Box
      flexDirection="column"
      paddingLeft={2}
      marginTop={1}
      tabIndex={0}
      autoFocus
      onKeyDown={handleKeyDown}
    >
      {hiddenHistoryCount > 0 && (
        <Text dimColor>(+{hiddenHistoryCount} earlier /btw)</Text>
      )}
      {visibleHistory.map((entry, i) => (
        <Text key={hiddenHistoryCount + i} dimColor>
          {'/btw '}
          {collapseToWidth(entry.question, questionWidth)}
        </Text>
      ))}
      <Text>
        <Text color="warning" bold>
          /btw{' '}
        </Text>
        <Text dimColor>{collapseToWidth(question, questionWidth)}</Text>
      </Text>
      <Box marginTop={1} marginLeft={2} maxHeight={maxContentHeight}>
        <ScrollBox ref={scrollRef} flexDirection="column" flexGrow={1}>
          {error ? (
            <ErrorText error={error} />
          ) : response ? (
            <Markdown>{response}</Markdown>
          ) : (
            <AnsweringIndicator frame={frame} retry={retry} />
          )}
        </ScrollBox>
      </Box>
      <Box marginTop={1}>
        {forking ? (
          <Text dimColor>Forking…</Text>
        ) : (
          <Text dimColor>
            <Byline>
              {(response || error) && (
                <KeyboardShortcutHint chord={['up', 'down']} action="scroll" />
              )}
              {response && !synthetic && !remoteSession && (
                <KeyboardShortcutHint chord="f" action="fork" />
              )}
              {history.length > 0 && (
                <KeyboardShortcutHint chord="x" action="clear history" />
              )}
              <KeyboardShortcutHint chord="escape" action="close" />
            </Byline>
          </Text>
        )}
      </Box>
    </Box>
  )
}

// Collapses whitespace to single spaces, then truncates to the given width.
function collapseToWidth(text: string, width: number): string {
  return truncateToWidth(text.replace(/\s+/g, ' ').trim(), width)
}

function AnsweringIndicator({
  frame,
  retry,
}: {
  frame: number
  retry: RetryState | null
}): React.ReactNode {
  if (!retry) {
    return (
      <Box>
        <SpinnerGlyph frame={frame} messageColor="warning" />
        <Text color="warning">Answering…</Text>
      </Box>
    )
  }
  const remainingSeconds = Math.max(
    0,
    Math.ceil((retry.retryAt - Date.now()) / 1000),
  )
  return (
    <Box>
      <SpinnerGlyph frame={frame} messageColor="warning" />
      <Text color="warning">{getRetryErrorLabel(retry.status)}</Text>
      <Text dimColor>
        {' · retrying in '}
        {remainingSeconds}
        {'s · attempt '}
        {retry.retryAttempt}/{retry.maxRetries}
      </Text>
    </Box>
  )
}

function getRetryErrorLabel(status: number | undefined): string {
  switch (status) {
    case 429:
      return 'Rate limited'
    case 529:
      return 'API overloaded'
    case 401:
    case 403:
      return 'Authentication failed'
    default:
      return 'API error'
  }
}

/**
 * Build CacheSafeParams for the side question fork.
 *
 * The preferred source is getLastCacheSafeParams — the exact
 * systemPrompt/userContext/systemContext bytes the main thread sent on its
 * last request (captured in stopHooks). Reusing them guarantees a byte-
 * identical prefix and thus a prompt cache hit. We pair these with the
 * current toolUseContext (for thinkingConfig/tools) and current messages
 * (for up-to-date context).
 *
 * Fallback (first turn before stop hooks fire, or prompt-suggestion
 * disabled): rebuild from scratch. This may miss the cache if the main loop
 * applied buildEffectiveSystemPrompt extras (--agent, --system-prompt,
 * --append-system-prompt, coordinator mode).
 */
function stripInProgressAssistantMessage(messages: Message[]): Message[] {
  const last = messages.at(-1)
  if (last?.type === 'assistant' && last.message.stop_reason === null) {
    return messages.slice(0, -1)
  }
  return messages
}

async function buildCacheSafeParams(
  context: ProcessUserInputContext,
): Promise<CacheSafeParams> {
  const forkContextMessages = getMessagesAfterCompactBoundary(
    stripInProgressAssistantMessage(context.messages),
  )
  const saved = getLastCacheSafeParams()
  if (saved) {
    return {
      systemPrompt: saved.systemPrompt,
      userContext: saved.userContext,
      systemContext: saved.systemContext,
      toolUseContext: context,
      forkContextMessages,
    }
  }
  const [rawSystemPrompt, userContext, systemContext] = await Promise.all([
    getSystemPrompt(
      context.options.tools,
      context.options.mainLoopModel,
      [],
    ),
    getUserContext(),
    getSystemContext(context.options.cacheBreakerPhrase),
  ])
  return {
    systemPrompt: asSystemPrompt(rawSystemPrompt),
    userContext,
    systemContext,
    toolUseContext: context,
    forkContextMessages,
  }
}

export async function call(
  onDone: LocalJSXCommandOnDone,
  context: ProcessUserInputContext,
  args: string,
): Promise<React.ReactNode> {
  const question = args?.trim()

  if (!question) {
    onDone('Usage: /btw <your question>', { display: 'system' })
    return null
  }

  saveGlobalConfig(current => ({
    ...current,
    btwUseCount: current.btwUseCount + 1,
  }))

  return (
    <BtwSideQuestion question={question} context={context} onDone={onDone} />
  )
}
