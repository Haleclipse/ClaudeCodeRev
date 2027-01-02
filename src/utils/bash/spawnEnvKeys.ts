/**
 * The names of the variables a Bash child process starts with, as far as they
 * are known: a bare assignment to one of them also changes the environment of
 * later commands.
 */

import { subprocessEnv } from '../subprocessEnv.js'

/** Whether commands source a shell snapshot. */
let shellSnapshotActive = false

export function setShellSnapshotActive(active: boolean): void {
  shellSnapshotActive = active
}

/** Names of the session environment variables. */
let sessionEnvVarKeys = new Set<string>()

export function setSessionEnvVarKeys(keys: Iterable<string>): void {
  sessionEnvVarKeys = new Set(keys)
}

/** Names the spawn-env probe captured; null until it succeeds. */
let spawnEnvKeys: Set<string> | null = null

export function setSpawnEnvKeys(keys: string[] | null): void {
  spawnEnvKeys = keys === null ? null : new Set(keys)
}

/** Names that are always counted. */
const FIXED_ENV_KEYS = [
  'SHELL',
  'GIT_EDITOR',
  'CLAUDECODE',
  'AI_AGENT',
  'CLAUDE_CODE_SESSION_ID',
  'TRACEPARENT',
  'CLAUDE_CODE_EXECPATH',
  'TMUX',
  'TMPDIR',
  'CLAUDE_CODE_TMPDIR',
  'TMPPREFIX',
  'BUN_OPTIONS',
  'CLAUDE_EFFORT',
]

/**
 * The names a Bash child process starts with, or null when they are unknown:
 * without an active shell snapshot or a successful spawn-env probe.
 */
export function getBashChildEnvKeys(): Set<string> | null {
  if (!shellSnapshotActive || spawnEnvKeys === null) return null
  const keys = new Set(Object.keys(subprocessEnv()))
  for (const key of FIXED_ENV_KEYS) keys.add(key)
  for (const key of sessionEnvVarKeys) keys.add(key)
  for (const key of spawnEnvKeys) keys.add(key)
  return keys
}
