import figures from 'figures'
import React, { useEffect, useRef, useState } from 'react'
import { Dialog } from '../../components/design-system/Dialog.js'
import { KeyboardShortcutHint } from '../../components/design-system/KeyboardShortcutHint.js'
import { LoadingState } from '../../components/design-system/LoadingState.js'
import { getRemoteSessionUrl } from '../../constants/product.js'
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
import { errorMessage } from '../../utils/errors.js'
import {
  getBranch,
  getIsHeadOnRemote,
  hasUnpushedCommits,
} from '../../utils/git.js'
import { archiveRemoteSession, teleportToRemote } from '../../utils/teleport.js'
import { truncateToWidth } from '../../utils/truncate.js'
import type { RemoteWorkflow } from './index.js'

type Status = 'checking' | 'spawning'

export function makeRemoteWorkflowCall(
  workflow: RemoteWorkflow,
): LocalJSXCommandCall {
  const call: LocalJSXCommandCall = async (onDone, context, args) => {
    return (
      <RemoteWorkflowSpawner
        onDone={onDone}
        context={context}
        prompt={args.trim()}
        workflow={workflow}
      />
    )
  }
  return call
}

function RemoteWorkflowSpawner({
  onDone,
  context,
  prompt,
  workflow,
}: {
  onDone: LocalJSXCommandOnDone
  context: LocalJSXCommandContext
  prompt: string
  workflow: RemoteWorkflow
}): React.ReactNode {
  const [status, setStatus] = useState<Status>('checking')
  const [error, setError] = useState<string | null>(null)
  // Session created but not yet handed to the task registry — archived if the
  // dialog goes away first
  const pendingSessionIdRef = useRef<string | null>(null)
  const cancelledRef = useRef(false)

  useEffect(() => {
    logEvent('tengu_remote_workflow_spawner_started', {
      workflow:
        workflow.name as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    void run()

    async function run() {
      const fail = (message: string, result: string) => {
        if (cancelledRef.current) return
        logEvent('tengu_remote_workflow_spawner_result', {
          workflow:
            workflow.name as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          result:
            result as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        })
        setError(`${workflow.displayName} failed: ${message}`)
      }
      try {
        if (!prompt)
          return fail(
            `missing task description. Usage: /${workflow.name} <task>`,
            'no_prompt',
          )
        const [branch, eligibility, hasUpstream, unpushed] = await Promise.all(
          [
            getBranch(),
            checkRemoteAgentEligibility({ skipBundle: true }),
            getIsHeadOnRemote(),
            hasUnpushedCommits(),
          ],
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
        if (!hasUpstream)
          return fail(
            'current branch has no upstream on GitHub. Run `git push -u origin HEAD` first.',
            'no_upstream',
          )
        if (unpushed)
          return fail(
            `you have unpushed local commits. The remote session clones from GitHub, so they would not be included. Run \`git push\` then re-run /${workflow.name}.`,
            'unpushed_commits',
          )
        if (cancelledRef.current) return

        setStatus('spawning')
        const initialMessage = `/${workflow.name} ${prompt}`
        const session = await teleportToRemote({
          initialMessage,
          source: 'remote_workflow_template',
          branchName: branch,
          title: `${workflow.displayName}: ${truncateToWidth(prompt, 60)}`,
          skipBundle: true,
          useDefaultEnvironment: true,
          signal: context.abortController.signal,
        })
        if (!session)
          return fail('remote session creation failed.', 'session_create_failed')
        pendingSessionIdRef.current = session.id
        if (cancelledRef.current) {
          pendingSessionIdRef.current = null
          void archiveRemoteSession(session.id)
          return
        }

        registerRemoteAgentTask({
          remoteTaskType: 'remote-agent',
          session: { id: session.id, title: session.title },
          command: initialMessage,
          isLongRunning: true,
          context: {
            abortController: new AbortController(),
            taskRegistry: context.taskRegistry,
          },
        })
        const sessionUrl = getRemoteSessionUrl(session.id)
        pendingSessionIdRef.current = null
        logEvent('tengu_remote_workflow_spawner_result', {
          workflow:
            workflow.name as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          result:
            'success' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        })
        onDone(
          `Spawned remote ${workflow.name} session on ${branch}\n  ${figures.arrowRight} ${sessionUrl}`,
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
  }, [onDone, context, prompt, workflow])

  function handleCancel() {
    if (error) {
      onDone(error)
      return
    }
    cancelledRef.current = true
    logEvent('tengu_remote_workflow_spawner_result', {
      workflow:
        workflow.name as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      result:
        'cancelled' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    context.abortController.abort()
    onDone(`${workflow.displayName} cancelled`)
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
      title={workflow.displayName}
      subtitle={workflow.description}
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
            <LoadingState message={STATUS_MESSAGES[status]} />
            <Text dimColor>Task: {truncateToWidth(prompt, 80)}</Text>
            <Text dimColor>Esc to cancel</Text>
          </>
        )}
      </Box>
    </Dialog>
  )
}

const STATUS_MESSAGES: Record<Status, string> = {
  checking: 'Checking remote session eligibility…',
  spawning: 'Spawning remote Claude Code session…',
}
