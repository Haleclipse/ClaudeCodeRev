/**
 * Dispatch for the SessionStart / Setup lifecycle hooks run at startup
 * (main.tsx and print.ts).
 */
import type { HookResultMessage } from '../../types/message.js'
import { processSessionStartHooks, processSetupHooks } from '../sessionStart.js'

export type LifecycleHookRequest =
  | {
      kind: 'session-start'
      source: 'startup' | 'resume' | 'clear' | 'compact'
      sessionId?: string
      agentType?: string
      model?: string
      forceSyncExecution?: boolean
    }
  | {
      kind: 'setup'
      trigger: 'init' | 'maintenance'
      forceSyncExecution?: boolean
    }

export function runLifecycleHooks(
  req: LifecycleHookRequest,
): Promise<HookResultMessage[]> {
  switch (req.kind) {
    case 'session-start':
      return processSessionStartHooks(req.source, {
        sessionId: req.sessionId,
        agentType: req.agentType,
        model: req.model,
        forceSyncExecution: req.forceSyncExecution,
      })
    case 'setup':
      return processSetupHooks(req.trigger, {
        forceSyncExecution: req.forceSyncExecution,
      })
  }
}
