import { feature } from 'bun:bundle'
import sample from 'lodash-es/sample.js'
import * as React from 'react'
import { BackgroundSessionExitDialog } from '../../components/BackgroundSessionExitDialog.js'
import { ExitFlow } from '../../components/ExitFlow.js'
import { detachFromBgSession } from '../../daemon/detach.js'
import type { LocalJSXCommandOnDone } from '../../types/command.js'
import { isBgSession } from '../../utils/concurrentSessions.js'
import { collectBackgroundWorkItems } from '../../utils/backgroundWorkItems.js'
import { gracefulShutdown } from '../../utils/gracefulShutdown.js'
import { getCurrentWorktreeSession } from '../../utils/worktree.js'

const GOODBYE_MESSAGES = ['Goodbye!', 'See ya!', 'Bye!', 'Catch you later!']

function getRandomGoodbyeMessage(): string {
  return sample(GOODBYE_MESSAGES) ?? 'Goodbye!'
}

export async function call(
  onDone: LocalJSXCommandOnDone,
): Promise<React.ReactNode> {
  // In a background session, ask whether to detach (the session keeps
  // running) or stop it.
  if (feature('BG_SESSIONS') && isBgSession()) {
    return (
      <BackgroundSessionExitDialog
        onDetach={() => {
          onDone()
          detachFromBgSession()
        }}
        onCancel={() => onDone()}
      />
    )
  }

  const showWorktree = getCurrentWorktreeSession() !== null
  // Background work that stops on exit (session cron tasks)
  const backgroundItems = collectBackgroundWorkItems()

  if (showWorktree || backgroundItems.length > 0) {
    return (
      <ExitFlow
        showWorktree={showWorktree}
        backgroundItems={backgroundItems}
        onDone={onDone}
        onCancel={() => onDone()}
      />
    )
  }

  onDone(getRandomGoodbyeMessage())
  await gracefulShutdown(0, 'prompt_input_exit')
  return null
}
