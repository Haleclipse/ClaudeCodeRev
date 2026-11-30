import * as React from 'react'
import { Text } from '../../ink.js'
import { useAppState } from '../../state/appStoreContext.js'
import { count } from '../../utils/array.js'
import { KeyboardShortcutHint } from '../design-system/KeyboardShortcutHint.js'

type Props = {
  teamsSelected: boolean
  showHint: boolean
}

/**
 * Footer status indicator showing teammate count
 * Similar to BackgroundTaskStatus but for teammates
 */
export function TeamStatus({
  teamsSelected,
  showHint,
}: Props): React.ReactNode {
  const teamContext = useAppState(s => s.teamContext)

  // Derive teammate count from teamContext (no filesystem I/O needed)
  const totalTeammates = teamContext
    ? count(Object.values(teamContext.teammates), t => t.name !== 'team-lead')
    : 0

  if (totalTeammates === 0) {
    return null
  }

  const hint =
    showHint && teamsSelected ? (
      <>
        <Text dimColor>· </Text>
        <Text dimColor>
          <KeyboardShortcutHint chord="enter" action="view" />
        </Text>
      </>
    ) : null

  const statusText = `${totalTeammates} ${totalTeammates === 1 ? 'teammate' : 'teammates'}`

  return (
    <>
      <Text
        key={teamsSelected ? 'selected' : 'normal'}
        color="background"
        inverse={teamsSelected}
      >
        {statusText}
      </Text>
      {hint ? <Text> {hint}</Text> : null}
    </>
  )
}
