import { isEnvTruthy } from '../envUtils.js'

/**
 * Whether GitHub shorthand sources are cloned over HTTPS instead of SSH.
 */
export function prefersHttpsForGitHub(): boolean {
  return (
    isEnvTruthy(process.env.CLAUDE_CODE_REMOTE) ||
    isEnvTruthy(process.env.CLAUDE_CODE_PLUGIN_PREFER_HTTPS)
  )
}

// Environment variables to prevent git from prompting for credentials
export const GIT_NO_PROMPT_ENV = {
  GIT_TERMINAL_PROMPT: '0', // Prevent terminal credential prompts
  GIT_ASKPASS: '', // Disable askpass GUI programs
}

// git -c args that make SSH non-interactive (BatchMode) and fail closed on
// unknown hosts; reused by the plugin git operations in pluginLoader
export const GIT_SSH_BATCH_MODE_ARGS = [
  '-c',
  'core.sshCommand=ssh -o BatchMode=yes -o StrictHostKeyChecking=yes',
]
