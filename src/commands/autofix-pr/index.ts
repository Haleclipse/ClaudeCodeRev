import { getIsNonInteractiveSession } from '../../bootstrap/state.js'
import type { Command } from '../../commands.js'
import { isPolicyAllowed } from '../../services/policyLimits/index.js'
import { isClaudeAISubscriber } from '../../utils/auth.js'

function isAutofixPrAvailable(): boolean {
  return isClaudeAISubscriber() && isPolicyAllowed('allow_remote_sessions')
}

const autofixPr = {
  type: 'local-jsx',
  name: 'autofix-pr',
  description: 'Monitor and autofix any issues with the current PR',
  argumentHint: undefined,
  isEnabled: () => isAutofixPrAvailable() && !getIsNonInteractiveSession(),
  get isHidden() {
    return !isAutofixPrAvailable()
  },
  async load() {
    return await import('./autofix-pr.js')
  },
  userFacingName() {
    return 'autofix-pr'
  },
} satisfies Command

export default autofixPr
