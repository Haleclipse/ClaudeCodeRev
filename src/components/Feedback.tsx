import * as React from 'react'
import { useCallback, useEffect, useState } from 'react'
import type { CommandResultDisplay } from '../commands.js'
import type { SurveyFeedbackSource } from '../commands/feedback/surveyFeedbackSource.js'
import { useTerminalSize } from '../hooks/useTerminalSize.js'
import type { KeyboardEvent } from '../ink/events/keyboard-event.js'
import { Box, Text } from '../ink.js'
import { useKeybinding } from '../keybindings/useKeybinding.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'
import { queryHaiku } from '../services/api/claude.js'
import { startsWithApiErrorPrefix } from '../services/api/errors.js'
import {
  type FeedbackScope,
  getSanitizedErrorLogs,
  saveFeedbackBundle,
  submitFeedbackReport,
} from '../services/feedback.js'
import type { Message } from '../types/message.js'
import { openBrowser } from '../utils/browser.js'
import { logForDebugging } from '../utils/debug.js'
import { env } from '../utils/env.js'
import { isAbortError } from '../utils/errors.js'
import type { FileStateCache } from '../utils/fileStateCache.js'
import { type GitRepoState, getGitState, getIsGit } from '../utils/git.js'
import { logError } from '../utils/log.js'
import { redact } from '../utils/redact.js'
import { jsonStringify } from '../utils/slowOperations.js'
import { firstLineOf } from '../utils/stringUtils.js'
import { asSystemPrompt } from '../utils/systemPromptType.js'
import { ConfigurableShortcutHint } from './ConfigurableShortcutHint.js'
import { Select } from './CustomSelect/select.js'
import { Byline } from './design-system/Byline.js'
import { Dialog } from './design-system/Dialog.js'
import { ErrorText } from './design-system/ErrorText.js'
import { KeyboardShortcutHint } from './design-system/KeyboardShortcutHint.js'
import { StatusIcon } from './design-system/StatusIcon.js'
// Side-effect import; no visible usage.
import './feedbackDeps.js'
import TextInput from './TextInput.js'

// This value was determined experimentally by testing the URL length limit
const GITHUB_URL_LIMIT = 7250
const GITHUB_ISSUES_REPO_URL =
  "external" === 'ant'
    ? 'https://github.com/anthropics/claude-cli-internal/issues'
    : 'https://github.com/anthropics/claude-code/issues'

type Props = {
  abortSignal: AbortSignal
  messages: Message[]
  initialDescription?: string
  onDone(result: string, options?: { display?: CommandResultDisplay }): void
  backgroundTasks?: {
    [taskId: string]: {
      type: string
      identity?: { agentId: string }
      messages?: Message[]
    }
  }
  /**
   * 'bundle': write a local archive instead of uploading the report.
   * 'share': wording for a shareable link, no scope step and no git metadata;
   * no caller passes it
   */
  mode?: 'post' | 'bundle' | 'share'
  // Read only by the gated node below the done step
  readFileState?: FileStateCache
  // Set when a survey follow-up opened the dialog; sent with the report
  surveyFeedbackSource?: SurveyFeedbackSource
}

type Step = 'userInput' | 'scope' | 'consent' | 'submitting' | 'done'

// What the consent step says the chosen scope includes
const SCOPE_DESCRIPTIONS: Record<FeedbackScope, string> = {
  session: 'this session only',
  day: 'this session + this project\u2019s other sessions from the last 24 hours',
  week: 'this session + this project\u2019s other sessions from the last 7 days',
}

const SCOPE_OPTIONS: { label: string; value: FeedbackScope }[] = [
  { label: 'This session only', value: 'session' },
  { label: 'This session + the last 24 hours', value: 'day' },
  { label: 'This session + the last 7 days', value: 'week' },
]

// The consent and submitting wording of each mode
const MODE_TEXT: Record<
  NonNullable<Props['mode']>,
  {
    consentAction: string
    consentIntro: string
    consentFooter: string
    submitting: string
  }
> = {
  post: {
    consentAction: 'submit',
    consentIntro: 'This report will include:',
    consentFooter:
      'We may use these to debug related issues and improve Claude Code.',
    submitting: 'Submitting report…',
  },
  bundle: {
    consentAction: 'save',
    consentIntro: 'An archive will be saved to disk containing:',
    consentFooter:
      'Nothing leaves this machine until you send the bundle file. Secrets (API keys, tokens, credentials) are redacted before writing.',
    submitting: 'Saving bundle…',
  },
  share: {
    consentAction: 'share',
    consentIntro: 'This shared conversation will include:',
    consentFooter:
      'A shareable link will be created so you can post the conversation for debugging and support.',
    submitting: 'Uploading share…',
  },
}

export function Feedback({
  abortSignal,
  messages,
  initialDescription,
  onDone,
  backgroundTasks = {},
  mode = 'post',
  readFileState,
  surveyFeedbackSource,
}: Props): React.ReactNode {
  'use no memo'

  const [step, setStep] = useState<Step>('userInput')
  const [cursorOffset, setCursorOffset] = useState(0)
  const [description, setDescription] = useState(initialDescription ?? '')
  // The feedback ID of an upload, the bundle ID of a local archive
  const [feedbackId, setFeedbackId] = useState<string | null>(null)
  const [bundlePath, setBundlePath] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [envInfo, setEnvInfo] = useState<{
    isGit: boolean
    gitState: GitRepoState | null
  }>({ isGit: false, gitState: null })
  const [title, setTitle] = useState<string | null>(null)
  const [scope, setScope] = useState<FeedbackScope>('session')
  const textInputColumns = useTerminalSize().columns - 4
  // On: no GitHub issue title is generated and the done step shows a
  // reference ID instead of offering to draft an issue
  const skipGitHub = getFeatureValue_CACHED_MAY_BE_STALE(
    'tengu_amber_lynx',
    false,
  )

  useEffect(() => {
    async function loadEnvInfo() {
      const isGit = await getIsGit()
      let gitState: GitRepoState | null = null
      if (isGit) {
        gitState = await getGitState()
      }
      setEnvInfo({ isGit, gitState })
    }
    void loadEnvInfo()
  }, [])

  const submitReport = useCallback(async () => {
    setStep('submitting')
    setError(null)
    setFeedbackId(null)

    if (mode === 'bundle') {
      const bundle = await saveFeedbackBundle({
        messages,
        description,
        surface: 'cli',
        scope,
        backgroundTasks,
        surveyFeedbackSource,
      })
      if (bundle.success) {
        setFeedbackId(bundle.bundleId)
        setBundlePath(bundle.zipPath)
        setStep('done')
      } else {
        setError(
          `Couldn't save the feedback bundle to disk: ${bundle.error}`,
        )
        setStep('userInput')
      }
      return
    }

    const [result, t] = await Promise.all([
      submitFeedbackReport({
        messages,
        description,
        surface: 'cli',
        scope,
        backgroundTasks,
        signal: abortSignal,
        surveyFeedbackSource,
      }),
      skipGitHub
        ? Promise.resolve(null)
        : generateTitle(description, abortSignal),
    ])

    setTitle(t)

    if (result.success) {
      setFeedbackId(result.feedbackId)
      setStep('done')
    } else {
      if (result.isZdrOrg) {
        setError(
          'Feedback collection is not available for organizations with custom data retention policies.',
        )
      } else if (result.failureReason === 'auth_error') {
        setError("Couldn't send feedback: not signed in. Run /login, then retry.")
      } else {
        const cause = result.statusCode
          ? ` (server returned ${result.statusCode})`
          : result.failureReason === 'timeout'
            ? ' (request timed out)'
            : result.failureReason === 'network_error'
              ? " (couldn't reach the service)"
              : ''
        setError(
          `Couldn't send feedback${cause}. If it keeps failing, you can file at ${GITHUB_ISSUES_REPO_URL} instead.`,
        )
      }
      // Stay on userInput step so user can retry with their content preserved
      setStep('userInput')
    }
  }, [
    description,
    messages,
    skipGitHub,
    backgroundTasks,
    abortSignal,
    mode,
    scope,
  ])

  // Handle cancel - this will be called by Dialog's automatic Esc handling
  const handleCancel = useCallback(() => {
    onDone('Feedback / bug report cancelled', { display: 'system' })
  }, [onDone])

  // Referenced only by the gated node below the done step
  const finish = useCallback(() => {
    setStep('done')
  }, [])
  const failWith = useCallback((message: string) => {
    setError(message)
    setStep('userInput')
  }, [])

  // During text input, use Settings context where only Escape (not 'n') triggers confirm:no.
  // This allows typing 'n' in the text field while still supporting Escape to cancel.
  useKeybinding('confirm:no', handleCancel, {
    context: 'Settings',
    isActive: step === 'userInput',
  })

  // Done, or failed outside the input step: any key closes the dialog
  // (Esc included, so Dialog's own cancel is off). In 'share' mode the done
  // step ignores keys
  const isFinished = step === 'done' || (error && step !== 'userInput')

  function handleKeyDown(e: KeyboardEvent): void {
    if (e.ctrl || e.meta) return
    // Allow any key press to close the dialog when done or when there's an error
    // ('share' ignores keys when done)
    if (step === 'done') {
      e.preventDefault()
      if (mode === 'share') return
      if (!skipGitHub && e.key === 'return' && title) {
        // Open GitHub issue URL when Enter is pressed
        const issueUrl = createGitHubIssueUrl(
          feedbackId ?? '',
          title,
          description,
          getSanitizedErrorLogs(),
        )
        void openBrowser(issueUrl)
      }
      if (error) {
        onDone('Error submitting feedback / bug report', {
          display: 'system',
        })
      } else if (mode === 'bundle' && bundlePath) {
        onDone(`Feedback bundle saved to \`${bundlePath}\``, {
          display: 'system',
        })
      } else {
        onDone('Feedback / bug report submitted', { display: 'system' })
      }
      return
    }

    // When in userInput step with error, allow user to edit and retry
    // (don't close on any keypress - they can still press Esc to cancel)
    if (error && step !== 'userInput') {
      e.preventDefault()
      onDone('Error submitting feedback / bug report', {
        display: 'system',
      })
      return
    }

    if (step === 'consent') {
      if (e.key === 'left') {
        e.preventDefault()
        setStep(mode === 'share' ? 'userInput' : 'scope')
        return
      }
      if (e.key === 'return' || e.key === ' ') {
        e.preventDefault()
        void submitReport()
      }
    }
  }

  return (
    <Box
      flexDirection="column"
      tabIndex={0}
      autoFocus
      onKeyDown={handleKeyDown}
    >
      <Dialog
        title="Submit Feedback / Bug Report"
        onCancel={handleCancel}
        isCancelActive={
          step !== 'userInput' &&
          !isFinished &&
          !(mode === 'share' && step === 'submitting')
        }
        hideInputGuide={step === 'submitting' || step === 'done'}
        inputGuide={
          step === 'userInput' ? (
            <Byline>
              <KeyboardShortcutHint chord="enter" action="continue" />
              <ConfigurableShortcutHint
                action="confirm:no"
                context="Confirmation"
                fallback="Esc"
                description="cancel"
              />
            </Byline>
          ) : step === 'scope' ? (
            <Byline>
              <KeyboardShortcutHint chord="enter" action="choose" />
              <ConfigurableShortcutHint
                action="confirm:no"
                context="Confirmation"
                fallback="Esc"
                description="cancel"
              />
            </Byline>
          ) : step === 'consent' ? (
            <Byline>
              <KeyboardShortcutHint
                chord="enter"
                action={MODE_TEXT[mode].consentAction}
              />
              <KeyboardShortcutHint chord="left" action="change" />
              <ConfigurableShortcutHint
                action="confirm:no"
                context="Confirmation"
                fallback="Esc"
                description="cancel"
              />
            </Byline>
          ) : null
        }
      >
        {step === 'userInput' && (
          <Box flexDirection="column" gap={1}>
            <Text>Describe the issue below:</Text>
            <TextInput
              value={description}
              onChange={value => {
                setDescription(value)
                // Clear error when user starts editing to allow retry
                if (error) {
                  setError(null)
                }
              }}
              columns={textInputColumns}
              onSubmit={() => {
                setError(null)
                setStep(mode === 'share' ? 'consent' : 'scope')
              }}
              onExitMessage={() =>
                onDone('Feedback cancelled', { display: 'system' })
              }
              cursorOffset={cursorOffset}
              onChangeCursorOffset={setCursorOffset}
              showCursor
            />
            {error && (
              <Box flexDirection="column" gap={1}>
                <ErrorText error={error} />
                <Text dimColor>
                  Edit and press Enter to retry, or Esc to cancel
                </Text>
              </Box>
            )}
          </Box>
        )}

        {step === 'scope' && (
          <Box flexDirection="column" gap={1}>
            <Text>How much session history should we include?</Text>
            <Select
              options={SCOPE_OPTIONS}
              defaultFocusValue={scope}
              onChange={value => {
                setScope(value)
                setStep('consent')
              }}
              onCancel={handleCancel}
            />
          </Box>
        )}

        {step === 'consent' && (
          <Box flexDirection="column">
            <Text>{MODE_TEXT[mode].consentIntro}</Text>
            <Box marginLeft={2} flexDirection="column">
              <Text>
                - Your feedback / bug description:{' '}
                <Text dimColor>{description}</Text>
              </Text>
              <Text>
                - Environment info:{' '}
                <Text dimColor>
                  {env.platform}, {env.terminal}, v{MACRO.VERSION}
                </Text>
              </Text>
              {mode !== 'share' && envInfo.gitState && (
                <Text>
                  - Git repo metadata:{' '}
                  <Text dimColor>
                    {envInfo.gitState.branchName}
                    {envInfo.gitState.commitHash
                      ? `, ${envInfo.gitState.commitHash.slice(0, 7)}`
                      : ''}
                    {envInfo.gitState.remoteUrl
                      ? ` @ ${envInfo.gitState.remoteUrl}`
                      : ''}
                    {!envInfo.gitState.isHeadOnRemote && ', not synced'}
                    {!envInfo.gitState.isClean && ', has local changes'}
                  </Text>
                </Text>
              )}
              <Text>
                - Session transcript:{' '}
                <Text dimColor>
                  {mode === 'share'
                    ? SCOPE_DESCRIPTIONS.session
                    : SCOPE_DESCRIPTIONS[scope]}
                </Text>
              </Text>
            </Box>
            <Box marginTop={1}>
              <Text wrap="wrap" dimColor>
                {MODE_TEXT[mode].consentFooter}
              </Text>
            </Box>
          </Box>
        )}

        {step === 'submitting' && (
          <Box flexDirection="row" gap={1}>
            <Text>{MODE_TEXT[mode].submitting}</Text>
          </Box>
        )}

        {step === 'done' && mode === 'bundle' && (
          <Box flexDirection="column">
            <Text color="success">
              <StatusIcon status="success" withSpace />
              Feedback bundle saved
            </Text>
            {bundlePath && (
              <Box marginTop={1} flexDirection="column">
                <Text>
                  Bundle: <Text dimColor>{bundlePath}</Text>
                </Text>
                <Text>
                  Reference ID: <Text dimColor>{feedbackId}</Text>
                </Text>
                <Box marginTop={1}>
                  <Text wrap="wrap">
                    Send this file to your Anthropic account representative or
                    attach it to your support request.
                  </Text>
                </Box>
              </Box>
            )}
            <Box marginTop={1}>
              <Text dimColor>Press any key to close</Text>
            </Box>
          </Box>
        )}

        {step === 'done' &&
          mode === 'post' &&
          (skipGitHub ? (
            <Box flexDirection="column">
              {error ? (
                <ErrorText error={error} />
              ) : (
                <Text color="success">
                  <StatusIcon status="success" withSpace />
                  Feedback sent
                </Text>
              )}
              {feedbackId && (
                <>
                  <Box marginTop={1}>
                    <Text>
                      Reference ID: <Text dimColor>{feedbackId}</Text>
                    </Text>
                  </Box>
                  <Box marginTop={1}>
                    <Text wrap="wrap">
                      If you&apos;re working with Anthropic support, please
                      include the ID above.
                    </Text>
                  </Box>
                </>
              )}
              <Box marginTop={1}>
                <Text dimColor italic>
                  Any key to close
                </Text>
              </Box>
            </Box>
          ) : (
            <Box flexDirection="column">
              {error ? (
                <ErrorText error={error} />
              ) : (
                <Text color="success">Thank you for your report!</Text>
              )}
              {feedbackId && <Text dimColor>Feedback ID: {feedbackId}</Text>}
              <Box marginTop={1}>
                <Text dimColor italic>
                  <Byline>
                    <KeyboardShortcutHint
                      chord="enter"
                      action="open GitHub issue"
                    />
                    <Text>any key to close</Text>
                  </Byline>
                </Text>
              </Box>
            </Box>
          ))}

        {/* Gated; contents not visible. The element and its props are placeholders
            that keep the two callbacks and readFileState referenced. */}
        {(false as any) ? (
          <ink-box
            values={[
              backgroundTasks,
              description,
              messages,
              mode,
              onDone,
              readFileState,
              step,
            ]}
            onFinish={finish}
            onFail={failWith}
          />
        ) : null}
      </Dialog>
    </Box>
  )
}

export function createGitHubIssueUrl(
  feedbackId: string,
  title: string,
  description: string,
  errors: Array<{
    error?: string
    timestamp?: string
  }>,
): string {
  const sanitizedTitle = redact(title)
  const sanitizedDescription = redact(description)

  const bodyPrefix =
    `**Bug Description**\n${sanitizedDescription}\n\n` +
    `**Environment Info**\n` +
    `- Platform: ${env.platform}\n` +
    `- Terminal: ${env.terminal}\n` +
    `- Version: ${MACRO.VERSION || 'unknown'}\n` +
    `- Feedback ID: ${feedbackId}\n` +
    `\n**Errors**\n\`\`\`json\n`
  const errorSuffix = `\n\`\`\`\n`
  const errorsJson = jsonStringify(errors)

  const baseUrl = `${GITHUB_ISSUES_REPO_URL}/new?title=${encodeURIComponent(sanitizedTitle)}&labels=user-reported,bug&body=`
  const truncationNote = `\n**Note:** Content was truncated.\n`

  const encodedPrefix = encodeURIComponent(bodyPrefix)
  const encodedSuffix = encodeURIComponent(errorSuffix)
  const encodedNote = encodeURIComponent(truncationNote)
  const encodedErrors = encodeURIComponent(errorsJson)

  // Calculate space available for errors
  const spaceForErrors =
    GITHUB_URL_LIMIT -
    baseUrl.length -
    encodedPrefix.length -
    encodedSuffix.length -
    encodedNote.length

  // If description alone exceeds limit, truncate everything
  if (spaceForErrors <= 0) {
    const ellipsis = encodeURIComponent('…')
    const buffer = 50 // Extra safety margin
    const maxEncodedLength =
      GITHUB_URL_LIMIT -
      baseUrl.length -
      ellipsis.length -
      encodedNote.length -
      buffer
    const fullBody = bodyPrefix + errorsJson + errorSuffix
    let encodedFullBody = encodeURIComponent(fullBody)

    if (encodedFullBody.length > maxEncodedLength) {
      encodedFullBody = encodedFullBody.slice(0, maxEncodedLength)
      // Don't cut in middle of %XX sequence
      const lastPercent = encodedFullBody.lastIndexOf('%')
      if (lastPercent >= encodedFullBody.length - 2) {
        encodedFullBody = encodedFullBody.slice(0, lastPercent)
      }
    }

    return baseUrl + encodedFullBody + ellipsis + encodedNote
  }

  // If errors fit, no truncation needed
  if (encodedErrors.length <= spaceForErrors) {
    return baseUrl + encodedPrefix + encodedErrors + encodedSuffix
  }

  // Truncate errors to fit (prioritize keeping description)
  // Slice encoded errors directly, then trim to avoid cutting %XX sequences
  const ellipsis = encodeURIComponent('…')
  const buffer = 50 // Extra safety margin
  let truncatedEncodedErrors = encodedErrors.slice(
    0,
    spaceForErrors - ellipsis.length - buffer,
  )
  // If we cut in middle of %XX, back up to before the %
  const lastPercent = truncatedEncodedErrors.lastIndexOf('%')
  if (lastPercent >= truncatedEncodedErrors.length - 2) {
    truncatedEncodedErrors = truncatedEncodedErrors.slice(0, lastPercent)
  }

  return (
    baseUrl +
    encodedPrefix +
    truncatedEncodedErrors +
    ellipsis +
    encodedSuffix +
    encodedNote
  )
}

async function generateTitle(
  description: string,
  abortSignal: AbortSignal,
): Promise<string> {
  try {
    const response = await queryHaiku({
      systemPrompt: asSystemPrompt([
        'Generate a concise, technical issue title (max 80 chars) for a public GitHub issue based on this bug report for Claude Code.',
        'Claude Code is an agentic coding CLI based on the Anthropic API.',
        'The title should:',
        '- Include the type of issue [Bug] or [Feature Request] as the first thing in the title',
        '- Be concise, specific and descriptive of the actual problem',
        '- Use technical terminology appropriate for a software issue',
        '- For error messages, extract the key error (e.g., "Missing Tool Result Block" rather than the full message)',
        '- Be direct and clear for developers to understand the problem',
        '- If you cannot determine a clear issue, use "Bug Report: [brief description]"',
        '- Any LLM API errors are from the Anthropic API, not from any other model provider',
        'Your response will be directly used as the title of the Github issue, and as such should not contain any other commentary or explaination',
        'Examples of good titles include: "[Bug] Auto-Compact triggers to soon", "[Bug] Anthropic API Error: Missing Tool Result Block", "[Bug] Error: Invalid Model Name for Opus"',
      ]),
      userPrompt: description,
      signal: abortSignal,
      options: {
        hasAppendSystemPrompt: false,
        toolChoice: undefined,
        isNonInteractiveSession: false,
        agents: [],
        querySource: 'feedback',
        mcpTools: [],
      },
    })

    const title =
      response.message.content[0]?.type === 'text'
        ? response.message.content[0].text
        : 'Bug Report'

    // Check if the title contains an API error message
    if (startsWithApiErrorPrefix(title)) {
      return createFallbackTitle(description)
    }

    return title
  } catch (error) {
    // If there's any error in title generation, use a fallback title
    if (isAbortError(error)) {
      logForDebugging(
        'Feedback title generation via Haiku aborted, using fallback',
        { level: 'debug' },
      )
    } else {
      logError(error)
    }
    return createFallbackTitle(description)
  }
}

function createFallbackTitle(description: string): string {
  // Create a safe fallback title based on the bug description

  // Try to extract a meaningful title from the first line
  const firstLine = firstLineOf(description)

  // If the first line is very short, use it directly
  if (firstLine.length <= 60 && firstLine.length > 5) {
    return firstLine
  }

  // For longer descriptions, create a truncated version
  // Truncate at word boundaries when possible
  let truncated = firstLine.slice(0, 60)
  if (firstLine.length > 60) {
    // Find the last space before the 60 char limit
    const lastSpace = truncated.lastIndexOf(' ')
    if (lastSpace > 30) {
      // Only trim at word if we're not cutting too much
      truncated = truncated.slice(0, lastSpace)
    }
    truncated += '...'
  }

  return truncated.length < 10 ? 'Bug Report' : truncated
}
