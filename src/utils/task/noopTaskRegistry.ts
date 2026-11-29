import type { TaskRegistry } from './framework.js'

/**
 * Task registry that ignores writes and holds no tasks, for stub
 * ToolUseContexts.
 */
export const NOOP_TASK_REGISTRY: TaskRegistry = {
  register() {},
  update() {},
  remove() {},
  get() {
    return undefined
  },
  all() {
    return {}
  },
}
