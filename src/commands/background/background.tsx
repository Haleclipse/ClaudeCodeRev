// /background: fork the conversation into a background session and leave the
// terminal. Left arrow on an empty prompt forks the same way.
import * as React from 'react'
import { useEffect, useRef, useState } from 'react'
import {
  getMainLoopModelOverride,
  getOriginalCwd,
  getReplConfigArgv,
  getSessionId,
} from '../../bootstrap/state.js'
import { formatBgHints, spawnBgSession } from '../../cli/bg.js'
import { markAgentsFleetUsed } from '../../cli/fleetUsage.js'
import { ConfirmSelect } from '../../components/design-system/ConfirmSelect.js'
import { Dialog } from '../../components/design-system/Dialog.js'
import { detachFromBgSession } from '../../daemon/detach.js'
import { Text } from '../../ink.js'
import { renameJobForSession } from '../../jobs/state.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import { useAppState } from '../../state/appStoreContext.js'
import type { AppState } from '../../state/AppStateStore.js'
import type {
  LocalJSXCommandCall,
  LocalJSXCommandOnDone,
} from '../../types/command.js'
import type { Message } from '../../types/message.js'
import type {
  AdditionalWorkingDirectory,
  PermissionMode,
} from '../../types/permissions.js'
import { registerCleanup } from '../../utils/cleanupRegistry.js'
import { isBgSession } from '../../utils/concurrentSessions.js'
import type { EffortValue } from '../../utils/effort.js'
import { errorMessage } from '../../utils/errors.js'
import { summarizeBackgroundWork } from '../../utils/backgroundWorkItems.js'
import { gracefulShutdown } from '../../utils/gracefulShutdown.js'
import {
  getAssistantMessageText,
  getMessagesAfterCompactBoundary,
  getUserMessageText,
  isCommandBreadcrumbText,
  isToolResultMessage,
} from '../../utils/messages.js'
import {
  getCurrentSessionAiTitle,
  getCurrentSessionFile,
  getCurrentSessionTitle,
  isTranscriptPersistenceDisabled,
} from '../../utils/sessionStorage.js'
import { getCurrentWorktreeSession } from '../../utils/worktree.js'
import {
  clearLastWorktreeName,
  setCurrentWorktreeSession,
} from '../../utils/worktreeSession.js'
import { generateSessionName } from '../rename/generateSessionName.js'

/** What the background session starts out knowing. */
export type BackgroundSeed = {
  intent: string
  name?: string
  nameSource?: 'user' | 'auto'
  detail?: string
}

/**
 * Fork the conversation into a background session. With a non-empty `prompt`
 * the fork runs it; otherwise it only resumes. The startup arguments saved in
 * bootstrap state go with it. A worktree this session created is handed over.
 */
export async function spawnBackgroundFork(
  seed: BackgroundSeed,
  prompt: string | null,
  effort: EffortValue | undefined,
  permissionMode: PermissionMode,
  /** Directories added with /add-dir are passed on to the fork. */
  additionalWorkingDirectories: ReadonlyMap<string, AdditionalWorkingDirectory>,
  via: 'command' | 'left_arrow',
  messages: Message[],
  sessionId?: string,
  /** Lets the fork take over a Remote Control session. */
  reattachEnv?: Record<string, string>,
): Promise<
  | { ok: true; short: string; handedOff: boolean; hadWorktree: boolean }
  | { ok: false; error: string }
> {
  const model = getMainLoopModelOverride()
  const effortLevel = typeof effort === 'string' ? effort : undefined
  // Directories that come back from settings or the startup arguments are
  // left out
  const addedDirectories = Array.from(additionalWorkingDirectories.values())
    .filter(directory => directory.source === 'session')
    .map(directory => directory.path)
  const worktree = getCurrentWorktreeSession()
  const handsOffWorktree = Boolean(worktree && !worktree.enteredExisting)
  const sessionFile = getCurrentSessionFile()
  const result = await spawnBgSession(
    [
      ...(sessionFile !== null
        ? ['--resume', sessionFile, '--fork-session']
        : []),
      ...getReplConfigArgv(),
      ...addedDirectories.flatMap(path => ['--add-dir', path]),
      ...(model ? ['--model', model] : []),
      ...(effortLevel ? ['--effort', effortLevel] : []),
      ...(permissionMode !== 'default'
        ? ['--permission-mode', permissionMode]
        : []),
      ...(prompt ? ['--', prompt] : []),
    ],
    sessionId,
    'repl',
    worktree?.worktreePath ?? getOriginalCwd(),
    {
      ...seed,
      worktree: handsOffWorktree
        ? {
            path: worktree!.worktreePath,
            branch: worktree!.worktreeBranch,
            hookBased: worktree!.hookBased ?? false,
            originCwd: worktree!.originalCwd,
          }
        : undefined,
    },
    reattachEnv,
  ).catch(error => ({
    ok: false as const,
    error: `Couldn't background — ${errorMessage(error)}`,
  }))
  if (!result.ok) {
    logEvent('tengu_background_spawn_failed', {})
    return { ok: false, error: result.error }
  }
  markAgentsFleetUsed()
  logEvent('tengu_background', {
    via_flag: false,
    via: via as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
  if (worktree) {
    setCurrentWorktreeSession(null)
    clearLastWorktreeName()
  }
  if (seed.name === undefined && result.sessionId) {
    const forkId = result.sessionId
    const naming = generateSessionName(
      getMessagesAfterCompactBoundary([...messages]),
      AbortSignal.timeout(AUTO_NAME_TIMEOUT_MS),
    )
      .then(name =>
        name ? renameJobForSession(forkId, name, 'auto') : undefined,
      )
      .catch(() => {})
    // The command exits right after; wait for the name on the way out
    if (via === 'command') registerCleanup(() => naming)
  }
  return {
    ok: true,
    short: result.short,
    handedOff: handsOffWorktree,
    hadWorktree: worktree !== null,
  }
}

/**
 * The seed from the conversation, or null when the user has not sent a message
 * yet and there is no prompt. `prompt` wins over the last user message as the
 * intent.
 */
export function deriveBackgroundSeed(
  messages: Message[],
  prompt: string,
): BackgroundSeed | null {
  let intent = prompt
  let hasUserMessage = false
  let detail: string | undefined
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!
    if (message.type === 'assistant' && detail === undefined) {
      const text = getAssistantMessageText(message)
      if (text) detail = text.replace(/\s+/g, ' ').trim().slice(0, 120)
    }
    if (
      message.type === 'user' &&
      !message.isMeta &&
      !isToolResultMessage(message)
    ) {
      const text = getUserMessageText(message)?.trim()
      if (text && isCommandBreadcrumbText(text)) continue
      hasUserMessage = true
      if (!intent && text) intent = text
    }
    if (hasUserMessage && intent && detail !== undefined) break
  }
  if (!hasUserMessage && !prompt) return null
  const customTitle = getCurrentSessionTitle(getSessionId())
  const aiTitle = getCurrentSessionAiTitle(getSessionId())
  return {
    intent: (intent || '(backgrounded)').slice(0, 200),
    name: customTitle ?? aiTitle,
    nameSource: customTitle ? 'user' : aiTitle ? 'auto' : undefined,
    detail,
  }
}

function selectAdditionalWorkingDirectories(s: AppState) {
  return s.toolPermissionContext.additionalWorkingDirectories
}

type Props = {
  onDone: LocalJSXCommandOnDone
  prompt: string
  seed: BackgroundSeed
  messages: Message[]
}

/**
 * Forks and exits; asks first when background work would not carry over to the
 * forked session.
 */
function BackgroundConfirm({
  onDone,
  prompt,
  seed,
  messages,
}: Props): React.ReactNode {
  const effort = useAppState(s => s.effortValue)
  const permissionMode = useAppState(s => s.toolPermissionContext.mode)
  const additionalWorkingDirectories = useAppState(
    selectAdditionalWorkingDirectories,
  )
  const tasks = useAppState(s => s.tasks)
  const inflight = summarizeBackgroundWork(tasks)
  const [confirmed, setConfirmed] = useState(inflight.count === 0)
  const started = useRef(false)

  useEffect(() => {
    if (!confirmed || started.current) return
    started.current = true
    ;(async () => {
      const result = await spawnBackgroundFork(
        seed,
        prompt,
        effort,
        permissionMode,
        additionalWorkingDirectories,
        'command',
        messages,
      )
      if (result.ok) {
        logEvent('tengu_background_fork', {
          confirmed: inflight.count > 0,
          inflight_count: inflight.count,
          had_prompt: prompt.length > 0,
          had_worktree: result.hadWorktree,
          worktree_handed_off: result.handedOff,
        })
        onDone()
        await gracefulShutdown(0, 'prompt_input_exit', {
          suppressResumeHint: true,
          finalMessage: formatBgHints(
            result.short,
            result.handedOff ? '(worktree handed off)' : undefined,
          ),
        })
      } else {
        onDone(result.error)
      }
    })()
  }, [
    confirmed,
    effort,
    permissionMode,
    additionalWorkingDirectories,
    inflight.count,
    seed,
    onDone,
    prompt,
    messages,
  ])

  if (confirmed) {
    return <Text dimColor>Backgrounding…</Text>
  }

  const handleDecline = () => {
    logEvent('tengu_background_declined', { inflight_count: inflight.count })
    onDone()
  }

  return (
    <Dialog
      title="Background this session?"
      subtitle={`${inflight.summary} running — the forked session won't carry live processes.`}
      onCancel={handleDecline}
    >
      <ConfirmSelect
        confirmLabel="Background anyway (tasks will be abandoned)"
        cancelLabel="Stay"
        onConfirm={() => setConfirmed(true)}
        onCancel={handleDecline}
      />
    </Dialog>
  )
}

export const call: LocalJSXCommandCall = async (onDone, context, args) => {
  if (isBgSession()) {
    logEvent('tengu_background_already_bg', {})
    onDone()
    detachFromBgSession()
    return null
  }
  if (isTranscriptPersistenceDisabled()) {
    onDone(
      'Cannot background — session persistence is disabled, so the forked job would have nothing to resume.',
    )
    return null
  }
  const prompt = (args ?? '').trim()
  const seed = deriveBackgroundSeed(context.messages, prompt)
  if (seed === null) {
    onDone('Nothing to background yet — send a message first.')
    return null
  }
  return (
    <BackgroundConfirm
      onDone={onDone}
      prompt={prompt}
      seed={seed}
      messages={context.messages}
    />
  )
}

const AUTO_NAME_TIMEOUT_MS = 3000
