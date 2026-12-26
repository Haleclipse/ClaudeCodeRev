import figures from 'figures'
import React, { useCallback, useState } from 'react'
import { getMainThreadAgentType } from '../../bootstrap/state.js'
import type { CommandResultDisplay } from '../../commands.js'
import { Box, color, Link, Text, useTheme } from '../../ink.js'
import { useKeybindings } from '../../keybindings/useKeybinding.js'
import type { SuppressedClaudeAiConnector } from '../../services/mcp/config.js'
import type { ConfigScope } from '../../services/mcp/types.js'
import { describeMcpConfigFilePath } from '../../services/mcp/utils.js'
import { uniq } from '../../utils/array.js'
import { isDebugMode } from '../../utils/debug.js'
import { plural } from '../../utils/stringUtils.js'
import { ConfigurableShortcutHint } from '../ConfigurableShortcutHint.js'
import { Annotation } from '../design-system/Annotation.js'
import { Byline } from '../design-system/Byline.js'
import { Dialog } from '../design-system/Dialog.js'
import { KeyboardShortcutHint } from '../design-system/KeyboardShortcutHint.js'
import { McpParsingWarnings } from './McpParsingWarnings.js'
import type { AgentMcpServerInfo, ServerInfo } from './types.js'

type Props = {
  servers: ServerInfo[]
  suppressedClaudeAiConnectors?: SuppressedClaudeAiConnector[]
  /** Tool count of each listed server, by name */
  toolCountsByServer?: Record<string, number>
  agentServers: AgentMcpServerInfo[]
  onSelectServer: (server: ServerInfo) => void
  onSelectAgentServer: (agentServer: AgentMcpServerInfo) => void
  onComplete: (
    result?: string,
    options?: { display?: CommandResultDisplay },
  ) => void
  defaultTab?: string
}

type SelectableItem =
  | { type: 'server'; server: ServerInfo }
  | { type: 'agent-server'; agentServer: AgentMcpServerInfo }

// Define scope order for display (constant, outside component)
// 'dynamic' (built-in) is rendered separately at the end
const SCOPE_ORDER: ConfigScope[] = [
  'project',
  'local',
  'user',
  'enterprise',
  'agent',
]

// Get scope heading parts (label is bold, path is grey)
function getScopeHeading(scope: ConfigScope): { label: string; path?: string } {
  switch (scope) {
    case 'project':
      return { label: 'Project MCPs', path: describeMcpConfigFilePath(scope) }
    case 'user':
      return { label: 'User MCPs', path: describeMcpConfigFilePath(scope) }
    case 'local':
      return { label: 'Local MCPs', path: describeMcpConfigFilePath(scope) }
    case 'enterprise':
      return { label: 'Enterprise MCPs' }
    case 'agent': {
      const agentType = getMainThreadAgentType()
      return {
        label: 'Active agent MCPs',
        path: agentType ? `@${agentType} frontmatter` : 'agent frontmatter',
      }
    }
    case 'dynamic':
      return { label: 'Built-in MCPs', path: 'always available' }
    default:
      return { label: scope }
  }
}

// How to get back a claude.ai connector hidden as a duplicate
function SuppressedConnectorHint({
  s,
}: {
  s: SuppressedClaudeAiConnector
}): React.ReactNode {
  if (s.duplicateOf.startsWith('plugin:')) {
    return (
      <Text dimColor>
        To use this connector instead, disable the plugin server in /plugins
      </Text>
    )
  }
  switch (s.duplicateOfScope) {
    case 'local':
    case 'user':
    case 'project':
      return (
        <Text dimColor>
          To use this connector instead:{' '}
          <Text bold>claude mcp remove {s.duplicateOf}</Text>
        </Text>
      )
    case 'dynamic':
      return (
        <Text dimColor>
          To use this connector instead, drop it from your --mcp-config flag
        </Text>
      )
    case 'enterprise':
    case 'managed':
      return <Text dimColor>An admin-managed server takes precedence here</Text>
    default:
      return (
        <Text dimColor>
          To use this connector instead, remove the duplicate server from your
          configuration
        </Text>
      )
  }
}

// Group servers by scope
function groupServersByScope(
  serverList: ServerInfo[],
): Map<ConfigScope, ServerInfo[]> {
  const groups = new Map<ConfigScope, ServerInfo[]>()
  for (const server of serverList) {
    const scope = server.scope
    if (!groups.has(scope)) {
      groups.set(scope, [])
    }
    groups.get(scope)!.push(server)
  }
  // Sort servers within each group alphabetically
  for (const [, groupServers] of groups) {
    groupServers.sort((a, b) => a.name.localeCompare(b.name))
  }
  return groups
}

export function MCPListPanel({
  servers,
  suppressedClaudeAiConnectors = [],
  toolCountsByServer = {},
  agentServers,
  onSelectServer,
  onSelectAgentServer,
  onComplete,
}: Props): React.ReactNode {
  const [selectedIndex, setSelectedIndex] = useState(0)

  // Servers the main-thread agent contributed are listed under their own
  // scope, so keep them out of the agent-only section.
  const agentOnlyServers = React.useMemo(() => {
    const listed = new Set(
      servers.filter(s => s.scope === 'agent').map(s => s.name),
    )
    if (listed.size === 0) return agentServers
    return agentServers.filter(s => !listed.has(s.name))
  }, [servers, agentServers])

  // Non-claudeai servers grouped by scope
  const serversByScope = React.useMemo(() => {
    const regularServers = servers.filter(
      s => s.client.config.type !== 'claudeai-proxy',
    )
    return groupServersByScope(regularServers)
  }, [servers])

  const claudeAiServers = React.useMemo(
    () =>
      servers
        .filter(s => s.client.config.type === 'claudeai-proxy')
        .sort((a, b) => a.name.localeCompare(b.name)),
    [servers],
  )

  // Built-in (dynamic) servers - rendered last
  const dynamicServers = React.useMemo(
    () =>
      (serversByScope.get('dynamic') ?? []).sort((a, b) =>
        a.name.localeCompare(b.name),
      ),
    [serversByScope],
  )

  // Pre-compute dynamic heading for render
  const dynamicHeading = getScopeHeading('dynamic')

  // Build flat list of selectable items in display order
  const selectableItems = React.useMemo(() => {
    const items: SelectableItem[] = []
    for (const scope of SCOPE_ORDER) {
      const scopeServers = serversByScope.get(scope) ?? []
      for (const server of scopeServers) {
        items.push({ type: 'server', server })
      }
    }
    for (const server of claudeAiServers) {
      items.push({ type: 'server', server })
    }
    for (const agentServer of agentOnlyServers) {
      items.push({ type: 'agent-server', agentServer })
    }
    // Dynamic (built-in) servers come last
    for (const server of dynamicServers) {
      items.push({ type: 'server', server })
    }
    return items
  }, [serversByScope, claudeAiServers, agentOnlyServers, dynamicServers])

  const handleCancel = useCallback((): void => {
    onComplete('MCP dialog dismissed', {
      display: 'system',
    })
  }, [onComplete])

  const handleSelect = useCallback((): void => {
    const item = selectableItems[selectedIndex]
    if (!item) return
    if (item.type === 'server') {
      onSelectServer(item.server)
    } else if (item.type === 'agent-server') {
      onSelectAgentServer(item.agentServer)
    }
  }, [selectableItems, selectedIndex, onSelectServer, onSelectAgentServer])

  // Use configurable keybindings for navigation and selection
  useKeybindings(
    {
      'confirm:previous': () =>
        setSelectedIndex(prev =>
          prev === 0 ? selectableItems.length - 1 : prev - 1,
        ),
      'confirm:next': () =>
        setSelectedIndex(prev =>
          prev === selectableItems.length - 1 ? 0 : prev + 1,
        ),
      'confirm:yes': handleSelect,
      'confirm:no': handleCancel,
    },
    { context: 'Confirmation' },
  )

  // Build index lookup for each server
  const getServerIndex = (server: ServerInfo): number => {
    return selectableItems.findIndex(
      item => item.type === 'server' && item.server === server,
    )
  }

  const getAgentServerIndex = (agentServer: AgentMcpServerInfo): number => {
    return selectableItems.findIndex(
      item => item.type === 'agent-server' && item.agentServer === agentServer,
    )
  }

  const debugMode = isDebugMode()
  const hasFailedClients = servers.some(s => s.client.type === 'failed')

  if (
    servers.length === 0 &&
    agentOnlyServers.length === 0 &&
    suppressedClaudeAiConnectors.length === 0
  ) {
    return null
  }

  const totalServers = servers.length + agentOnlyServers.length

  return (
    <Box flexDirection="column">
      <McpParsingWarnings />

      <Dialog
        title="Manage MCP servers"
        subtitle={`${totalServers} ${plural(totalServers, 'server')}`}
        onCancel={handleCancel}
        hideInputGuide
      >
        <Box flexDirection="column">
          {/* Regular servers grouped by scope */}
          {SCOPE_ORDER.map(scope => {
            const scopeServers = serversByScope.get(scope)
            if (!scopeServers || scopeServers.length === 0) return null
            const heading = getScopeHeading(scope)
            return (
              <Box key={scope} flexDirection="column" marginBottom={1}>
                <Box paddingLeft={2}>
                  <Text bold>{heading.label}</Text>
                  <Annotation when={heading.path ?? false}>
                    {heading.path}
                  </Annotation>
                </Box>
                {scopeServers.map(server => {
                  const index = getServerIndex(server)
                  return (
                    <ServerItem
                      key={`${server.name}-${index}`}
                      server={server}
                      isSelected={selectedIndex === index}
                      toolCount={toolCountsByServer[server.name]}
                    />
                  )
                })}
              </Box>
            )
          })}

          {/* Claude.ai servers section */}
          {(claudeAiServers.length > 0 ||
            suppressedClaudeAiConnectors.length > 0) && (
            <Box flexDirection="column" marginBottom={1}>
              <Box paddingLeft={2}>
                <Text bold>claude.ai</Text>
              </Box>
              {claudeAiServers.map(server => {
                const index = getServerIndex(server)
                return (
                  <ServerItem
                    key={`${server.name}-${index}`}
                    server={server}
                    isSelected={selectedIndex === index}
                    toolCount={toolCountsByServer[server.name]}
                  />
                )
              })}
              {/* Hidden duplicates: listed, not selectable */}
              {suppressedClaudeAiConnectors.map(connector => (
                <Box key={connector.name} flexDirection="column">
                  <Box>
                    <Text>{'  '}</Text>
                    <Text>{connector.name}</Text>
                    <Text dimColor>
                      {' '}
                      · {figures.radioOff} hidden — same URL as your server{' '}
                      '{connector.duplicateOf}'
                    </Text>
                  </Box>
                  <Box paddingLeft={4}>
                    <SuppressedConnectorHint s={connector} />
                  </Box>
                </Box>
              ))}
            </Box>
          )}

          {/* Agent servers section - grouped by source agent */}
          {agentOnlyServers.length > 0 && (
            <Box flexDirection="column" marginBottom={1}>
              <Box paddingLeft={2}>
                <Text bold>Agent MCPs</Text>
              </Box>
              {/* Group servers by source agent */}
              {uniq(agentOnlyServers.flatMap(s => s.sourceAgents)).map(
                agentName => (
                  <Box key={agentName} flexDirection="column" marginTop={1}>
                    <Box paddingLeft={2}>
                      <Text dimColor>@{agentName}</Text>
                    </Box>
                    {agentOnlyServers
                      .filter(s => s.sourceAgents.includes(agentName))
                      .map(agentServer => {
                        const index = getAgentServerIndex(agentServer)
                        return (
                          <AgentServerItem
                            key={`agent-${agentServer.name}-${index}`}
                            agentServer={agentServer}
                            isSelected={selectedIndex === index}
                          />
                        )
                      })}
                  </Box>
                ),
              )}
            </Box>
          )}

          {/* Built-in (dynamic) servers section - always last */}
          {dynamicServers.length > 0 && (
            <Box flexDirection="column" marginBottom={1}>
              <Box paddingLeft={2}>
                <Text bold>{dynamicHeading.label}</Text>
                <Annotation when={dynamicHeading.path ?? false}>
                  {dynamicHeading.path}
                </Annotation>
              </Box>
              {dynamicServers.map(server => {
                const index = getServerIndex(server)
                return (
                  <ServerItem
                    key={`${server.name}-${index}`}
                    server={server}
                    isSelected={selectedIndex === index}
                    toolCount={toolCountsByServer[server.name]}
                  />
                )
              })}
            </Box>
          )}

          {/* Footer info */}
          <Box flexDirection="column">
            {hasFailedClients && (
              <Text dimColor>
                {debugMode
                  ? '※ Error logs shown inline with --debug'
                  : '※ Run claude --debug to see error logs'}
              </Text>
            )}
            <Text dimColor>
              <Link url="https://code.claude.com/docs/en/mcp">
                https://code.claude.com/docs/en/mcp
              </Link>{' '}
              for help
            </Text>
          </Box>
        </Box>
      </Dialog>

      {/* Custom footer with navigation hint */}
      <Box paddingX={1}>
        <Text dimColor italic>
          <Byline>
            <KeyboardShortcutHint
              chord={['up', 'down']}
              format={{ arrowSep: '' }}
              action="navigate"
            />
            <KeyboardShortcutHint chord="enter" action="confirm" />
            <ConfigurableShortcutHint
              action="confirm:no"
              context="Confirmation"
              fallback="Esc"
              description="cancel"
            />
          </Byline>
        </Text>
      </Box>
    </Box>
  )
}

function ServerItem({
  server,
  isSelected,
  toolCount,
}: {
  server: ServerInfo
  isSelected: boolean
  toolCount: number | undefined
}): React.ReactNode {
  const [theme] = useTheme()
  let statusIcon = ''
  let statusText = ''

  if (server.client.type === 'disabled') {
    statusIcon = color('inactive', theme)(figures.radioOff)
    statusText = 'disabled'
  } else if (server.client.type === 'connected') {
    const hasToolsCapability = !!server.client.capabilities?.tools
    if (server.client.toolsListError) {
      statusIcon = color('warning', theme)(figures.triangleUpOutline)
      statusText = 'connected · tools fetch failed'
    } else if (hasToolsCapability && toolCount === 0) {
      statusIcon = color('warning', theme)(figures.triangleUpOutline)
      statusText = 'connected · no tools'
    } else if (hasToolsCapability && toolCount !== undefined) {
      statusIcon = color('success', theme)(figures.tick)
      statusText = `connected · ${toolCount} ${plural(toolCount, 'tool')}`
    } else {
      statusIcon = color('success', theme)(figures.tick)
      statusText = 'connected'
    }
  } else if (server.client.type === 'pending') {
    statusIcon = color('inactive', theme)(figures.radioOff)
    const { reconnectAttempt, maxReconnectAttempts } = server.client
    if (reconnectAttempt && maxReconnectAttempts) {
      statusText = `reconnecting (${reconnectAttempt}/${maxReconnectAttempts})…`
    } else {
      statusText = 'connecting…'
    }
  } else if (server.client.type === 'needs-auth') {
    statusIcon = color('warning', theme)(figures.triangleUpOutline)
    statusText = 'needs authentication'
  } else {
    statusIcon = color('error', theme)(figures.cross)
    statusText = 'failed'
  }

  return (
    <Box>
      <Text color={isSelected ? 'suggestion' : undefined}>
        {isSelected ? `${figures.pointer} ` : '  '}
      </Text>
      <Text color={isSelected ? 'suggestion' : undefined}>{server.name}</Text>
      <Text dimColor={!isSelected}> · {statusIcon} </Text>
      <Text dimColor={!isSelected}>{statusText}</Text>
    </Box>
  )
}

function AgentServerItem({
  agentServer,
  isSelected,
}: {
  agentServer: AgentMcpServerInfo
  isSelected: boolean
}): React.ReactNode {
  const [theme] = useTheme()
  const statusIcon = agentServer.needsAuth
    ? color('warning', theme)(figures.triangleUpOutline)
    : color('inactive', theme)(figures.radioOff)
  const statusText = agentServer.needsAuth ? 'may need auth' : 'agent-only'

  return (
    <Box>
      <Text color={isSelected ? 'suggestion' : undefined}>
        {isSelected ? `${figures.pointer} ` : '  '}
      </Text>
      <Text color={isSelected ? 'suggestion' : undefined}>
        {agentServer.name}
      </Text>
      <Text dimColor={!isSelected}> · {statusIcon} </Text>
      <Text dimColor={!isSelected}>{statusText}</Text>
    </Box>
  )
}
