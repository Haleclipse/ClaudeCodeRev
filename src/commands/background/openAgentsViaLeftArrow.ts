// Left arrow on an empty prompt: background the conversation and open the
// agents view.
import { randomUUID } from 'crypto'
import { rm } from 'fs/promises'
import { getOriginalCwd } from '../../bootstrap/state.js'
import { getReplBridgeHandle } from '../../bridge/replBridgeHandle.js'
import { preSeedReplBgJob } from '../../cli/bg.js'
import { bridgeReattachEnv } from '../../jobs/state.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import { logEvent } from '../../services/analytics/index.js'
import type { Message } from '../../types/message.js'
import type {
  AdditionalWorkingDirectory,
  PermissionMode,
} from '../../types/permissions.js'
import { logForDebugging } from '../../utils/debug.js'
import type { EffortValue } from '../../utils/effort.js'
import { logError } from '../../utils/log.js'
import { relaunchSession } from '../../utils/relaunch.js'
import { isTranscriptPersistenceDisabled } from '../../utils/sessionStorage.js'
import { withTimeout } from '../../utils/sleep.js'
import { getCurrentWorktreeSession } from '../../utils/worktree.js'
import { deriveBackgroundSeed, spawnBackgroundFork } from './background.js'
import {
  mountFleetViewInProcess,
  preloadFleetViewModules,
} from './mountFleetViewInProcess.js'

/**
 * Pre-create a job for the conversation, fork it into a background session
 * without waiting and switch to the agents view (in this process, or by
 * relaunching `claude agents`). `defaultName` names a conversation that has no
 * name of its own. Returns the message to show when the view cannot be opened.
 */
export async function openAgentsViaLeftArrow(
  messages: Message[],
  effort: EffortValue | undefined,
  permissionMode: PermissionMode,
  additionalWorkingDirectories: ReadonlyMap<string, AdditionalWorkingDirectory>,
  defaultName: string | undefined,
): Promise<string | void> {
  logForDebugging('[PERF:bg-leftarrow-start]')
  const seed = deriveBackgroundSeed(messages, '')
  if (seed !== null && isTranscriptPersistenceDisabled()) {
    return 'Cannot open agents — session persistence is disabled, so this conversation cannot be backgrounded.'
  }
  if (seed && !seed.name && defaultName) {
    seed.name = defaultName
    seed.nameSource = 'auto'
  }
  const jobSeed = seed ?? { intent: '' },
    preload = preloadFleetViewModules(),
    sessionId = randomUUID(),
    worktree = getCurrentWorktreeSession(),
    handsOffWorktree = Boolean(worktree && !worktree.enteredExisting)
  let short: string, jobDir: string
  try {
    ;({ short, jobDir } = await preSeedReplBgJob(sessionId, {
      ...jobSeed,
      cwd: worktree?.worktreePath ?? getOriginalCwd(),
      worktree: handsOffWorktree
        ? {
            path: worktree!.worktreePath,
            branch: worktree!.worktreeBranch,
            hookBased: worktree!.hookBased ?? false,
            originCwd: worktree!.originalCwd,
          }
        : undefined,
    }))
  } catch (error) {
    return `Cannot open agents — ${error instanceof Error ? error.message : String(error)}`
  }
  logEvent('tengu_open_agents_via_left', { was_empty: seed === null })
  // A Remote Control session goes to the background session: hand it over
  const bridge = getReplBridgeHandle()
  if (bridge) {
    await withTimeout(bridge.flush(), 2000, 'bridge flush').catch(() => {})
    void bridge.teardown({ skipArchive: true })
  }
  void spawnBackgroundFork(
    jobSeed,
    null,
    effort,
    permissionMode,
    additionalWorkingDirectories,
    'left_arrow',
    messages,
    sessionId,
    bridgeReattachEnv(
      bridge?.bridgeSessionId,
      bridge?.getLastSequenceNum(),
    ),
  ).then(result => {
    if (!result.ok) {
      void rm(jobDir, { recursive: true, force: true }).catch(() => {})
      logError(new Error(`background spawn failed: ${result.error}`))
    }
  })
  if (
    getFeatureValue_CACHED_MAY_BE_STALE('tengu_bg_leftarrow_inprocess', true)
  ) {
    try {
      return await mountFleetViewInProcess(short, preload)
    } catch (error) {
      logError(error)
    }
  }
  return relaunchSession({
    args: ['agents'],
    env: { CLAUDE_AGENTS_SELECT: short },
  })
}
