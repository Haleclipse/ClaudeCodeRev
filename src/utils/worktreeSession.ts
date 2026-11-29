import type { WorktreeSession } from './worktree.js'

/**
 * Worktree session state (no module init). worktree.ts writes it through
 * setCurrentWorktreeSession and re-exports getCurrentWorktreeSession;
 * gracefulShutdown reads getLastWorktreeName for the resume hint.
 */

export function getCurrentWorktreeSession(): WorktreeSession | null {
  return currentWorktreeSession
}

/** Writing a non-null session also records its worktreeName. */
export function setCurrentWorktreeSession(
  session: WorktreeSession | null,
): void {
  currentWorktreeSession = session
  if (session) lastWorktreeName = session.worktreeName
}

/**
 * The current session's worktreeName, or the last recorded one when there
 * is no session (kept after keepWorktree, cleared by cleanupWorktree).
 */
export function getLastWorktreeName(): string | null {
  return currentWorktreeSession?.worktreeName ?? lastWorktreeName
}

export function clearLastWorktreeName(): void {
  lastWorktreeName = null
}

let currentWorktreeSession: WorktreeSession | null = null
let lastWorktreeName: string | null = null
