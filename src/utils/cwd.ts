import { AsyncLocalStorage } from 'async_hooks'
import {
  getCwdState,
  getOriginalCwd,
  setCwdState,
} from '../bootstrap/state.js'

const cwdOverrideStorage = new AsyncLocalStorage<{ cwd: string }>()

/**
 * Run a function with an overridden working directory for the current async context.
 * All calls to pwd()/getCwd() within the function (and its async descendants) will
 * return the overridden cwd instead of the global one. This enables concurrent
 * agents to each see their own working directory without affecting each other.
 */
export function runWithCwdOverride<T>(cwd: string, fn: () => T): T {
  return cwdOverrideStorage.run({ cwd: cwd.normalize('NFC') }, fn)
}

/**
 * Run a function in its own cwd override scope, starting from `cwd` or the
 * current working directory.
 */
export function runWithCwdScope<T>(cwd: string | undefined, fn: () => T): T {
  return runWithCwdOverride(cwd ?? getCwd(), fn)
}

/**
 * Whether the current async context runs inside a cwd override scope.
 */
export function isInCwdOverride(): boolean {
  return cwdOverrideStorage.getStore() !== undefined
}

/**
 * Update the working directory: the override of the current async context if
 * there is one, otherwise the global cwd.
 */
export function updateCwd(cwd: string): void {
  const override = cwdOverrideStorage.getStore()
  if (override) override.cwd = cwd.normalize('NFC')
  else setCwdState(cwd)
}

/**
 * Get the current working directory
 */
export function pwd(): string {
  return cwdOverrideStorage.getStore()?.cwd ?? getCwdState()
}

/**
 * Get the current working directory or the original working directory if the current one is not available
 */
export function getCwd(): string {
  try {
    return pwd()
  } catch {
    return getOriginalCwd()
  }
}
