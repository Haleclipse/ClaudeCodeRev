import figures from 'figures'
import {
  getIsNonInteractiveSession,
  getSessionId,
  isReplBridgeActive,
  setScheduledTasksEnabled,
} from 'src/bootstrap/state.js'
import { getReplBridgeHandle } from 'src/bridge/replBridgeHandle.js'
import { setPrSubscription } from '../../bridge/githubPrSubscription.js'
import { getOauthConfig } from '../../constants/oauth.js'
import { getRemoteSessionUrl } from '../../constants/product.js'
// Side-effect import; no visible usage.
import '../../services/analytics/growthbook.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import { createTaskStateBase, generateTaskId } from '../../Task.js'
// Side-effect import; no visible usage.
import '../../tasks/InProcessTeammateTask/InProcessTeammateTask.js'
import {
  type InProcessTeammateTaskState,
  isInProcessTeammateTask,
} from '../../tasks/InProcessTeammateTask/types.js'
import {
  checkRemoteAgentEligibility,
  formatPreconditionError,
  registerRemoteAgentTask,
} from '../../tasks/RemoteAgentTask/RemoteAgentTask.js'
import { CRON_DELETE_TOOL_NAME } from '../../tools/ScheduleCronTool/prompt.js'
import type { LocalJSXCommandContext } from '../../types/command.js'
import { createAbortController } from '../../utils/abortController.js'
import { getClaudeAIOAuthTokens } from '../../utils/auth.js'
// Side-effect import; no visible usage.
import '../../utils/config.js'
import { getPermissionContext } from '../../utils/contextLayers.js'
import { addCronTask, listAllCronTasks } from '../../utils/cronTasks.js'
import { getCwd } from '../../utils/cwd.js'
import { errorMessage } from '../../utils/errors.js'
import { execFileNoThrowWithCwd } from '../../utils/execFileNoThrow.js'
import {
  findGitRoot,
  getBranch,
  getDefaultBranch,
  hasUnpushedCommits,
} from '../../utils/git.js'
import { jsonParse } from '../../utils/slowOperations.js'
import { startInProcessTeammate } from '../../utils/swarm/inProcessRunner.js'
import { teammatePermissionMode } from '../../utils/swarm/spawnInProcess.js'
import { createTeammateContext } from '../../utils/teammateContext.js'
import { archiveRemoteSession, teleportToRemote } from '../../utils/teleport.js'

type Phase = 'checking' | 'spawning' | 'subscribing' | 'spawning-local'

export const PHASE_MESSAGES: Record<Phase, string> = {
  checking: 'Detecting open PR for current branch…',
  spawning: 'Spawning remote autofix session…',
  subscribing: 'Turning on autofix…',
  'spawning-local': 'Spawning background autofix agent…',
}

export type AutofixPrProgress = {
  step: Phase
  prInfo?: { ref: string; url: string }
}

export type AutofixPrResult =
  | {
      kind: 'ok'
      message: string
      display?: 'system'
      /** The monitor agent runs in this Remote Control session */
      isRemoteControl?: boolean
    }
  | { kind: 'error'; message: string; code: string }
  | { kind: 'cancelled' }

type RepoRef = { owner: string; repo: string; host: string }

type AutofixPrInput = {
  prNumber?: number
  target?: string
  freeformPrompt?: string
  /** Repository directory; defaults to the current working directory */
  repoPath?: string
  /** A PR of this repository, which need not be the one in repoPath */
  repoRef?: RepoRef
  /** Named in the default prompt as custom autofix instructions */
  skills?: string[]
}

type AutofixPrOptions = {
  signal: AbortSignal
  onProgress?: (progress: AutofixPrProgress) => void
}

export async function launchAutofixPrFromPrompt(
  args: string,
  context: LocalJSXCommandContext,
  options: AutofixPrOptions,
): Promise<AutofixPrResult> {
  let input: AutofixPrInput
  // Nothing reads this
  let stopRequested: boolean
  stopRequested = args === 'stop' || args === 'off'
  input = { freeformPrompt: args }
  return launchAutofixPr(input, context, options)
}

async function launchAutofixPr(
  input: AutofixPrInput,
  context: LocalJSXCommandContext,
  { signal, onProgress }: AutofixPrOptions,
): Promise<AutofixPrResult> {
  logEvent('tengu_autofix_pr_started', {
    action:
      'start' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    has_pr_number: String(
      input.prNumber !== undefined,
    ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    has_repo_path: String(
      input.repoPath !== undefined,
    ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    has_repo_ref: String(
      input.repoRef !== undefined,
    ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
  const { prNumber, target, freeformPrompt, repoPath, repoRef } = input,
    skills = input.skills ?? []
  try {
    // With repoRef the local branch state is not read
    const [branch, defaultBranch, eligibility, unpushed] = repoRef
      ? [
          undefined,
          undefined,
          await checkRemoteAgentEligibility({ cwd: repoPath }),
          false,
        ]
      : await Promise.all([
          getBranch(repoPath),
          getDefaultBranch(repoPath),
          checkRemoteAgentEligibility({ cwd: repoPath }),
          hasUnpushedCommits(repoPath),
        ])
    if (prNumber === undefined && !repoRef && branch === defaultBranch)
      return autofixPrFailed(
        `cannot run on the default branch (${defaultBranch}). Check out a feature branch first.`,
        'on_default_branch',
      )
    if (!eligibility.eligible) {
      const reasons = eligibility.errors.map(formatPreconditionError).join('\n')
      return autofixPrFailed(
        `can't start autofix —\n${reasons}`,
        'not_eligible',
      )
    }

    const mode = 'auto' as 'auto' | 'remote_control' | 'current_session'
    let route: 'remote_control' | 'current_session' | 'remote_session'
    if (repoRef) {
      route = 'remote_session'
    } else {
      const sameRepo =
        !repoPath || findGitRoot(repoPath) === findGitRoot(getCwd())
      if (
        sameRepo &&
        mode === 'remote_control' &&
        canMonitorLocally(eligibility)
      ) {
        route = 'remote_control'
      } else if (sameRepo && mode === 'current_session') {
        route = 'current_session'
      } else {
        route = 'remote_session'
      }
    }
    const monitorLocally = route === 'remote_control'

    const ghArgs = ['pr', 'view']
    if (prNumber !== undefined) ghArgs.push(String(prNumber))
    if (repoRef) ghArgs.push('-R', formatRepoRef(repoRef))
    ghArgs.push('--json', 'number,state,url,headRefName')
    const {
      stdout,
      code,
      error: ghError,
    } = await execFileNoThrowWithCwd('gh', ghArgs, {
      timeout: 10_000,
      preserveOutputOnError: true,
      abortSignal: signal,
      cwd: repoPath,
    })
    if (signal.aborted) return autofixPrCancelled()
    if (code !== 0 || !stdout.trim()) {
      if (ghError?.includes('ENOENT'))
        return autofixPrFailed(
          'gh CLI is required but not found.',
          'gh_not_found',
        )
      if (ghError)
        return autofixPrFailed(`gh pr view failed: ${ghError}`, 'gh_failed')
      return autofixPrFailed(
        prNumber !== undefined
          ? `couldn't find PR #${prNumber}${repoRef ? ` in ${formatRepoRef(repoRef)}` : ' in this repo'}.`
          : `no open PR found for branch "${branch}"${repoPath ? ` in ${repoPath}` : ''}. Create a PR first, then retry.`,
        'no_open_pr',
      )
    }

    let number: number
    let owner: string
    let repo: string
    let prUrl: string
    let headBranch: string
    try {
      const view = jsonParse(stdout) as {
        number: number
        state: string
        url: string
        headRefName: string
      }
      if (view.state === 'MERGED' || view.state === 'CLOSED')
        return autofixPrFailed(
          `PR #${view.number} is ${view.state.toLowerCase()}. Autofix requires an open PR.`,
          'pr_not_open',
        )
      const match = view.url.match(/\/([^/]+)\/([^/]+)\/pull\//)
      if (!match || !match[1] || !match[2])
        return autofixPrFailed(
          `unexpected PR URL format: ${view.url}`,
          'bad_pr_url',
        )
      number = view.number
      owner = match[1]
      repo = match[2]
      prUrl = view.url
      headBranch =
        prNumber === undefined && branch ? branch : view.headRefName
    } catch {
      return autofixPrFailed(
        `no open PR found for branch "${branch}"${repoPath ? ` in ${repoPath}` : ''}. Create a PR first, then retry.`,
        'no_open_pr',
      )
    }

    const repoName = `${owner}/${repo}`
    const prRef = `${repoName}#${number}`
    onProgress?.({ step: 'checking', prInfo: { ref: prRef, url: prUrl } })
    const skillsHint =
      skills.length > 0
        ? ` Run ${skills.join(' and ')} for custom instructions on how to autofix.`
        : ''
    if (route === 'current_session') {
      const outcome = await monitorPrInCurrentSession(
        prRef,
        repoName,
        number,
        skillsHint,
      )
      const warnings: string[] = []
      if (unpushed)
        warnings.push(
          'WARNING: You have unpushed local commits, run git push so the PR reflects them',
        )
      if (getIsNonInteractiveSession())
        warnings.push(
          'Note: this is a non-interactive session — the poll cron only fires while this process stays alive. For one-shot `-p` runs, use `remote` instead.',
        )
      logEvent('tengu_autofix_pr_result', {
        result:
          'success_current_session' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      return warnings.length > 0 && outcome.kind === 'ok'
        ? {
            ...outcome,
            message: `${outcome.message}\n\n${warnings.join('\n')}`,
          }
        : outcome
    }
    const initialMessage =
      freeformPrompt ||
      (monitorLocally
        ? `You're monitoring PR #${number} in ${repoName}. Wait for CI failures or review comments to arrive as notifications, then investigate and push fixes directly to the PR branch.${skillsHint} Do not check the PR now — just acknowledge you're ready and complete this turn.`
        : `You're monitoring PR #${number} in ${repoName}. When CI failures or review comments arrive as notifications, investigate and push fixes directly to the PR branch.${skillsHint} Start by checking the current PR status.`)
    if (monitorLocally) {
      onProgress?.({ step: 'spawning-local' })
      const handle = getReplBridgeHandle()
      if (!handle)
        return autofixPrFailed(
          'Remote Control disconnected before subscribe.',
          'rc_disconnected',
        )
      const monitored = handle
        .getPRWebhookTargets()
        .find(t => t.repo === repoName && t.prNumber === number)
      if (monitored) {
        const task = context.taskRegistry.get(monitored.agentId)
        if (isInProcessTeammateTask(task) && task.status === 'running') {
          logEvent('tengu_autofix_pr_result', {
            result:
              'success_rc' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          })
          return {
            kind: 'ok',
            display: 'system',
            isRemoteControl: true,
            message: `Already monitoring ${prRef} in background`,
          }
        }
      }
      const teammate = startAutofixPrTeammate(
        initialMessage,
        prRef,
        number,
        context,
      )
      if (signal.aborted) {
        teammate.abortController.abort()
        return autofixPrCancelled()
      }
      const subscribed = await handle.subscribePR(
        repoName,
        number,
        teammate.taskId,
      )
      if (signal.aborted) {
        teammate.abortController.abort()
        if (subscribed) void handle.unsubscribePR(repoName, number)
        return autofixPrCancelled()
      }
      if (!subscribed) {
        teammate.abortController.abort()
        return autofixPrFailed(
          "couldn't subscribe the Remote Control session to PR events.",
          'rc_subscribe_failed',
        )
      }
      const warnings: string[] = []
      if (unpushed)
        warnings.push(
          'WARNING: You have unpushed local commits, run git push so the PR reflects them',
        )
      const warningText =
        warnings.length > 0 ? '\n\n' + warnings.join('\n') : ''
      logEvent('tengu_autofix_pr_result', {
        result:
          'success_rc' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      return {
        kind: 'ok',
        display: 'system',
        isRemoteControl: true,
        message: `Monitoring ${prRef} in background${warningText}`,
      }
    }
    // A PR already being monitored by a remote session is not given a second one
    const existing = Object.values(context.taskRegistry.all()).find(
      task =>
        task.type === 'remote_agent' &&
        task.remoteTaskType === 'autofix-pr' &&
        task.status === 'running' &&
        task.remoteTaskMetadata?.owner === owner &&
        task.remoteTaskMetadata?.repo === repo &&
        task.remoteTaskMetadata?.prNumber === number,
    )
    if (existing?.type === 'remote_agent') {
      logEvent('tengu_autofix_pr_result', {
        result:
          'success' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      return {
        kind: 'ok',
        message: `Already monitoring ${prRef} in a remote session\n  ${figures.arrowRight} ${getRemoteSessionUrl(existing.sessionId, undefined, { from: 'cli' })}`,
      }
    }
    onProgress?.({ step: 'spawning' })
    let createError: string | undefined
    const session = await teleportToRemote({
      initialMessage,
      source: 'autofix_pr',
      branchName: headBranch,
      reuseOutcomeBranch: headBranch,
      title: `Autofix PR: ${owner}/${repo}#${number} (${headBranch})`,
      useDefaultEnvironment: true,
      signal,
      githubPr: { owner, repo, number },
      cwd: repoPath,
      sourceUrl: repoRef
        ? `https://${repoRef.host}/${repoRef.owner}/${repoRef.repo}`
        : undefined,
      onBundleFail: msg => {
        createError = msg
      },
    })
    if (signal.aborted) {
      if (session) void archiveRemoteSession(session.id)
      return autofixPrCancelled()
    }
    if (!session)
      return autofixPrFailed(
        createError ?? 'remote session creation failed.',
        'session_create_failed',
      )

    onProgress?.({ step: 'subscribing' })
    const subscribed = await setPrSubscription(
      'subscribe',
      session.id,
      `${owner}/${repo}`,
      number,
      getOauthConfig().BASE_API_URL,
      () => getClaudeAIOAuthTokens()?.accessToken,
    )
    if (signal.aborted) {
      void archiveRemoteSession(session.id)
      return autofixPrCancelled()
    }

    registerRemoteAgentTask({
      remoteTaskType: 'autofix-pr',
      session: { id: session.id, title: session.title },
      command: initialMessage,
      isLongRunning: true,
      remoteTaskMetadata: { owner, repo, prNumber: number },
      context: {
        abortController: new AbortController(),
        taskRegistry: context.taskRegistry,
      },
    })
    const sessionUrl = getRemoteSessionUrl(session.id, undefined, {
      from: 'cli',
    })
    const warnings: string[] = []
    if (!subscribed)
      warnings.push('WARNING: Failed to turn on autofix for this PR')
    if (!repoRef) {
      if (unpushed)
        warnings.push(
          'WARNING: You have unpushed local commits, run git push so the remote session sees them',
        )
    }
    const warningText =
      warnings.length > 0 ? '\n\n' + warnings.join('\n') : ''
    logEvent('tengu_autofix_pr_result', {
      result:
        'success' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    return {
      kind: 'ok',
      message: `Spawned remote autofix PR session on ${headBranch} (PR #${number})\n  ${figures.arrowRight} ${sessionUrl}${warningText}`,
    }
  } catch (err) {
    if (signal.aborted) return autofixPrCancelled()
    return autofixPrFailed(errorMessage(err), 'exception')
  }
}

function autofixPrFailed(message: string, code: string): AutofixPrResult {
  logEvent('tengu_autofix_pr_result', {
    result:
      'failed' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    error_code:
      code as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
  return { kind: 'error', message: `Autofix PR failed: ${message}`, code }
}

function autofixPrCancelled(): AutofixPrResult {
  logEvent('tengu_autofix_pr_result', {
    result:
      'cancelled' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
  return { kind: 'cancelled' }
}

// Whether the PR can be monitored by a background agent in this session
// instead of a remote one.
function canMonitorLocally(
  _eligibility: Awaited<ReturnType<typeof checkRemoteAgentEligibility>>,
): boolean {
  return false
}

/** Starts the prompt of a PR poll cron, which also marks it as registered. */
const PR_POLL_PROMPT_PREFIX = 'Babysit PR '

/**
 * Watch the PR from the conversation itself: webhook events when Remote Control
 * is connected, and a session cron that polls every 30 minutes.
 */
async function monitorPrInCurrentSession(
  prRef: string,
  repoName: string,
  prNumber: number,
  skillsHint: string,
): Promise<AutofixPrResult> {
  const handle = getReplBridgeHandle()
  const connected = isReplBridgeActive() && !!handle
  const subscribed =
    connected && handle
      ? await handle.subscribePR(repoName, prNumber)
      : false
  const prompt = `${PR_POLL_PROMPT_PREFIX}${prRef} (created in this session). Check state with \`gh pr view ${prNumber} -R ${repoName} --json state,mergeable,mergeStateStatus,statusCheckRollup\` and new review comments with \`gh api --paginate repos/${repoName}/pulls/${prNumber}/comments\`. If MERGED or CLOSED, delete this cron with ${CRON_DELETE_TOOL_NAME} and report the outcome. If CI is failing, comments are unaddressed, or there are merge conflicts, fix and push.${skillsHint} Otherwise nothing to do — complete the turn without commentary.`
  const cronTasks = await listAllCronTasks()
  const registered = cronTasks.some(
    task =>
      task.durable === false &&
      task.prompt.startsWith(`${PR_POLL_PROMPT_PREFIX}${prRef} `),
  )
  if (!registered) {
    await addCronTask('*/30 * * * *', prompt, true, false)
    setScheduledTasksEnabled(true)
  }
  const lines = [`Monitoring ${prRef} in this session.`]
  if (subscribed) {
    lines.push('Webhook events (CI, reviews, pushes) will arrive as user messages.')
  } else if (connected) {
    lines.push(
      "Couldn't subscribe this session to PR webhooks — falling back to a 30-minute poll. Check the debug log for [bridge] subscribe-pr.",
    )
  } else {
    lines.push(
      "Remote Control isn't connected, so webhooks can't be routed here — falling back to a 30-minute poll. Connect from the mobile or web app for real-time notifications.",
    )
  }
  lines.push(
    registered
      ? 'A poll cron for this PR is already registered.'
      : 'Registered a 30-minute poll cron as a backstop for merge conflicts (and CI/reviews when webhooks are unavailable).',
  )
  return { kind: 'ok', display: 'system', message: lines.join(' ') }
}

// Background agent in this session that handles PR events delivered to the
// Remote Control session.
function startAutofixPrTeammate(
  prompt: string,
  prRef: string,
  prNumber: number,
  context: LocalJSXCommandContext,
): { taskId: string; abortController: AbortController } {
  const taskId = generateTaskId('in_process_teammate')
  const parentSessionId = getSessionId()
  const abortController = createAbortController()
  const identity = {
    agentId: taskId,
    agentName: `autofix-pr-${prNumber}`,
    teamName: '_autofix',
    color: undefined,
    planModeRequired: false,
    parentSessionId,
  }
  const taskState: InProcessTeammateTaskState = {
    ...createTaskStateBase(
      taskId,
      'in_process_teammate',
      `autofix-pr: monitoring ${prRef}`,
    ),
    type: 'in_process_teammate',
    status: 'running',
    identity,
    prompt,
    abortController,
    awaitingPlanApproval: false,
    permissionMode: teammatePermissionMode(
      getPermissionContext(context).mode,
      false,
    ),
    isIdle: false,
    shutdownRequested: false,
    lastReportedToolCount: 0,
    lastReportedTokenCount: 0,
    pendingUserMessages: [],
    messages: [],
  }
  context.taskRegistry.register(taskState)
  startInProcessTeammate({
    identity,
    taskId,
    prompt,
    teammateContext: createTeammateContext({ ...identity, abortController }),
    toolUseContext: { ...context, messages: [] },
    abortController,
    allowPermissionPrompts: true,
    standalone: true,
  })
  return { taskId, abortController }
}

function formatRepoRef({ owner, repo, host }: RepoRef): string {
  return host === 'github.com'
    ? `${owner}/${repo}`
    : `${host}/${owner}/${repo}`
}
