import figures from 'figures'
import React, { useCallback, useState } from 'react'
import type { CommandResultDisplay } from '../../commands.js'
import { Box, color, Text, useTheme } from '../../ink.js'
import { getMcpConfigByName } from '../../services/mcp/config.js'
import {
  useMcpReconnect,
  useMcpToggleEnabled,
} from '../../services/mcp/MCPConnectionManager.js'
import {
  describeMcpConfigFilePath,
  filterMcpPromptsByServer,
} from '../../services/mcp/utils.js'
import { useAppState } from '../../state/appStoreContext.js'
import { errorMessage } from '../../utils/errors.js'
import { capitalize, plural } from '../../utils/stringUtils.js'
import { ConfigurableShortcutHint } from '../ConfigurableShortcutHint.js'
import { Select } from '../CustomSelect/index.js'
import { Byline } from '../design-system/Byline.js'
import { Dialog } from '../design-system/Dialog.js'
import { KeyboardShortcutHint } from '../design-system/KeyboardShortcutHint.js'
import { StatusIcon } from '../design-system/StatusIcon.js'
import { Table } from '../design-system/Table.js'
import { Spinner } from '../Spinner.js'
import { CapabilitiesSection } from './CapabilitiesSection.js'
import type { StdioServerInfo } from './types.js'
import {
  handleReconnectError,
  handleReconnectResult,
} from './utils/reconnectHelpers.js'

type Props = {
  server: StdioServerInfo
  serverToolsCount: number
  onViewTools: () => void
  onCancel: () => void
  onComplete: (
    result?: string,
    options?: { display?: CommandResultDisplay },
  ) => void
  borderless?: boolean
}

export function MCPStdioServerMenu({
  server,
  serverToolsCount,
  onViewTools,
  onCancel,
  onComplete,
  borderless = false,
}: Props): React.ReactNode {
  const [theme] = useTheme()
  const mcp = useAppState(s => s.mcp)
  const reconnectMcpServer = useMcpReconnect()
  const toggleMcpServer = useMcpToggleEnabled()
  const [isReconnecting, setIsReconnecting] = useState(false)

  const handleToggleEnabled = useCallback(async () => {
    const wasEnabled = server.client.type !== 'disabled'

    try {
      await toggleMcpServer(server.name)
      // Return to the server list so user can continue managing other servers
      onCancel()
    } catch (err) {
      const action = wasEnabled ? 'disable' : 'enable'
      onComplete(
        `Failed to ${action} MCP server '${server.name}': ${errorMessage(err)}`,
      )
    }
  }, [server.client.type, server.name, toggleMcpServer, onCancel, onComplete])

  const capitalizedServerName = capitalize(String(server.name))

  // Count MCP prompts for this server (skills are shown in /skills, not here)
  const serverCommandsCount = filterMcpPromptsByServer(
    mcp.commands,
    server.name,
  ).length

  const menuOptions = []

  // Only show "View tools" if server is not disabled and has tools
  if (server.client.type !== 'disabled' && serverToolsCount > 0) {
    menuOptions.push({
      label: 'View tools',
      value: 'tools',
    })
  }

  // Only show reconnect option if the server is not disabled
  if (server.client.type !== 'disabled') {
    menuOptions.push({
      label: 'Reconnect',
      value: 'reconnectMcpServer',
    })
  }

  menuOptions.push({
    label: server.client.type !== 'disabled' ? 'Disable' : 'Enable',
    value: 'toggle-enabled',
  })

  // If there are no other options, add a back option so Select handles escape
  if (menuOptions.length === 0) {
    menuOptions.push({
      label: 'Back',
      value: 'back',
    })
  }

  if (isReconnecting) {
    return (
      <Dialog
        title={`${capitalizedServerName} MCP Server`}
        onCancel={() => {}}
        hideBorder={borderless}
        hideInputGuide
      >
        <Text color="text">
          Reconnecting to <Text bold>{server.name}</Text>
        </Text>
        <Box>
          <Spinner />
          <Text> Restarting MCP server process</Text>
        </Box>
        <Text dimColor>This may take a few moments.</Text>
      </Dialog>
    )
  }

  return (
    <Dialog
      title={`${capitalizedServerName} MCP Server`}
      onCancel={onCancel}
      hideBorder={borderless}
      inputGuide={
        <Byline>
          <KeyboardShortcutHint
            chord={['up', 'down']}
            format={{ arrowSep: '' }}
            action="navigate"
          />
          <KeyboardShortcutHint chord="enter" action="select" />
          <ConfigurableShortcutHint
            action="confirm:no"
            context="Confirmation"
            fallback="Esc"
            description="back"
          />
        </Byline>
      }
    >
      <Box flexDirection="column" gap={0}>
        <Table box="plain" columns={[{ bold: true }, {}]}>
          <Table.Row>
            <>Status:</>
            {server.client.type === 'disabled' ? (
              <Text>
                {color('inactive', theme)(figures.radioOff)} disabled
              </Text>
            ) : server.client.type === 'connected' ? (
              server.client.toolsListError ? (
                <Text>
                  <StatusIcon status="warning" withSpace />
                  connected · tools fetch failed
                </Text>
              ) : server.client.capabilities?.tools && serverToolsCount === 0 ? (
                <Text>
                  <StatusIcon status="warning" withSpace />
                  connected · no tools
                </Text>
              ) : (
                <Text>
                  <StatusIcon status="success" withSpace />
                  connected
                </Text>
              )
            ) : server.client.type === 'pending' ? (
              <Text>
                <StatusIcon status="pending" withSpace />
                connecting…
              </Text>
            ) : (
              <Text>
                <StatusIcon status="error" withSpace />
                failed
              </Text>
            )}
          </Table.Row>

          <Table.Row>
            <>Command:</>
            <Text dimColor>{server.config.command}</Text>
          </Table.Row>

          {server.config.args && server.config.args.length > 0 && (
            <Table.Row>
              <>Args:</>
              <Text dimColor>{server.config.args.join(' ')}</Text>
            </Table.Row>
          )}

          <Table.Row>
            <>Config location:</>
            <Text dimColor>
              {describeMcpConfigFilePath(
                getMcpConfigByName(server.name)?.scope ?? 'dynamic',
              )}
            </Text>
          </Table.Row>
        </Table>

        {server.client.type === 'connected' && (
          <CapabilitiesSection
            serverToolsCount={serverToolsCount}
            serverPromptsCount={serverCommandsCount}
            serverResourcesCount={mcp.resources[server.name]?.length || 0}
          />
        )}

        {server.client.type === 'connected' && serverToolsCount > 0 && (
          <Box>
            <Text bold>Tools: </Text>
            <Text dimColor>
              {serverToolsCount} {plural(serverToolsCount, 'tool')}
            </Text>
          </Box>
        )}

        {server.client.type === 'connected' && server.client.toolsListError && (
          <Box flexDirection="column">
            <Text bold>Issue: </Text>
            <Text dimColor>{server.client.toolsListError}</Text>
          </Box>
        )}
      </Box>

      {menuOptions.length > 0 && (
        <Box>
          <Select
            options={menuOptions}
            onChange={async value => {
              if (value === 'tools') {
                onViewTools()
              } else if (value === 'reconnectMcpServer') {
                setIsReconnecting(true)
                try {
                  const result = await reconnectMcpServer(server.name)
                  const { message } = handleReconnectResult(
                    result,
                    server.name,
                  )
                  onComplete?.(message)
                } catch (err) {
                  onComplete?.(handleReconnectError(err, server.name))
                } finally {
                  setIsReconnecting(false)
                }
              } else if (value === 'toggle-enabled') {
                await handleToggleEnabled()
              } else if (value === 'back') {
                onCancel()
              }
            }}
            onCancel={onCancel}
          />
        </Box>
      )}
    </Dialog>
  )
}
