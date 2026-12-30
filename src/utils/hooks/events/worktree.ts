/**
 * WorktreeCreate / WorktreeRemove hooks.
 */
import {
  getMainThreadAgentHooks,
  getRegisteredHooks,
} from '../../../bootstrap/state.js'
import { logForDebugging } from '../../debug.js'
import {
  createBaseHookInput,
  executeHooksOutsideREPL,
} from '../../hooks.js'
import { TOOL_HOOK_EXECUTION_TIMEOUT_MS } from '../hookTimeouts.js'
import {
  getHooksConfigFromSnapshot,
  shouldAllowManagedHooksOnly,
} from '../hooksConfigSnapshot.js'

/**
 * Execute WorktreeCreate hooks.
 * Returns the worktree path from hook stdout.
 * Throws if hooks fail or produce no output.
 * Callers should check hasWorktreeCreateHook() before calling this.
 */
export async function executeWorktreeCreateHook(
  name: string,
): Promise<{ worktreePath: string }> {
  const hookInput = {
    ...createBaseHookInput(undefined),
    hook_event_name: 'WorktreeCreate' as const,
    name,
  }

  const results = await executeHooksOutsideREPL({
    hookInput,
    timeoutMs: TOOL_HOOK_EXECUTION_TIMEOUT_MS,
  })

  // Find the first successful result with non-empty output
  const successfulResult = results.find(
    r => r.succeeded && r.output.trim().length > 0,
  )

  if (!successfulResult) {
    if (results.length === 0) {
      throw new Error(
        'WorktreeCreate hook failed: hook is configured but did not run (workspace not trusted, disableAllHooks set, or matcher mismatch)',
      )
    }
    const failedOutputs = results
      .filter(r => !r.succeeded)
      .map(r => `${r.command}: ${r.output.trim() || 'no output'}`)
    if (failedOutputs.length === 0) {
      throw new Error(
        'WorktreeCreate hook failed: hook succeeded but returned no worktree path (command: echo the path to stdout; http/callback: return hookSpecificOutput.worktreePath)',
      )
    }
    throw new Error(`WorktreeCreate hook failed: ${failedOutputs.join('; ')}`)
  }

  const worktreePath = successfulResult.output.trim()
  return { worktreePath }
}

/**
 * Execute WorktreeRemove hooks if configured.
 * Returns true if hooks were configured and ran, false if no hooks are configured.
 *
 * Checks settings-file hooks (getHooksConfigFromSnapshot), main thread agent
 * hooks and registered hooks (plugin hooks + SDK callback hooks via
 * registerHookCallbacks).
 */
export async function executeWorktreeRemoveHook(
  worktreePath: string,
): Promise<boolean> {
  const snapshotHooks = getHooksConfigFromSnapshot()?.['WorktreeRemove']
  const registeredHooks = getRegisteredHooks()?.['WorktreeRemove']
  const agentHooks = shouldAllowManagedHooksOnly()
    ? undefined
    : getMainThreadAgentHooks()?.['WorktreeRemove']
  const hasSnapshotHooks = snapshotHooks && snapshotHooks.length > 0
  const hasRegisteredHooks = registeredHooks && registeredHooks.length > 0
  const hasAgentHooks = agentHooks && agentHooks.length > 0
  if (!hasSnapshotHooks && !hasRegisteredHooks && !hasAgentHooks) {
    return false
  }

  const hookInput = {
    ...createBaseHookInput(undefined),
    hook_event_name: 'WorktreeRemove' as const,
    worktree_path: worktreePath,
  }

  const results = await executeHooksOutsideREPL({
    hookInput,
    timeoutMs: TOOL_HOOK_EXECUTION_TIMEOUT_MS,
  })

  // The worktree counts as removed only if at least one hook succeeded
  let anySucceeded = false
  for (const result of results) {
    if (result.succeeded) {
      anySucceeded = true
    } else {
      logForDebugging(
        `WorktreeRemove hook failed [${result.command}]: ${result.output.trim()}`,
        { level: 'error' },
      )
    }
  }

  return anySucceeded
}
