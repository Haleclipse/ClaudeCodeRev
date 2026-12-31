import chalk from 'chalk'
import type { UUID } from 'crypto'
import { join } from 'path'
import { getSessionId } from '../../bootstrap/state.js'
import { makeSyntheticAssistantSDKMessage } from '../../bridge/bridgeMessaging.js'
import { getReplBridgeHandle } from '../../bridge/replBridgeHandle.js'
import { getJobShortId } from '../../jobs/state.js'
import { logEvent } from '../../services/analytics/index.js'
import type { LocalCommandCall } from '../../types/command.js'
import { isBgSession } from '../../utils/concurrentSessions.js'
import { logError } from '../../utils/log.js'
import { getRelaunchCwd, relaunchSession } from '../../utils/relaunch.js'
import { getRelaunchCommand } from '../../utils/relaunchCommand.js'
import { getProjectDir } from '../../utils/sessionPaths.js'
import {
  getMaterializedSessionFile,
  isChainParticipant,
  isLoggableMessage,
  persistLeafCheckpoint,
} from '../../utils/sessionStorage.js'
import { withTimeout } from '../../utils/sleep.js'
import { which } from '../../utils/which.js'

/**
 * Command that starts the latest installed Claude Code: the `claude` on PATH
 * when there is one, otherwise the same command a relaunch would use.
 */
export async function resolveLauncher(): Promise<{
  cmd: string
  prefixArgs: string[]
}> {
  const launcher = await which('claude')
  if (launcher) return { cmd: launcher, prefixArgs: [] }
  return getRelaunchCommand()
}

export const call: LocalCommandCall = async (_args, context) => {
  // A background session is restarted by `claude respawn` instead
  if (isBgSession()) {
    logEvent('tengu_update_refused', { bg_session: true })
    return {
      type: 'text',
      value: `This is a background session — press ← to detach, then run \`claude respawn ${getJobShortId()}\` to restart it on the latest build.`,
    }
  }
  const tasks = context.taskRegistry.all()
  const hasActiveTasks = Object.values(tasks).some(
    task => task.status === 'running' || task.status === 'pending',
  )
  if (hasActiveTasks) {
    logEvent('tengu_update_refused', { active_tasks: true })
    return {
      type: 'text',
      value:
        'Cannot /update while background tasks are running — wait for them to finish, then try again.',
    }
  }
  const sessionFile = getMaterializedSessionFile()
  const childSessionFile = join(
    getProjectDir(getRelaunchCwd()),
    `${getSessionId()}.jsonl`,
  )
  if (sessionFile && sessionFile !== childSessionFile) {
    logEvent('tengu_update_refused', { transcript_path_drift: true })
    return {
      type: 'text',
      value:
        'Cannot /update — this session was resumed from a different project directory. Restart manually with --resume to continue on the latest version.',
    }
  }
  // Record the current leaf so that the new process resumes from it
  const leafUuid = context.messages.findLast(
    m => isChainParticipant(m) && isLoggableMessage(m),
  )?.uuid
  if (leafUuid) {
    try {
      await persistLeafCheckpoint(leafUuid as UUID)
    } catch (error) {
      logError(error)
    }
  }
  const teamName = context.getAppState().teamContext?.teamName
  const assistantTeamName = teamName?.startsWith('assistant-')
    ? teamName
    : undefined
  // With Remote Control connected, leave the remote session unarchived and let
  // the new process reattach to it.
  const bridge = getReplBridgeHandle()
  const bridgeSessionId = bridge?.bridgeSessionId
  const lastSequenceNum = bridge?.getLastSequenceNum()
  if (bridgeSessionId) {
    context.setAppState(prev =>
      prev.replBridgeSkipNextArchive
        ? prev
        : { ...prev, replBridgeSkipNextArchive: true },
    )
    // Say so in the remote session before the connection closes
    bridge!.writeSdkMessages([
      makeSyntheticAssistantSDKMessage(
        'Switching to latest Claude Code… reconnecting',
        getSessionId(),
      ),
    ])
    await withTimeout(bridge!.flush(), 2000, 'bridge flush').catch(() => {})
    await bridge!.teardown({ skipArchive: true })
  }
  const env: Record<string, string> = {}
  if (assistantTeamName) {
    env.CLAUDE_INTERNAL_ASSISTANT_TEAM_NAME = assistantTeamName
  }
  if (bridgeSessionId) {
    env.CLAUDE_BRIDGE_REATTACH_SESSION = bridgeSessionId
    if (lastSequenceNum !== undefined && lastSequenceNum > 0) {
      env.CLAUDE_BRIDGE_REATTACH_SEQ = String(lastSequenceNum)
    }
  }
  return relaunchSession({
    launcher: await resolveLauncher(),
    freshIfNoTranscript: true,
    env: Object.keys(env).length > 0 ? env : undefined,
    preSpawn: () =>
      process.stdout.write(
        chalk.dim(
          `\nSwitching from ${MACRO.VERSION} to latest… conversation will continue\n\n`,
        ),
      ),
  })
}
