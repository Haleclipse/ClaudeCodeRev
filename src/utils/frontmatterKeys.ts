/**
 * The frontmatter field names, indexed by their normalized spelling (`-` and
 * `_` removed, lower case).
 */

// Side-effect import; no visible usage.
import './debug.js'

const FRONTMATTER_KEYS = [
  'name',
  'description',
  'model',
  'allowed-tools',
  'argument-hint',
  'arguments',
  'disable-model-invocation',
  'user-invocable',
  'effort',
  'shell',
  'version',
  'when_to_use',
  'paths',
  'hooks',
  'context',
  'agent',
  'created_by',
  'improved_by',
  'mcpServers',
  'lspServers',
  'agents',
  'outputStyles',
  'themes',
  'workflows',
  'channels',
  'monitors',
  'settings',
  'experimental',
  'commands',
  'skills',
  'dependencies',
  'userConfig',
  'metadata',
  'author',
  'homepage',
  'repository',
  'license',
  'keywords',
  'compatibility',
  'tools',
  'disallowedTools',
  'color',
  'permissionMode',
  'maxTurns',
  'initialPrompt',
  'memory',
  'background',
  'isolation',
  'keep-coding-instructions',
  'force-for-plugin',
  'type',
  'originSessionId',
  'hide-from-slash-command-tool',
]

function normalizeFrontmatterKey(key: string): string {
  return key.replace(/[-_]/g, '').toLowerCase()
}

const FRONTMATTER_KEYS_BY_NORMALIZED_NAME = new Map(
  FRONTMATTER_KEYS.map(key => [normalizeFrontmatterKey(key), key]),
)
