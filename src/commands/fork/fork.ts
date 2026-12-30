import { FORK_GLYPH } from '../../constants/figures.js'
import { spawnForkFromDirective } from '../../tools/AgentTool/spawnFork.js'
import type { LocalJSXCommandCall } from '../../types/command.js'
import { hasPermissionsToUseTool } from '../../utils/permissions/permissions.js'

export const call: LocalJSXCommandCall = async (onDone, context, args) => {
  const directive = args.trim()
  if (!directive) {
    onDone('Usage: /fork \\<directive\\>', { display: 'system' })
    return null
  }
  const forked = await spawnForkFromDirective(
    directive,
    context,
    context.canUseTool ?? hasPermissionsToUseTool,
  )
  if (!forked) {
    onDone('Cannot fork before the first conversation turn', {
      display: 'system',
    })
    return null
  }
  onDone(`${FORK_GLYPH} forked ${forked.name} (${forked.agentId.slice(-4)})`, {
    display: 'system',
  })
  return null
}
