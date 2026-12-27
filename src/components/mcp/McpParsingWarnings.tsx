import React, { useMemo } from 'react'
import {
  doesEnterpriseMcpConfigExist,
  findMcpServerScopeConflicts,
  getMcpConfigsByScope,
} from 'src/services/mcp/config.js'
import type {
  ConfigScope,
  ScopedMcpServerConfig,
} from 'src/services/mcp/types.js'
import {
  describeMcpConfigFilePath,
  getProjectMcpServerStatus,
  getScopeLabel,
} from 'src/services/mcp/utils.js'
import { isRestrictedToPluginOnly } from 'src/utils/settings/pluginOnlyPolicy.js'
import type { ValidationError } from 'src/utils/settings/validation.js'
import { Box, Link, Text } from '../../ink.js'
import { Tree } from '../design-system/Tree.js'

function McpConfigErrorSection({
  scope,
  parsingErrors,
  warnings,
}: {
  scope: ConfigScope
  parsingErrors: ValidationError[]
  warnings: ValidationError[]
}): React.ReactNode {
  const hasErrors = parsingErrors.length > 0
  const hasWarnings = warnings.length > 0

  if (!hasErrors && !hasWarnings) {
    return null
  }

  // Errors from a single file show that file as the location; entries from
  // another file name it
  const defaultPath = describeMcpConfigFilePath(scope)
  const files = new Set(
    [...parsingErrors, ...warnings].map(e => e.file).filter(Boolean),
  )
  const location = files.size === 1 ? [...files][0] : defaultPath

  return (
    <Box flexDirection="column" marginTop={1}>
      <Box>
        {(hasErrors || hasWarnings) && (
          <Text color={hasErrors ? 'error' : 'warning'}>
            [{hasErrors ? 'Failed to parse' : 'Contains warnings'}]{' '}
          </Text>
        )}
        <Text>{getScopeLabel(scope)}</Text>
      </Box>
      <Box>
        <Text dimColor>Location: </Text>
        <Text dimColor>{location}</Text>
      </Box>
      <Box marginLeft={1}>
        <Tree variant="tree">
          {parsingErrors.map((error, i) => {
            const serverName = error.mcpErrorMetadata?.serverName
            const showFile = error.file && error.file !== location
            return (
              <Tree.Node key={`error-${i}`}>
                <Text>
                  <Text color="error">[Error]</Text>
                  <Text dimColor>
                    {' '}
                    {showFile && `(${error.file}) `}
                    {serverName && `[${serverName}] `}
                    {error.path && error.path !== '' ? `${error.path}: ` : ''}
                    {error.message}
                  </Text>
                </Text>
              </Tree.Node>
            )
          })}
          {warnings.map((warning, i) => {
            const serverName = warning.mcpErrorMetadata?.serverName
            const showFile = warning.file && warning.file !== location

            return (
              <Tree.Node key={`warning-${i}`}>
                <Text>
                  <Text color="warning">[Warning]</Text>
                  <Text dimColor>
                    {' '}
                    {showFile && `(${warning.file}) `}
                    {serverName && `[${serverName}] `}
                    {warning.path && warning.path !== ''
                      ? `${warning.path}: `
                      : ''}
                    {warning.message}
                  </Text>
                </Text>
              </Tree.Node>
            )
          })}
        </Tree>
      </Box>
    </Box>
  )
}

export function McpParsingWarnings(): React.ReactNode {
  // Config files don't change during dialog lifetime; read once on mount
  // to avoid blocking file IO on every re-render.
  const { scopes, conflicts } = useMemo(() => {
    const scopes = [
      { scope: 'user', config: getMcpConfigsByScope('user') },
      { scope: 'project', config: getMcpConfigsByScope('project') },
      { scope: 'local', config: getMcpConfigsByScope('local') },
      { scope: 'enterprise', config: getMcpConfigsByScope('enterprise') },
    ] satisfies Array<{
      scope: ConfigScope
      config: {
        servers: Record<string, ScopedMcpServerConfig>
        errors: ValidationError[]
      }
    }>
    const conflicts = findMcpServerScopeConflicts(
      scopes
        .filter(s => s.scope !== 'enterprise')
        .map(s => ({ scope: s.scope, servers: s.config.servers })),
    )
    return {
      scopes: hideOverriddenScopeWarnings(scopes, {
        enterpriseActive: doesEnterpriseMcpConfigExist(),
        mcpLocked: isRestrictedToPluginOnly('mcp'),
        isProjectServerApproved: name =>
          getProjectMcpServerStatus(name) === 'approved',
      }),
      conflicts,
    }
  }, [])

  const hasParsingErrors = scopes.some(
    ({ config }) => filterErrors(config.errors, 'fatal').length > 0,
  )
  const hasWarnings =
    conflicts.length > 0 ||
    scopes.some(
      ({ config }) => filterErrors(config.errors, 'warning').length > 0,
    )

  if (!hasParsingErrors && !hasWarnings) {
    return null
  }

  return (
    <Box flexDirection="column" marginTop={1} marginBottom={1}>
      <Text bold>MCP Config Diagnostics</Text>
      <Box marginTop={1}>
        <Text dimColor>
          For help configuring MCP servers, see:{' '}
          <Link url="https://code.claude.com/docs/en/mcp">
            https://code.claude.com/docs/en/mcp
          </Link>
        </Text>
      </Box>
      {scopes.map(({ scope, config }) => (
        <McpConfigErrorSection
          key={scope}
          scope={scope}
          parsingErrors={filterErrors(config.errors, 'fatal')}
          warnings={filterErrors(config.errors, 'warning')}
        />
      ))}
      {conflicts.length > 0 && (
        <Box flexDirection="column" marginTop={1}>
          <Text color="warning">[Conflicting scopes]</Text>
          <Box marginLeft={1} flexDirection="column">
            {conflicts.map((conflict, i) => (
              <Box key={`conflict-${i}`} flexDirection="column">
                <Text>
                  <Text dimColor>└ </Text>
                  <Text color="warning">[Warning]</Text>
                  <Text dimColor> {conflict.message}</Text>
                </Text>
                {conflict.suggestion && (
                  <Text dimColor>
                    {'  '}Suggestion: {conflict.suggestion}
                  </Text>
                )}
              </Box>
            ))}
          </Box>
        </Box>
      )}
      {/* TODO: Add additional diagnostic sections:
       * - Duplicate Server Names (check for servers with same name across scopes)
       * This section should include:
       * - File paths where each server is defined
       * - More detailed location info for user/local scopes
       * - Approved / disabled status of servers
       */}
    </Box>
  )
}

function filterErrors(
  errors: ValidationError[],
  severity: 'fatal' | 'warning',
): ValidationError[] {
  return errors.filter(e => e.mcpErrorMetadata?.severity === severity)
}

/**
 * Drops the parsing warnings that don't affect the effective configuration.
 * With an enterprise config or MCP locked to plugins, a non-enterprise scope
 * loses all its warnings; otherwise a warning about a server goes when a
 * higher-precedence scope (later in `scopes`) also defines it — a project
 * entry counts only once approved. Fatal errors are kept.
 */
function hideOverriddenScopeWarnings<
  T extends {
    scope: ConfigScope
    config: {
      servers: Record<string, ScopedMcpServerConfig>
      errors: ValidationError[]
    }
  },
>(
  scopes: T[],
  options: {
    enterpriseActive: boolean
    mcpLocked: boolean
    isProjectServerApproved: (name: string) => boolean
  },
) {
  const definesServer = (entry: T, name: string) => {
    if (!(name in entry.config.servers)) return false
    if (entry.scope === 'project') return options.isProjectServerApproved(name)
    return true
  }
  return scopes.map((entry, index) => {
    const hideAll =
      entry.scope !== 'enterprise' &&
      (options.enterpriseActive || options.mcpLocked)
    const higherScopes = scopes.slice(index + 1)
    const isOverridden = (name: string) =>
      higherScopes.some(other => definesServer(other, name))
    return {
      ...entry,
      config: {
        ...entry.config,
        errors: entry.config.errors.filter(error => {
          if (error.mcpErrorMetadata?.severity !== 'warning') return true
          if (hideAll) return false
          const serverName = error.mcpErrorMetadata.serverName
          return !serverName || !isOverridden(serverName)
        }),
      },
    }
  })
}
