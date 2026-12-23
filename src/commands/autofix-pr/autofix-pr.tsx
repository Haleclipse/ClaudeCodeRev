import figures from 'figures'
import React, { useEffect, useRef, useState } from 'react'
import { getSessionId } from 'src/bootstrap/state.js'
import { getReplBridgeHandle } from 'src/bridge/replBridgeHandle.js'
import { setPrSubscription } from '../../bridge/githubPrSubscription.js'
import { Dialog } from '../../components/design-system/Dialog.js'
import { ErrorText } from '../../components/design-system/ErrorText.js'
import { KeyboardShortcutHint } from '../../components/design-system/KeyboardShortcutHint.js'
import { LoadingState } from '../../components/design-system/LoadingState.js'
import { getOauthConfig } from '../../constants/oauth.js'
import { getRemoteSessionUrl } from '../../constants/product.js'
import Link from '../../ink/components/Link.js'
import { Box, Text } from '../../ink.js'
import { useKeybindings } from '../../keybindings/useKeybinding.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import { createTaskStateBase, generateTaskId } from '../../Task.js'
import {
  type InProcessTeammateTaskState,
  isInProcessTeammateTask,
} from '../../tasks/InProcessTeammateTask/types.js'
import {
  checkRemoteAgentEligibility,
  formatPreconditionError,
  registerRemoteAgentTask,
} from '../../tasks/RemoteAgentTask/RemoteAgentTask.js'
import type {
  LocalJSXCommandCall,
  LocalJSXCommandContext,
  LocalJSXCommandOnDone,
} from '../../types/command.js'
import { createAbortController } from '../../utils/abortController.js'
import { getClaudeAIOAuthTokens } from '../../utils/auth.js'
import { registerCleanup } from '../../utils/cleanupRegistry.js'
import { errorMessage } from '../../utils/errors.js'
import { execFileNoThrow } from '../../utils/execFileNoThrow.js'
import {
  getBranch,
  getDefaultBranch,
  hasUnpushedCommits,
} from '../../utils/git.js'
import { jsonParse } from '../../utils/slowOperations.js'
import { startInProcessTeammate } from '../../utils/swarm/inProcessRunner.js'
import { teammatePermissionMode } from '../../utils/swarm/spawnInProcess.js'
import { createTeammateContext } from '../../utils/teammateContext.js'
import { archiveRemoteSession, teleportToRemote } from '../../utils/teleport.js'

export const call: LocalJSXCommandCall = async (onDone, context, args) => {
  return <AutofixPr onDone={onDone} context={context} args={args.trim()} />
}

// Whether the PR can be monitored by a background agent in this session
// instead of a remote one.
function canMonitorLocally(
  _eligibility: Awaited<ReturnType<typeof checkRemoteAgentEligibility>>,
): boolean {
  return false
}

type Phase = 'checking' | 'spawning' | 'subscribing' | 'spawning-local'

const PHASE_MESSAGES: Record<Phase, string> = {
  checking: 'Detecting open PR for current branch…',
  spawning: 'Spawning remote autofix session…',
  subscribing: 'Turning on autofix…',
  'spawning-local': 'Spawning background autofix agent…',
}

function AutofixPr({
  onDone,
  context,
  args,
}: {
  onDone: LocalJSXCommandOnDone
  context: LocalJSXCommandContext
  args: string
}): React.ReactNode {
  const [phase, setPhase] = useState<Phase>('checking')
  const [pr, setPr] = useState<{ ref: string; url: string } | null>(null)
  const [error, setError] = useState<string | null>(null)
  // Session created but not yet handed to the task registry — archived if the
  // dialog goes away first
  const pendingSessionIdRef = useRef<string | null>(null)
  const cancelledRef = useRef(false)
  // Monitor agent spawned but not yet subscribed — aborted if the dialog goes
  // away first
  const pendingTeammateRef = useRef<AbortController | null>(null)

  useEffect(() => {
    logEvent('tengu_autofix_pr_started', {})
    void run()

    async function run() {
      const fail = (message: string, result: string) => {
        if (cancelledRef.current) return
        logEvent('tengu_autofix_pr_result', {
          result:
            result as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        })
        setError(`Autofix PR failed: ${message}`)
      }
      let prNumberArg: number | undefined
      const claudeMdInstructions: string[] = []
      // Never assigned or read
      let unusedLocal: string | undefined
      let prompt = ''
      let stopRequested: boolean
      try {
        stopRequested = args === 'stop' || args === 'off'
        prompt = args
        const [branch, defaultBranch, eligibility, unpushed] =
          await Promise.all([
            getBranch(),
            getDefaultBranch(),
            checkRemoteAgentEligibility(),
            hasUnpushedCommits(),
          ])
        if (prNumberArg === undefined && branch === defaultBranch)
          return fail(
            `cannot run on the default branch (${defaultBranch}). Check out a feature branch first.`,
            'on_default_branch',
          )
        if (!eligibility.eligible) {
          const reasons = eligibility.errors
            .map(formatPreconditionError)
            .join('\n')
          return fail(`can't start autofix —\n${reasons}`, 'not_eligible')
        }

        const mode = 'auto' as 'auto' | 'remote_control'
        let monitorLocally: boolean
        monitorLocally =
          mode === 'remote_control' && canMonitorLocally(eligibility)

        const ghArgs = ['pr', 'view']
        ghArgs.push('--json', 'number,state,url,headRefName')
        const {
          stdout,
          code,
          error: ghError,
        } = await execFileNoThrow('gh', ghArgs, {
          timeout: 10_000,
          preserveOutputOnError: true,
          abortSignal: context.abortController.signal,
        })
        if (code !== 0 || !stdout.trim()) {
          if (ghError?.includes('ENOENT'))
            return fail('gh CLI is required but not found.', 'gh_not_found')
          if (ghError) return fail(`gh pr view failed: ${ghError}`, 'gh_failed')
          return fail(
            prNumberArg !== undefined
              ? `couldn't find PR #${prNumberArg} in this repo.`
              : `no open PR found for branch "${branch}". Create a PR first, then retry.`,
            'no_open_pr',
          )
        }

        let prNumber: number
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
            return fail(
              `PR #${view.number} is ${view.state.toLowerCase()}. Autofix requires an open PR.`,
              'pr_not_open',
            )
          const match = view.url.match(/\/([^/]+)\/([^/]+)\/pull\//)
          if (!match || !match[1] || !match[2])
            return fail(`unexpected PR URL format: ${view.url}`, 'bad_pr_url')
          prNumber = view.number
          owner = match[1]
          repo = match[2]
          prUrl = view.url
          headBranch = prNumberArg !== undefined ? view.headRefName : branch
        } catch {
          return fail(
            `no open PR found for branch "${branch}". Create a PR first, then retry.`,
            'no_open_pr',
          )
        }
        if (cancelledRef.current) return

        setPr({ ref: `${owner}/${repo}#${prNumber}`, url: prUrl })
        const repoName = `${owner}/${repo}`
        const instructionsHint =
          claudeMdInstructions.length > 0
            ? ` Run ${claudeMdInstructions.join(' and ')} for custom instructions on how to autofix.`
            : ''
        const initialMessage =
          prompt ||
          (monitorLocally
            ? `You're monitoring PR #${prNumber} in ${repoName}. Wait for CI failures or review comments to arrive as notifications, then investigate and push fixes directly to the PR branch.${instructionsHint} Do not check the PR now — just acknowledge you're ready and complete this turn.`
            : `You're monitoring PR #${prNumber} in ${repoName}. When CI failures or review comments arrive as notifications, investigate and push fixes directly to the PR branch.${instructionsHint} Start by checking the current PR status.`)
        if (monitorLocally) {
          setPhase('spawning-local')
          const handle = getReplBridgeHandle()
          if (!handle)
            return fail(
              'Remote Control disconnected before subscribe.',
              'rc_disconnected',
            )
          const prRef = `${repoName}#${prNumber}`
          const target = handle.getPRWebhookTarget()
          if (target) {
            const samePr =
              target.repo === repoName && target.prNumber === prNumber
            const task = context.getAppState().tasks[target.agentId]
            const stillRunning =
              isInProcessTeammateTask(task) && task.status === 'running'
            if (!samePr)
              return fail(
                `already monitoring ${target.repo}#${target.prNumber}. Run /autofix-pr stop first.`,
                'rc_already_monitoring_other',
              )
            if (stillRunning) {
              logEvent('tengu_autofix_pr_result', {
                result:
                  'success_rc' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              })
              onDone(
                `Already monitoring ${prRef} in background · press ↓ to view`,
                { display: 'system' },
              )
              return
            }
          }
          const teammate = startAutofixPrTeammate(
            initialMessage,
            prRef,
            context,
          )
          pendingTeammateRef.current = teammate.abortController
          if (cancelledRef.current) {
            teammate.abortController.abort()
            return
          }
          const subscribed = await handle.subscribePR(
            repoName,
            prNumber,
            teammate.taskId,
          )
          if (cancelledRef.current) {
            if (subscribed) void handle.unsubscribePR(repoName, prNumber)
            return
          }
          if (!subscribed) {
            teammate.abortController.abort()
            pendingTeammateRef.current = null
            return fail(
              "couldn't subscribe the Remote Control session to PR events.",
              'rc_subscribe_failed',
            )
          }
          const unpushedWarning = unpushed
            ? '\nWARNING: You have unpushed local commits, run git push so the PR reflects them'
            : ''
          pendingTeammateRef.current = null
          logEvent('tengu_autofix_pr_result', {
            result:
              'success_rc' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          })
          onDone(
            `Monitoring ${prRef} in background · press ↓ to view${unpushedWarning}`,
            { display: 'system' },
          )
          return
        }
        setPhase('spawning')
        let createError: string | undefined
        const session = await teleportToRemote({
          initialMessage,
          source: 'autofix_pr',
          branchName: headBranch,
          reuseOutcomeBranch: headBranch,
          title: `Autofix PR: ${owner}/${repo}#${prNumber} (${headBranch})`,
          useDefaultEnvironment: true,
          signal: context.abortController.signal,
          githubPr: { owner, repo, number: prNumber },
          onBundleFail: msg => {
            createError = msg
          },
        })
        if (!session)
          return fail(
            createError ?? 'remote session creation failed.',
            'session_create_failed',
          )
        pendingSessionIdRef.current = session.id
        if (cancelledRef.current) {
          void archiveRemoteSession(session.id)
          return
        }

        setPhase('subscribing')
        const subscribed = await setPrSubscription(
          'subscribe',
          session.id,
          `${owner}/${repo}`,
          prNumber,
          getOauthConfig().BASE_API_URL,
          () => getClaudeAIOAuthTokens()?.accessToken,
        )
        if (cancelledRef.current) return

        registerRemoteAgentTask({
          remoteTaskType: 'autofix-pr',
          session: { id: session.id, title: session.title },
          command: initialMessage,
          isLongRunning: true,
          remoteTaskMetadata: { owner, repo, prNumber },
          context: {
            abortController: new AbortController(),
            taskRegistry: context.taskRegistry,
          },
        })
        const sessionUrl = getRemoteSessionUrl(session.id)
        const warnings: string[] = []
        if (!subscribed)
          warnings.push('WARNING: Failed to turn on autofix for this PR')
        if (unpushed)
          warnings.push(
            'WARNING: You have unpushed local commits, run git push so the remote session sees them',
          )
        const warningText =
          warnings.length > 0 ? '\n' + warnings.join('\n') : ''
        pendingSessionIdRef.current = null
        logEvent('tengu_autofix_pr_result', {
          result:
            'success' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        })
        onDone(
          `Spawned remote autofix PR session on ${headBranch} (PR #${prNumber})${warningText}\n  ${figures.arrowRight} ${sessionUrl}`,
        )
      } catch (err) {
        fail(errorMessage(err), 'exception')
      }
    }

    return () => {
      cancelledRef.current = true
      if (pendingSessionIdRef.current)
        void archiveRemoteSession(pendingSessionIdRef.current)
      pendingTeammateRef.current?.abort()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onDone, context, args])

  function handleCancel() {
    if (error) {
      onDone(error)
      return
    }
    cancelledRef.current = true
    logEvent('tengu_autofix_pr_result', {
      result:
        'cancelled' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    context.abortController.abort()
    onDone('Autofix PR cancelled')
  }

  useKeybindings(
    {
      'confirm:yes': () => {
        if (error) onDone(error)
      },
    },
    { context: 'Confirmation', isActive: error !== null },
  )

  return (
    <Dialog
      title="Autofix PR"
      subtitle="Monitor and autofix any issues with the current PR"
      onCancel={handleCancel}
      hideInputGuide
    >
      <Box flexDirection="column" gap={1} marginBottom={1}>
        {error ? (
          <>
            <ErrorText error={error} />
            <Text dimColor>
              <KeyboardShortcutHint chord={['escape', 'enter']} action="close" />
            </Text>
          </>
        ) : (
          <>
            <LoadingState message={PHASE_MESSAGES[phase]} />
            {pr && (
              <Text dimColor>
                PR: <Link url={pr.url}>{pr.ref}</Link>
              </Text>
            )}
            <Text dimColor>
              <KeyboardShortcutHint chord="escape" action="cancel" />
            </Text>
          </>
        )}
      </Box>
    </Dialog>
  )
}

// Background agent in this session that handles PR events delivered to the
// Remote Control session.
function startAutofixPrTeammate(
  prompt: string,
  prRef: string,
  context: LocalJSXCommandContext,
): { taskId: string; abortController: AbortController } {
  const taskId = generateTaskId('in_process_teammate')
  const parentSessionId = getSessionId()
  const abortController = createAbortController()
  const identity = {
    agentId: taskId,
    agentName: 'autofix-pr',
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
      context.getAppState().toolPermissionContext.mode,
      false,
    ),
    isIdle: false,
    shutdownRequested: false,
    lastReportedToolCount: 0,
    lastReportedTokenCount: 0,
    pendingUserMessages: [],
    messages: [],
  }
  taskState.unregisterCleanup = registerCleanup(async () => {
    abortController.abort()
  })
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
