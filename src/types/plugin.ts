import type { LspServerConfig } from '../services/lsp/types.js'
import type { McpServerConfig } from '../services/mcp/types.js'
import type { BundledSkillDefinition } from '../skills/bundledSkills.js'
import type {
  CommandMetadata,
  PluginAuthor,
  PluginManifest,
  PluginMonitor,
} from '../utils/plugins/schemas.js'
import type { HooksSettings } from '../utils/settings/types.js'

export type { PluginAuthor, PluginManifest, CommandMetadata }

/**
 * Definition for a built-in plugin that ships with the CLI.
 * Built-in plugins appear in the /plugin UI and can be enabled/disabled by
 * users (persisted to user settings).
 */
export type BuiltinPluginDefinition = {
  /** Plugin name (used in `{name}@builtin` identifier) */
  name: string
  /** Description shown in the /plugin UI */
  description: string
  /** Optional version string */
  version?: string
  /** Skills provided by this plugin */
  skills?: BundledSkillDefinition[]
  /** Hooks provided by this plugin */
  hooks?: HooksSettings
  /** MCP servers provided by this plugin */
  mcpServers?: Record<string, McpServerConfig>
  /** Whether this plugin is available (e.g. based on system capabilities). Unavailable plugins are hidden entirely. */
  isAvailable?: () => boolean
  /** Default enabled state before the user sets a preference (defaults to true) */
  defaultEnabled?: boolean
}

export type PluginRepository = {
  url: string
  branch: string
  lastUpdated?: string
  commitSha?: string
}

export type PluginConfig = {
  repositories: Record<string, PluginRepository>
}

export type LoadedPlugin = {
  name: string
  manifest: PluginManifest
  path: string
  source: string
  repository: string // Repository identifier, usually same as source
  enabled?: boolean
  isBuiltin?: boolean // true for built-in plugins that ship with the CLI
  scope?: 'user' | 'project' // Scope of a plugin from a skills directory
  sha?: string // Git commit SHA for version pinning (from marketplace entry source)
  commandsPath?: string
  commandsPaths?: string[] // Additional command paths from manifest
  commandsMetadata?: Record<string, CommandMetadata> // Metadata for named commands from object-mapping format
  agentsPath?: string
  agentsPaths?: string[] // Additional agent paths from manifest
  skillsPath?: string
  skillsPaths?: string[] // Additional skill paths from manifest
  outputStylesPath?: string
  outputStylesPaths?: string[] // Additional output style paths from manifest
  themesPath?: string
  themesPaths?: string[] // Additional theme paths from manifest
  hooksConfig?: HooksSettings
  mcpServers?: Record<string, McpServerConfig>
  lspServers?: Record<string, LspServerConfig>
  settings?: Record<string, unknown>
  monitors?: PluginMonitor[]
  // Version / sha constraints from object-form manifest dependencies, keyed by
  // the dependency name as written ("name" or "name@marketplace")
  depConstraints?: Map<string, PluginDependencyConstraint>
  // Tag-derived semver from installed_plugins.json (when installed via a
  // version constraint); verifyAndDemote prefers it over manifest.version
  resolvedVersion?: string
}

export type PluginDependencyConstraint = {
  version?: string
  sha?: string
}

export type PluginComponent =
  | 'commands'
  | 'agents'
  | 'skills'
  | 'hooks'
  | 'output-styles'
  | 'themes'
  | 'monitors'

/**
 * Discriminated union of plugin error types.
 * Each error type has specific contextual data for better debugging and user guidance.
 *
 * This replaces the previous string-based error matching approach with type-safe
 * error handling that can't break when error messages change.
 *
 * IMPLEMENTATION STATUS:
 * Currently used in production (2 types):
 * - generic-error: Used for various plugin loading failures
 * - plugin-not-found: Used when plugin not found in marketplace
 *
 * Planned for future use (10 types - see TODOs in pluginLoader.ts):
 * - path-not-found, git-auth-failed, git-timeout, network-error
 * - manifest-parse-error, manifest-validation-error
 * - marketplace-not-found, marketplace-load-failed
 * - mcp-config-invalid, hook-load-failed, component-load-failed
 *
 * These unused types support UI formatting and provide a clear roadmap for
 * improving error specificity. They can be incrementally implemented as
 * error creation sites are refactored.
 */
export type PluginError =
  | {
      type: 'path-not-found'
      source: string
      plugin?: string
      path: string
      component: PluginComponent
      errno?: string
    }
  | {
      type: 'path-traversal'
      source: string
      plugin?: string
      path: string
      component: PluginComponent
    }
  | {
      type: 'git-auth-failed'
      source: string
      plugin?: string
      gitUrl: string
      authType: 'ssh' | 'https'
    }
  | {
      type: 'git-timeout'
      source: string
      plugin?: string
      gitUrl: string
      operation: 'clone' | 'pull'
    }
  | {
      type: 'network-error'
      source: string
      plugin?: string
      url: string
      details?: string
    }
  | {
      type: 'manifest-parse-error'
      source: string
      plugin?: string
      manifestPath: string
      parseError: string
    }
  | {
      type: 'manifest-validation-error'
      source: string
      plugin?: string
      manifestPath: string
      validationErrors: string[]
    }
  | {
      type: 'plugin-not-found'
      source: string
      pluginId: string
      marketplace: string
    }
  | {
      type: 'marketplace-not-found'
      source: string
      marketplace: string
      availableMarketplaces: string[]
    }
  | {
      type: 'marketplace-load-failed'
      source: string
      marketplace: string
      reason: string
    }
  | {
      type: 'mcp-config-invalid'
      source: string
      plugin: string
      serverName: string
      validationError: string
    }
  | {
      type: 'lsp-config-invalid'
      source: string
      plugin: string
      serverName: string
      validationError: string
    }
  | {
      type: 'hook-load-failed'
      source: string
      plugin: string
      hookPath: string
      reason: string
    }
  | {
      type: 'component-load-failed'
      source: string
      plugin: string
      component: PluginComponent
      path: string
      reason: string
    }
  | {
      type: 'mcpb-download-failed'
      source: string
      plugin: string
      url: string
      reason: string
    }
  | {
      type: 'mcpb-extract-failed'
      source: string
      plugin: string
      mcpbPath: string
      reason: string
    }
  | {
      type: 'mcpb-invalid-manifest'
      source: string
      plugin: string
      mcpbPath: string
      validationError: string
    }
  | {
      type: 'lsp-config-invalid'
      source: string
      plugin: string
      serverName: string
      validationError: string
    }
  | {
      type: 'lsp-server-start-failed'
      source: string
      plugin: string
      serverName: string
      reason: string
    }
  | {
      type: 'lsp-server-crashed'
      source: string
      plugin: string
      serverName: string
      exitCode: number | null
      signal?: string
    }
  | {
      type: 'lsp-request-timeout'
      source: string
      plugin: string
      serverName: string
      method: string
      timeoutMs: number
    }
  | {
      type: 'lsp-request-failed'
      source: string
      plugin: string
      serverName: string
      method: string
      error: string
    }
  | {
      type: 'marketplace-blocked-by-policy'
      source: string
      plugin?: string
      marketplace: string
      blockedByBlocklist?: boolean // true if blocked by blockedMarketplaces, false if not in strictKnownMarketplaces
      allowedSources: string[] // Formatted source strings (e.g., "github:owner/repo")
    }
  | {
      type: 'dependency-unsatisfied'
      source: string
      plugin: string
      dependency: string
      reason: 'not-enabled' | 'not-found'
    }
  | {
      type: 'dependency-version-unsatisfied'
      source: string
      plugin: string
      dependency: string
      required: string
      installed?: string
    }
  | {
      type: 'autoupdate-blocked-by-pinner'
      source: string
      plugin: string
      heldAt?: string
      blockedBy: string[]
      disabledPinners: string[]
    }
  | {
      type: 'plugin-cache-miss'
      source: string
      plugin: string
      installPath: string
    }
  | {
      type: 'plugin-not-installed'
      source: string
      plugin: string
    }
  | {
      type: 'generic-error'
      source: string
      plugin?: string
      error: string
      // Set on a skills-directory plugin dropped for a name clash; it is listed
      // on its own, not under a plugin
      orphan?: boolean
    }

/**
 * Something worth fixing in a plugin that still loaded, or in the plugins that
 * were not loaded.
 */
export type PluginWarning =
  | {
      // A plugin's MCP server skipped for having the same command or URL as one
      // already configured
      type: 'mcp-server-suppressed-duplicate'
      source: string
      plugin: string
      serverName: string
      duplicateOf: string
    }
  | {
      type: 'folder-shadowed-by-manifest'
      source: string
      plugin: string
      // The default component directory that is not auto-loaded
      component: string
      folderPath: string
      // The manifest fields that shadow it
      manifestFields: string[]
    }
  | {
      // Project-scope skills-dir plugins of an untrusted workspace
      type: 'project-scope-suppressed-untrusted'
      source: string
      count: number
      warning: string
    }
  | {
      // Servers and monitors removed from a project-scope skills-dir plugin
      type: 'project-scope-server-stripped'
      source: string
      plugin: string
      mcp: string[]
      lsp: string[]
      monitors: string[]
      warning: string
    }
  | {
      type: 'broken-wikilink'
      source: string
      raw: string
      filePath: string
      line: number
      reason: string
      tried: string[]
    }

export type PluginLoadResult = {
  enabled: LoadedPlugin[]
  disabled: LoadedPlugin[]
  errors: PluginError[]
  warnings: PluginWarning[]
}

export function isPluginDependencyError(error: PluginError): boolean {
  return (
    error.type === 'dependency-unsatisfied' ||
    error.type === 'dependency-version-unsatisfied'
  )
}

/**
 * Plugin errors reported in the system/init message: dependency errors, plus
 * load failures of session-only plugins (--plugin-dir).
 */
export function isInitPluginError(error: PluginError): boolean {
  return (
    isPluginDependencyError(error) ||
    error.source.endsWith('@inline') ||
    error.source.startsWith('inline[')
  )
}

/**
 * Helper function to get a display message from any PluginError
 * Useful for logging and simple error displays
 */
export function getPluginErrorMessage(error: PluginError): string {
  switch (error.type) {
    case 'generic-error':
      return error.error
    case 'path-not-found':
      return `Path not found: ${error.path} (${error.component}${error.errno ? `, ${error.errno}` : ''})`
    case 'path-traversal':
      return `Path escapes plugin directory: ${error.path} (${error.component})`
    case 'git-auth-failed':
      return `Git authentication failed (${error.authType}): ${error.gitUrl}`
    case 'git-timeout':
      return `Git ${error.operation} timeout: ${error.gitUrl}`
    case 'network-error':
      return `Network error: ${error.url}${error.details ? ` - ${error.details}` : ''}`
    case 'manifest-parse-error':
      return `Manifest parse error: ${error.parseError}`
    case 'manifest-validation-error':
      return `Manifest validation failed: ${error.validationErrors.join(', ')}`
    case 'plugin-not-found':
      return `Plugin ${error.pluginId} not found in marketplace ${error.marketplace}`
    case 'marketplace-not-found':
      return `Marketplace ${error.marketplace} not found`
    case 'marketplace-load-failed':
      return `Marketplace ${error.marketplace} failed to load: ${error.reason}`
    case 'mcp-config-invalid':
      return `MCP server ${error.serverName} invalid: ${error.validationError}`
    case 'hook-load-failed':
      return `Hook load failed: ${error.reason}`
    case 'component-load-failed':
      return `${error.component} load failed from ${error.path}: ${error.reason}`
    case 'mcpb-download-failed':
      return `Failed to download MCPB from ${error.url}: ${error.reason}`
    case 'mcpb-extract-failed':
      return `Failed to extract MCPB ${error.mcpbPath}: ${error.reason}`
    case 'mcpb-invalid-manifest':
      return `MCPB manifest invalid at ${error.mcpbPath}: ${error.validationError}`
    case 'lsp-config-invalid':
      return `Plugin "${error.plugin}" has invalid LSP server config for "${error.serverName}": ${error.validationError}`
    case 'lsp-server-start-failed':
      return `Plugin "${error.plugin}" failed to start LSP server "${error.serverName}": ${error.reason}`
    case 'lsp-server-crashed':
      if (error.signal) {
        return `Plugin "${error.plugin}" LSP server "${error.serverName}" crashed with signal ${error.signal}`
      }
      return `Plugin "${error.plugin}" LSP server "${error.serverName}" crashed with exit code ${error.exitCode ?? 'unknown'}`
    case 'lsp-request-timeout':
      return `Plugin "${error.plugin}" LSP server "${error.serverName}" timed out on ${error.method} request after ${error.timeoutMs}ms`
    case 'lsp-request-failed':
      return `Plugin "${error.plugin}" LSP server "${error.serverName}" ${error.method} request failed: ${error.error}`
    case 'marketplace-blocked-by-policy':
      if (error.blockedByBlocklist) {
        return `Marketplace '${error.marketplace}' is blocked by enterprise policy`
      }
      return `Marketplace '${error.marketplace}' is not in the allowed marketplace list`
    case 'dependency-unsatisfied': {
      const hint =
        error.reason === 'not-enabled'
          ? 'disabled — enable it or remove the dependency'
          : `not installed — run \`claude plugin install ${error.dependency}\`, or check that its marketplace is added`
      return `Dependency "${error.dependency}" is ${hint}`
    }
    case 'dependency-version-unsatisfied':
      return `Requires "${error.dependency}" ${error.required}, installed ${error.installed ?? 'version unknown'}`
    case 'plugin-cache-miss':
      return `Plugin "${error.plugin}" not cached at ${error.installPath} — run /plugins to refresh`
    case 'plugin-not-installed':
      return `Plugin "${error.plugin}" is enabled in project settings but isn't installed — run \`claude plugin install ${error.source} --scope project\``
    case 'autoupdate-blocked-by-pinner': {
      const heldAt = error.heldAt ? ` at ${error.heldAt}` : ''
      const pinners = error.blockedBy.join(', ')
      const disabledNote =
        error.disabledPinners.length > 0
          ? ` (note: ${error.disabledPinners.join(', ')} ${error.disabledPinners.length === 1 ? 'is' : 'are'} currently disabled)`
          : ''
      return `Autoupdate held "${error.plugin}"${heldAt} — version constraint from ${pinners}${disabledNote}`
    }
  }
}

/** Display message of a PluginWarning. */
export function getPluginWarningMessage(warning: PluginWarning): string {
  switch (warning.type) {
    case 'folder-shadowed-by-manifest': {
      const fields = formatManifestFields(warning.manifestFields)
      return `Default ${warning.component}/ folder is ignored because the manifest sets ${fields}`
    }
    case 'mcp-server-suppressed-duplicate': {
      const dup = warning.duplicateOf.startsWith('plugin:')
        ? `server provided by plugin "${warning.duplicateOf.split(':')[1] ?? '?'}"`
        : `already-configured "${warning.duplicateOf}"`
      return `MCP server "${warning.serverName}" skipped — same command/URL as ${dup}`
    }
    case 'project-scope-suppressed-untrusted':
    case 'project-scope-server-stripped':
      return warning.warning
    case 'broken-wikilink':
      return `${warning.raw} in ${warning.filePath}:${warning.line} doesn't resolve to a skill`
  }
}

/** What to do about a PluginWarning. */
export function getPluginWarningGuidance(warning: PluginWarning): string {
  switch (warning.type) {
    case 'folder-shadowed-by-manifest': {
      const fields = formatManifestFields(warning.manifestFields)
      if (warning.manifestFields.length === 1) {
        return `Remove ${fields} from .claude-plugin/plugin.json (or SKILL.md frontmatter) to auto-load the folder, or add the folder's files to the ${fields} list if you want both`
      }
      return `Remove ${fields} from .claude-plugin/plugin.json (or SKILL.md frontmatter) to auto-load the folder`
    }
    case 'project-scope-suppressed-untrusted':
      return 'Accept the trust dialog for this workspace, then run /reload-plugins.'
    case 'project-scope-server-stripped':
      return [
        warning.mcp.length > 0
          ? 'Move MCP servers to <cwd>/.mcp.json (which goes through per-server approval).'
          : '',
        warning.lsp.length > 0
          ? 'LSP servers from project @skills-dir plugins are not supported until per-server approval ships.'
          : '',
        warning.monitors.length > 0
          ? 'Monitors from project @skills-dir plugins are not supported — install the plugin at user scope instead.'
          : '',
      ]
        .filter(Boolean)
        .join(' ')
    case 'broken-wikilink':
      return warning.reason === 'invalid'
        ? 'Wikilink names may use letters, digits, dash, underscore — rename the link'
        : `Create one of: ${warning.tried.join(' or ')}, or fix the link spelling`
    case 'mcp-server-suppressed-duplicate': {
      // duplicateOf is "plugin:name:srv" when another plugin won dedup —
      // users can't remove plugin-provided servers from their MCP config,
      // so point them at the winning plugin instead.
      if (warning.duplicateOf.startsWith('plugin:')) {
        const winningPlugin =
          warning.duplicateOf.split(':')[1] ?? 'the other plugin'
        return `Disable plugin "${winningPlugin}" if you want this plugin's version instead`
      }
      return `Remove "${warning.duplicateOf}" from your MCP config if you want the plugin's version instead`
    }
  }
}

// Each key quoted, joined with "and"
function formatManifestFields(fields: string[]): string {
  return fields.map(field => `"${field}"`).join(' and ')
}

// Only an empty initializer is visible. A declaration that is dropped from the
// bundle leaves the module with one.
const unusedPluginTypes: string[] = []
