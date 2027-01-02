/**
 * Keeps a background session's main thread from editing the shared checkout:
 * the file editing tools reject such a path in validateInput. Subagent calls
 * pass, and `worktree.bgIsolation: "none"` turns the check off.
 */
import { sep } from 'path'
import { ENTER_WORKTREE_TOOL_NAME } from '../tools/EnterWorktreeTool/constants.js'
import { getCwd } from './cwd.js'
import { findGitRoot, isLinkedWorktree } from './git.js'
import { hasWorktreeCreateHook } from './hooks/hasWorktreeCreateHook.js'
import { getInitialSettings } from './settings/settings.js'
import { getCurrentWorktreeSession } from './worktreeSession.js'

/**
 * The background isolation mode: CLAUDE_BG_ISOLATION when it is `worktree` or
 * `none`, otherwise the `worktree.bgIsolation` setting.
 */
export function getBgIsolationMode(): 'worktree' | 'none' | undefined {
  const value = process.env.CLAUDE_BG_ISOLATION
  if (value === 'worktree' || value === 'none') return value
  return getInitialSettings().worktree?.bgIsolation
}

/**
 * Why `filePath` (already expanded) may not be edited, or null when it may.
 * Once the session is in a worktree only the pre-worktree directory is
 * off limits; before that, a git checkout at the working directory is (or any
 * directory when a WorktreeCreate hook is configured), unless it is a linked
 * worktree (its canonical root differs) or the isolation mode is `none`.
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
    if (getBgIsolationMode() === 'none') return null
    const cwd = getCwd()
    if (!filePath.startsWith(cwd + sep)) return null
    // Outside git, a configured WorktreeCreate hook can still isolate
    if (!findGitRoot(cwd) && !hasWorktreeCreateHook()) return null
    if (isLinkedWorktree(cwd)) return null
    return `This background session hasn't isolated its changes yet. Call ${ENTER_WORKTREE_TOOL_NAME} first so edits land in a worktree instead of the shared checkout, then retry this edit using the worktree path. (To disable this guard for this repo, set \`"worktree": {"bgIsolation": "none"}\` in .claude/settings.json.)`
  }
  return null
}
