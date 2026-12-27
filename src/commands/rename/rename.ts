import type { UUID } from 'crypto'
import { getSessionId } from '../../bootstrap/state.js'
import { renameJobForSession } from '../../jobs/state.js'
import type { ToolUseContext } from '../../Tool.js'
import type {
  LocalJSXCommandContext,
  LocalJSXCommandOnDone,
} from '../../types/command.js'
import { wrapInSystemReminder } from '../../utils/messages.js'
import { mergeStandaloneAgentContext } from '../../utils/standaloneAgent.js'
import { isTeammate } from '../../utils/teammate.js'
import { applySessionName } from './applySessionName.js'
import { generateSessionName } from './generateSessionName.js'

/** Tells the model the name the user gave this session. */
export function renameSystemReminder(name: string): string {
  return wrapInSystemReminder(
    `The user named this session "${name}". This may indicate the session's focus or intent.`,
  )
}

export async function performRename(
  args: string,
  context: ToolUseContext & LocalJSXCommandContext,
): Promise<{ message: string; newName?: string; isGenerated?: boolean }> {
  // Prevent teammates from renaming - their names are set by team leader
  if (isTeammate()) {
    return {
      message:
        'Cannot rename: This session is a swarm teammate. Teammate names are set by the team leader.',
    }
  }

  const isGenerated = !args || args.trim() === ''
  let newName: string
  if (isGenerated) {
    const generated = await generateSessionName(
      context.messages,
      context.abortController.signal,
    )
    if (!generated) {
      return {
        message:
          'Could not generate a name: no conversation context yet. Usage: /rename <name>',
      }
    }
    newName = generated
  } else {
    newName = args.trim()
  }

  const sessionId = getSessionId() as UUID
  await applySessionName(newName, 'user')
  context.setAppState(prev =>
    mergeStandaloneAgentContext(prev, { name: newName }),
  )

  // Keep the background job name in step. The job records a generated name as
  // the user's too
  await renameJobForSession(sessionId, newName, 'user')

  return { message: `Session renamed to: ${newName}`, newName, isGenerated }
}

export async function call(
  onDone: LocalJSXCommandOnDone,
  context: ToolUseContext & LocalJSXCommandContext,
  args: string,
): Promise<null> {
  const { message, newName, isGenerated } = await performRename(args, context)
  onDone(message, {
    display: 'system',
    // Only a name the user typed is announced to the model
    metaMessages:
      newName && !isGenerated ? [renameSystemReminder(newName)] : undefined,
  })
  return null
}
