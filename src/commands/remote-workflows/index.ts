import type { Command } from '../../commands.js'
import { isPolicyAllowed } from '../../services/policyLimits/index.js'
import { isClaudeAISubscriber } from '../../utils/auth.js'
import { isEnvTruthy } from '../../utils/envUtils.js'

export type RemoteWorkflow = {
  name: string
  displayName: string
  description: string
}

function createRemoteWorkflowCommand(workflow: RemoteWorkflow): Command {
  const isEnabled = () =>
    !isEnvTruthy(process.env.CLAUDE_CODE_REMOTE) &&
    isClaudeAISubscriber() &&
    isPolicyAllowed('allow_remote_sessions')
  return {
    type: 'local-jsx',
    name: workflow.name,
    description: workflow.description,
    isEnabled,
    get isHidden() {
      return !isEnabled()
    },
    load: () =>
      import('./remoteWorkflow.js').then(m => ({
        call: m.makeRemoteWorkflowCall(workflow),
      })),
    userFacingName() {
      return workflow.name
    },
  } satisfies Command
}

const REMOTE_WORKFLOWS: RemoteWorkflow[] = [
  {
    name: 'autopilot',
    displayName: 'Autopilot',
    description:
      'Spawn a remote Claude Code session that runs the autopilot workflow on your task',
  },
  {
    name: 'bugfix',
    displayName: 'Bugfix',
    description:
      'Spawn a remote session that reproduces, root-causes, fixes, and regression-tests a bug',
  },
  {
    name: 'dashboard',
    displayName: 'Dashboard',
    description:
      'Spawn a remote session that designs and builds a dashboard from your data sources',
  },
  {
    name: 'docs',
    displayName: 'Docs',
    description:
      'Spawn a remote session that discovers a feature surface and writes or updates its docs',
  },
  {
    name: 'investigate',
    displayName: 'Investigate',
    description:
      'Spawn a remote session that root-causes an incident and produces a report with a suggested fix',
  },
]

export const remoteWorkflowCommands: Command[] = REMOTE_WORKFLOWS.map(
  createRemoteWorkflowCommand,
)
