/**
 * `claude ultrareview [target]` handler — launches a cloud review without a
 * registered background task, waits for it to finish and prints the findings.
 * Dynamically imported when the subcommand runs.
 */

import chalk from 'chalk'
import { launchUltrareviewFromSdk } from '../../commands/review/reviewRemote.js'
import { getUltrareviewDurationNote } from '../../commands/review/ultrareviewEnabled.js'
import { REMOTE_REVIEW_PROGRESS_TAG } from '../../constants/xml.js'
import {
  logFeatureBad,
  logFeatureOk,
} from '../../services/analytics/featureHealth.js'
import { initializeGrowthBook } from '../../services/analytics/growthbook.js'
import {
  isPolicyAllowed,
  waitForPolicyLimitsToLoad,
} from '../../services/policyLimits/index.js'
import { extractReviewTagFromLog } from '../../tasks/RemoteAgentTask/RemoteAgentTask.js'
import type { ToolUseContext } from '../../Tool.js'
import { createAbortController } from '../../utils/abortController.js'
import { errorMessage } from '../../utils/errors.js'
import { sleep } from '../../utils/sleep.js'
import { jsonParse } from '../../utils/slowOperations.js'
import { plural } from '../../utils/stringUtils.js'
import { NOOP_TASK_REGISTRY } from '../../utils/task/noopTaskRegistry.js'
import { isTransientNetworkError } from '../../utils/teleport/api.js'
import { pollRemoteSessionEvents } from '../../utils/teleport.js'
import { cliError } from '../exit.js'

const POLL_INTERVAL_MS = 3000
const DEFAULT_TIMEOUT_MINUTES = 30
const MAX_TRANSIENT_ERRORS = 5

const SEVERITY_ICONS: Record<string, string> = {
  normal: '\u{1F534}',
  nit: '\u{1F7E1}',
  pre_existing: '\u{1F7E3}',
}

type ReviewFinding = {
  severity?: string
  file_path?: string
  start_line?: number
  end_line?: number
  pr_comment?: string
}

export async function ultrareviewHandler(
  target: string,
  options: { json?: boolean; timeout?: string },
): Promise<void> {
  const onSigint = () => process.exit(130)
  process.once('SIGINT', onSigint)
  await waitForPolicyLimitsToLoad()
  if (!isPolicyAllowed('allow_remote_sessions')) {
    logFeatureBad('cli_ultrareview', 'cli_ultrareview_policy_disallowed')
    return cliError(
      "Remote sessions are disabled by your organization's policy.",
    )
  }
  await initializeGrowthBook().catch(() => {})
  const requested = Number(options.timeout)
  const timeoutMinutes =
    Number.isFinite(requested) && requested > 0
      ? requested
      : DEFAULT_TIMEOUT_MINUTES
  const abortController = createAbortController()
  const result = await launchUltrareviewFromSdk(target, {
    confirm: true,
    skipTaskRegistration: true,
    context: {
      abortController,
      taskRegistry: NOOP_TASK_REGISTRY,
    } as ToolUseContext,
  })
  if (result.status !== 'launched') {
    const actionLine =
      result.status === 'blocked' && result.actionUrl
        ? `\n  → ${result.actionUrl}`
        : ''
    logFeatureBad('cli_ultrareview', 'cli_ultrareview_launch_failed')
    return cliError(
      `Ultrareview could not launch: ${'message' in result ? result.message : result.body}${actionLine}`,
    )
  }
  writeProgress(result.message)
  writeProgress(`View live progress in the browser: ${result.sessionUrl}`)
  writeProgress(
    `Waiting for findings (${getUltrareviewDurationNote()})…`,
  )
  process.removeListener('SIGINT', onSigint)
  process.once('SIGINT', () => {
    writeProgress(
      `\nCancelled. The remote review is still running — view it at ${result.sessionUrl}`,
    )
    process.exit(130)
  })
  let output: string
  try {
    output = await waitForFindings(
      result.sessionId,
      abortController.signal,
      timeoutMinutes * 60 * 1000,
    )
  } catch (error) {
    logFeatureBad('cli_ultrareview', 'cli_ultrareview_poll_failed')
    return cliError(
      `Ultrareview failed: ${errorMessage(error)}\nSession: ${result.sessionUrl}`,
    )
  }
  const reviewError = getReviewError(output)
  if (options.json) {
    process.stdout.write(output + '\n')
    if (reviewError) {
      logFeatureBad('cli_ultrareview', 'cli_ultrareview_remote_error')
    } else {
      logFeatureOk('cli_ultrareview')
    }
    process.exit(reviewError ? 1 : 0)
  }
  if (reviewError) {
    logFeatureBad('cli_ultrareview', 'cli_ultrareview_remote_error')
    return cliError(
      `Review failed: ${reviewError}\nSession: ${result.sessionUrl}`,
    )
  }
  process.stdout.write(formatFindings(output) + '\n')
  logFeatureOk('cli_ultrareview')
  process.exit(0)
}

/** The `error` field of a JSON object result, or null. */
function getReviewError(output: string): string | null {
  try {
    const parsed = jsonParse(output)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const error = (parsed as { error?: unknown }).error
      if (typeof error === 'string') return error
    }
  } catch {}
  return null
}

/**
 * Polls the remote session until it produces a review, writing progress lines
 * to stderr.
 */
async function waitForFindings(
  sessionId: string,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<string> {
  const deadline = Date.now() + timeoutMs
  let cursor: string | null = null
  let failures = 0
  const events: Parameters<typeof extractReviewTagFromLog>[0] = []
  let lastProgress = ''
  while (Date.now() < deadline) {
    if (signal.aborted) throw new Error('aborted')
    try {
      const response = await pollRemoteSessionEvents(sessionId, cursor)
      cursor = response.lastEventId
      failures = 0
      if (response.sessionStatus === 'archived') {
        if (response.newEvents.length > 0) events.push(...response.newEvents)
        return (
          extractReviewTagFromLog(events) ??
          '{"error":"remote session was archived before producing output"}'
        )
      }
      if (response.newEvents.length > 0) {
        events.push(...response.newEvents)
        for (const event of response.newEvents) {
          if (
            event.type === 'system' &&
            (event.subtype === 'hook_progress' ||
              event.subtype === 'hook_response')
          ) {
            const progress = formatProgress(event.stdout)
            if (progress && progress !== lastProgress) {
              lastProgress = progress
              writeProgress(`  ${progress}`)
            }
          }
        }
        const review = extractReviewTagFromLog(events)
        if (review) return review
      }
    } catch (error) {
      if (signal.aborted || !isTransientNetworkError(error)) throw error
      if (++failures >= MAX_TRANSIENT_ERRORS) {
        throw new Error(
          'lost connection to the remote session after repeated retries',
        )
      }
    }
    await sleep(POLL_INTERVAL_MS, signal)
  }
  throw new Error(
    `remote session exceeded ${Math.round(timeoutMs / 60000)} minutes`,
  )
}

/** The counts in the last progress tag of a hook's stdout, or null. */
function formatProgress(stdout: string): string | null {
  const openTag = `<${REMOTE_REVIEW_PROGRESS_TAG}>`
  const closeTag = `</${REMOTE_REVIEW_PROGRESS_TAG}>`
  const end = stdout.lastIndexOf(closeTag)
  const start = end === -1 ? -1 : stdout.lastIndexOf(openTag, end)
  if (start === -1 || end <= start) return null
  try {
    const progress = jsonParse(stdout.slice(start + openTag.length, end))
    const stage = progress.stage ?? 'running'
    const found = progress.bugs_found ?? 0
    const verified = progress.bugs_verified ?? 0
    const refuted = progress.bugs_refuted ?? 0
    return `${stage} — ${found} found, ${verified} verified, ${refuted} refuted`
  } catch {
    return null
  }
}

/** The bugs.json array as a readable list; other output is returned as is. */
function formatFindings(output: string): string {
  let parsed: unknown
  try {
    parsed = jsonParse(output)
  } catch {
    return output
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    return 'Review complete — no findings.'
  }
  const findings = parsed as ReviewFinding[]
  const count = findings.length
  const lines = [
    chalk.bold(`Review complete — ${count} ${plural(count, 'finding')}`),
    '',
  ]
  for (const finding of findings) {
    const icon = SEVERITY_ICONS[finding.severity ?? 'normal'] ?? '\u{1F534}'
    const filePath = finding.file_path ?? '?'
    const startLine = finding.start_line ?? 0
    const endLine = finding.end_line ?? startLine
    const location =
      startLine === endLine
        ? `${filePath}:${startLine}`
        : `${filePath}:${startLine}-${endLine}`
    const comment = (finding.pr_comment ?? '').trim()
    const headEnd = comment.indexOf('\n\n')
    const head = headEnd === -1 ? comment : comment.slice(0, headEnd)
    const rest = headEnd === -1 ? '' : comment.slice(headEnd + 2)
    lines.push(`${icon} ${chalk.bold(location)}`)
    if (head) lines.push(head)
    if (rest) {
      lines.push('')
      lines.push(rest)
    }
    lines.push('')
  }
  return lines.join('\n').trimEnd()
}

function writeProgress(message: string): void {
  process.stderr.write(chalk.dim(message) + '\n')
}
