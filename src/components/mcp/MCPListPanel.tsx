import figures from 'figures'
import React, { useCallback, useMemo, useState } from 'react'
import { getMainThreadAgentType } from '../../bootstrap/state.js'
import type { CommandResultDisplay } from '../../commands.js'
import { DOWN_ARROW, UP_ARROW } from '../../constants/figures.js'
import {
  useIsInsideModal,
  useModalOrTerminalSize,
} from '../../context/modalContext.js'
import { useTerminalSize } from '../../hooks/useTerminalSize.js'
import { clamp } from '../../ink/layout/geometry.js'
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

// One row of the list; a selectable one has its index among the items
type ListRow = {
  key: string
  node: React.ReactNode
  selectableIndex?: number
}

// Terminal rows not available to the list, outside and inside a modal
const CHROME_ROWS = 12
const MODAL_CHROME_ROWS = 5
// The smallest list height
const MIN_LIST_ROWS = 3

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

function ScopeHeading({
  label,
  path,
}: {
  label: string
  path?: string
}): React.ReactNode {
  return (
    <Box paddingLeft={2}>
      <Text bold>{label}</Text>
      <Annotation when={path ?? false}>{path}</Annotation>
    </Box>
  )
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
  const { rows } = useModalOrTerminalSize(useTerminalSize())
  const isInsideModal = useIsInsideModal()

  // Servers the main-thread agent contributed are listed under their own
  // scope, so keep them out of the agent-only section.
  const agentOnlyServers = useMemo(() => {
    const listed = new Set(
      servers.filter(s => s.scope === 'agent').map(s => s.name),
    )
    if (listed.size === 0) return agentServers
    return agentServers.filter(s => !listed.has(s.name))
  }, [servers, agentServers])

  // Non-claudeai servers grouped by scope
  const serversByScope = useMemo(() => {
    const regularServers = servers.filter(
      s => s.client.config.type !== 'claudeai-proxy',
    )
    return groupServersByScope(regularServers)
  }, [servers])

  const claudeAiServers = useMemo(
    () =>
      servers
        .filter(s => s.client.config.type === 'claudeai-proxy')
        .sort((a, b) => a.name.localeCompare(b.name)),
    [servers],
  )

  // Built-in (dynamic) servers - rendered last
  const dynamicServers = useMemo(
    () =>
      (serversByScope.get('dynamic') ?? []).sort((a, b) =>
        a.name.localeCompare(b.name),
      ),
    [serversByScope],
  )

  // Build flat list of selectable items in display order
  const selectableItems = useMemo(() => {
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

  const debugMode = isDebugMode()
  const hasFailedClients = servers.some(s => s.client.type === 'failed')

  // Headings, spacers and servers as one entry per row, so that the list can be
  // windowed; the items are numbered in the order of selectableItems
  const listRows = useMemo(() => {
    const list: ListRow[] = []
    let index = 0
    function addServer(server: ServerInfo, key: string) {
      const selectableIndex = index++
      list.push({
        key,
        selectableIndex,
        node: (
          <ServerItem
            server={server}
            isSelected={selectedIndex === selectableIndex}
            toolCount={toolCountsByServer[server.name]}
          />
        ),
      })
    }

    // Regular servers grouped by scope
    for (const scope of SCOPE_ORDER) {
      const scopeServers = serversByScope.get(scope)
      if (!scopeServers || scopeServers.length === 0) continue
      const heading = getScopeHeading(scope)
      list.push({
        key: `heading-${scope}`,
        node: <ScopeHeading label={heading.label} path={heading.path} />,
      })
      for (const server of scopeServers) {
        addServer(server, `${scope}-${server.name}`)
      }
      list.push({ key: `spacer-${scope}`, node: <Text> </Text> })
    }

    // Claude.ai servers section
    if (
      claudeAiServers.length > 0 ||
      suppressedClaudeAiConnectors.length > 0
    ) {
      list.push({
        key: 'heading-claudeai',
        node: <ScopeHeading label="claude.ai" />,
      })
      for (const server of claudeAiServers) {
        addServer(server, `claudeai-${server.name}`)
      }
      // Hidden duplicates: listed, not selectable
      for (const connector of suppressedClaudeAiConnectors) {
        list.push({
          key: `suppressed-${connector.name}`,
          node: (
            <Box>
              <Text>{'  '}</Text>
              <Text>{connector.name}</Text>
              <Text dimColor>
                {' '}
                · {figures.radioOff} hidden — same URL as your server '
                {connector.duplicateOf}'
              </Text>
            </Box>
          ),
        })
        list.push({
          key: `suppressed-hint-${connector.name}`,
          node: (
            <Box paddingLeft={4}>
              <SuppressedConnectorHint s={connector} />
            </Box>
          ),
        })
      }
      list.push({ key: 'spacer-claudeai', node: <Text> </Text> })
    }

    // Agent servers section - grouped by source agent
    if (agentOnlyServers.length > 0) {
      list.push({
        key: 'heading-agent-mcps',
        node: <ScopeHeading label="Agent MCPs" />,
      })
      const base = index
      for (const agentName of uniq(
        agentOnlyServers.flatMap(s => s.sourceAgents),
      )) {
        list.push({ key: `spacer-agent-${agentName}`, node: <Text> </Text> })
        list.push({
          key: `subheading-agent-${agentName}`,
          node: (
            <Box paddingLeft={2}>
              <Text dimColor>@{agentName}</Text>
            </Box>
          ),
        })
        for (const agentServer of agentOnlyServers.filter(s =>
          s.sourceAgents.includes(agentName),
        )) {
          // A server under several agents is one selectable item
          const selectableIndex = base + agentOnlyServers.indexOf(agentServer)
          list.push({
            key: `agent-${agentName}-${agentServer.name}`,
            selectableIndex,
            node: (
              <AgentServerItem
                agentServer={agentServer}
                isSelected={selectedIndex === selectableIndex}
              />
            ),
          })
        }
      }
      index = base + agentOnlyServers.length
      list.push({ key: 'spacer-agent-mcps', node: <Text> </Text> })
    }

    // Built-in (dynamic) servers section - always last
    if (dynamicServers.length > 0) {
      const heading = getScopeHeading('dynamic')
      list.push({
        key: 'heading-dynamic',
        node: <ScopeHeading label={heading.label} path={heading.path} />,
      })
      for (const server of dynamicServers) {
        addServer(server, `dynamic-${server.name}`)
      }
      list.push({ key: 'spacer-dynamic', node: <Text> </Text> })
    }

    if (list.at(-1)?.key.startsWith('spacer-')) list.pop()
    return list
  }, [
    serversByScope,
    claudeAiServers,
    suppressedClaudeAiConnectors,
    agentOnlyServers,
    dynamicServers,
    selectedIndex,
    toolCountsByServer,
  ])

  if (
    servers.length === 0 &&
    agentOnlyServers.length === 0 &&
    suppressedClaudeAiConnectors.length === 0
  ) {
    return null
  }

  const totalServers = servers.length + agentOnlyServers.length

  // A list taller than the space left shows a window of rows around the
  // selection, with the counts of rows above and below it
  const reservedRows = isInsideModal ? MODAL_CHROME_ROWS : CHROME_ROWS
  const limit = Math.max(
    MIN_LIST_ROWS,
    rows - reservedRows - (hasFailedClients ? 1 : 0),
  )
  const overflow = listRows.length > limit
  const size = overflow ? Math.max(1, limit - 2) : limit
  const selectedRow = Math.max(
    0,
    listRows.findIndex(row => row.selectableIndex === selectedIndex),
  )
  const start = clamp(
    selectedRow - Math.floor(size / 2),
    0,
    Math.max(0, listRows.length - size),
  )
  const visibleRows = listRows.slice(start, start + size)
  const hiddenAbove = start
  const hiddenBelow = listRows.length - (start + visibleRows.length)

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
          {hiddenAbove > 0 && (
            <Box paddingLeft={2}>
              <Text dimColor>
                {UP_ARROW} {hiddenAbove} more above
              </Text>
            </Box>
          )}
          {visibleRows.map(row => (
            <React.Fragment key={row.key}>{row.node}</React.Fragment>
          ))}
          {hiddenBelow > 0 && (
            <Box paddingLeft={2}>
              <Text dimColor>
                {DOWN_ARROW} {hiddenBelow} more below
              </Text>
            </Box>
          )}

          {/* Footer info, below the scrolling rows */}
          <Box flexDirection="column" marginTop={overflow ? 0 : 1}>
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
            <KeyboardShortcutHint chord={['up', 'down']} action="navigate" />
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
    statusText =
      server.client.errorCode === 'INVALID_CONFIG' ? 'config issue' : 'failed'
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
