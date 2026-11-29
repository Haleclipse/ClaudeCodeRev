import type { SessionHooksRegistry } from './sessionHooks.js'

/**
 * Session hooks registry that ignores writes, for ToolUseContexts with no
 * AppState behind them.
 */
export const NOOP_SESSION_HOOKS_REGISTRY: SessionHooksRegistry = {
  add() {},
  addFunction() {
    return ''
  },
  remove() {},
  removeFunction() {},
  clear() {},
}
