import sample from 'lodash-es/sample.js'
import React from 'react'
import type { BackgroundWorkItem } from '../utils/backgroundWorkItems.js'
import { gracefulShutdown } from '../utils/gracefulShutdown.js'
import { BackgroundWorkExitDialog } from './BackgroundWorkExitDialog.js'
import { WorktreeExitDialog } from './WorktreeExitDialog.js'

const GOODBYE_MESSAGES = ['Goodbye!', 'See ya!', 'Bye!', 'Catch you later!']

function getRandomGoodbyeMessage(): string {
  return sample(GOODBYE_MESSAGES) ?? 'Goodbye!'
}

type Props = {
  onDone: (message?: string) => void
  onCancel?: () => void
  showWorktree: boolean
  /** Background work that stops on exit; confirmed first when non-empty. */
  backgroundItems?: BackgroundWorkItem[]
}

export function ExitFlow({
  showWorktree,
  backgroundItems,
  onDone,
  onCancel,
}: Props): React.ReactNode {
  async function onExit(resultMessage?: string) {
    onDone(resultMessage ?? getRandomGoodbyeMessage())
    await gracefulShutdown(0, 'prompt_input_exit')
  }

  // The worktree dialog takes precedence
  if (showWorktree) {
    return <WorktreeExitDialog onDone={onExit} onCancel={onCancel} />
  }

  if (backgroundItems && backgroundItems.length > 0) {
    return (
      <BackgroundWorkExitDialog
        items={backgroundItems}
        onExit={() => void onExit()}
        onCancel={onCancel ?? (() => {})}
      />
    )
  }

  return null
}
