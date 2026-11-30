import chalk from 'chalk'
import type { LocalCommandCall } from '../../types/command.js'
import { relaunchSession } from '../../utils/relaunch.js'
import { getRelaunchCommand } from '../../utils/relaunchCommand.js'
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
  const teamName = context.getAppState().teamContext?.teamName
  const assistantTeamName = teamName?.startsWith('assistant-')
    ? teamName
    : undefined
  return relaunchSession({
    launcher: await resolveLauncher(),
    env: assistantTeamName
      ? { CLAUDE_INTERNAL_ASSISTANT_TEAM_NAME: assistantTeamName }
      : undefined,
    preSpawn: () =>
      process.stdout.write(
        chalk.dim(
          `\nSwitching from ${MACRO.VERSION} to latest… conversation will continue\n\n`,
        ),
      ),
  })
}
