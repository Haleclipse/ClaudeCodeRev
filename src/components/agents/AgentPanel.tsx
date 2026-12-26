// Side-effect imports; no visible usage. The two React imports each leave
// their own binding.
import 'react/compiler-runtime'
import 'react'
import 'react'
import '../../commands/plugin/usePagination.js'
import '../../hooks/useTerminalSize.js'
import '../../ink/hooks/use-keep-focus.js'
import '../../ink.js'
import '../../state/appStoreContext.js'
import '../../state/teammateViewHelpers.js'
import '../../state/useTaskRegistry.js'
import '../../tasks/LocalAgentTask/LocalAgentTask.js'
import type { TaskState } from '../../tasks/types.js'
import '../../utils/format.js'
import '../../utils/stringUtils.js'
import '../../utils/swarm/spawnInProcess.js'
import '../design-system/EmptyState.js'
import '../design-system/Tabs.js'
import '../Spinner/utils.js'

/**
 * Whether a task counts as an agent panel entry: local agents (other than
 * the main session), in-process teammates, workflows and remote agents.
 */
export function isPanelTask(task: TaskState): boolean {
  switch (task.type) {
    case 'local_agent':
      return task.agentType !== 'main-session'
    case 'in_process_teammate':
    case 'local_workflow':
    case 'remote_agent':
      return true
    default:
      return false
  }
}
