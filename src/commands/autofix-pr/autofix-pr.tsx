import figures from 'figures'
import React, { useEffect, useRef, useState } from 'react'
import { setPrSubscription } from '../../bridge/githubPrSubscription.js'
import { Dialog } from '../../components/design-system/Dialog.js'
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
import { getClaudeAIOAuthTokens } from '../../utils/auth.js'
import { errorMessage } from '../../utils/errors.js'
import { execFileNoThrow } from '../../utils/execFileNoThrow.js'
import {
  getBranch,
  getDefaultBranch,
  hasUnpushedCommits,
} from '../../utils/git.js'
import { jsonParse } from '../../utils/slowOperations.js'
import { archiveRemoteSession, teleportToRemote } from '../../utils/teleport.js'

export const call: LocalJSXCommandCall = async (onDone, context, args) => {
  return <AutofixPr onDone={onDone} context={context} prompt={args.trim()} />
}

function defaultAutofixPrompt(
  owner: string,
  repo: string,
  prNumber: number,
): string {
  return `You're monitoring PR #${prNumber} in ${owner}/${repo}. When CI failures or review comments arrive as notifications, investigate and push fixes directly to the PR branch. Start by checking the current PR status.`
}

type Phase = 'checking' | 'spawning' | 'subscribing'

const PHASE_MESSAGES: Record<Phase, string> = {
  checking: 'Detecting open PR for current branch…',
  spawning: 'Spawning remote Claude Code session…',
  subscribing: 'Turning on autofix…',
}

function AutofixPr({
  onDone,
  context,
  prompt,
}: {
  onDone: LocalJSXCommandOnDone
  context: LocalJSXCommandContext
  prompt: string
}): React.ReactNode {
  const [phase, setPhase] = useState<Phase>('checking')
  const [pr, setPr] = useState<{ ref: string; url: string } | null>(null)
  const [error, setError] = useState<string | null>(null)
  // Session created but not yet handed to the task registry — archived if the
  // dialog goes away first
  const pendingSessionIdRef = useRef<string | null>(null)
  const cancelledRef = useRef(false)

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
      try {
        const [branch, defaultBranch, eligibility, unpushed] =
          await Promise.all([
            getBranch(),
            getDefaultBranch(),
            checkRemoteAgentEligibility({ skipBundle: true }),
            hasUnpushedCommits(),
          ])
        if (branch === defaultBranch)
          return fail(
            `cannot run on the default branch (${defaultBranch}). Check out a feature branch first.`,
            'on_default_branch',
          )
        if (!eligibility.eligible) {
          const reasons = eligibility.errors
            .map(formatPreconditionError)
            .join('\n')
          return fail(
            `cannot launch remote session —\n${reasons}`,
            'not_eligible',
          )
        }

        const {
          stdout,
          code,
          error: ghError,
        } = await execFileNoThrow(
          'gh',
          ['pr', 'view', '--json', 'number,state,url'],
          {
            timeout: 10_000,
            preserveOutputOnError: true,
            abortSignal: context.abortController.signal,
          },
        )
        if (code !== 0 || !stdout.trim()) {
          if (ghError?.includes('ENOENT'))
            return fail('gh CLI is required but not found.', 'gh_not_found')
          if (ghError) return fail(`gh pr view failed: ${ghError}`, 'gh_failed')
          return fail(
            `no open PR found for branch "${branch}". Create a PR first, then retry.`,
            'no_open_pr',
          )
        }

        let prNumber: number
        let owner: string
        let repo: string
        let prUrl: string
        try {
          const view = jsonParse(stdout) as {
            number: number
            state: string
            url: string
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
        } catch {
          return fail(
            `no open PR found for branch "${branch}". Create a PR first, then retry.`,
            'no_open_pr',
          )
        }
        if (cancelledRef.current) return

        setPr({ ref: `${owner}/${repo}#${prNumber}`, url: prUrl })
        setPhase('spawning')
        const initialMessage =
          prompt || defaultAutofixPrompt(owner, repo, prNumber)
        let createError: string | undefined
        const session = await teleportToRemote({
          initialMessage,
          source: 'autofix_pr',
          branchName: branch,
          reuseOutcomeBranch: branch,
          title: `Autofix PR: ${owner}/${repo}#${prNumber} (${branch})`,
          useDefaultEnvironment: true,
          skipBundle: true,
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
            getAppState: context.getAppState,
            setAppState: context.setAppState,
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
          `Spawned remote autofix PR session on ${branch} (PR #${prNumber})${warningText}\n  ${figures.arrowRight} ${sessionUrl}`,
        )
      } catch (err) {
        fail(errorMessage(err), 'exception')
      }
    }

    return () => {
      cancelledRef.current = true
      if (pendingSessionIdRef.current)
        void archiveRemoteSession(pendingSessionIdRef.current)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onDone, context, prompt])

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
      subtitle="Spawn a remote Claude Code session that monitors and autofixes the current PR"
      onCancel={handleCancel}
      hideInputGuide
    >
      <Box flexDirection="column" gap={1} marginBottom={1}>
        {error ? (
          <>
            <Text color="error">{error}</Text>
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
