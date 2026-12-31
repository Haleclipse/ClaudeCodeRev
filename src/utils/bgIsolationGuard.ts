/**
 * Keeps a background session's main thread from editing the shared checkout:
 * the file editing tools reject such a path in validateInput. Subagent calls
 * pass.
 */
import { sep } from 'path'
import { ENTER_WORKTREE_TOOL_NAME } from '../tools/EnterWorktreeTool/constants.js'
import { getCwd } from './cwd.js'
import { findCanonicalGitRoot, findGitRoot } from './git.js'
import { getCurrentWorktreeSession } from './worktreeSession.js'

/**
 * Why `filePath` (already expanded) may not be edited, or null when it may.
 * Once the session is in a worktree only the pre-worktree directory is
 * off limits; before that, a git checkout at the working directory is,
 * unless it is a linked worktree (its canonical root differs).
 */
export function checkBgIsolation(
  filePath: string,
  agentId: string | undefined,
): string | null {
  {
    if (process.env.CLAUDE_CODE_SESSION_KIND !== 'bg') return null
    if (agentId) return null
    const worktree = getCurrentWorktreeSession()
    if (worktree) {
      return filePath.startsWith(worktree.originalCwd + sep) &&
        !filePath.startsWith(worktree.worktreePath + sep)
        ? `This session is now isolated in ${worktree.worktreePath}. Edit the worktree copy of this file instead of the shared-checkout path.`
        : null
    }
    const cwd = getCwd()
    if (!filePath.startsWith(cwd + sep)) return null
    const gitRoot = findGitRoot(cwd)
    if (!gitRoot || findCanonicalGitRoot(cwd) !== gitRoot) return null
    return `This background session hasn't isolated its changes yet. Call ${ENTER_WORKTREE_TOOL_NAME} first so edits land in a worktree instead of the shared checkout, then retry this edit using the worktree path.`
  }
  return null
}
