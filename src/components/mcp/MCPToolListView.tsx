import React from 'react'
import {
  extractMcpToolDisplayName,
  getMcpDisplayName,
} from '../../services/mcp/mcpStringUtils.js'
import { filterToolsByServer } from '../../services/mcp/utils.js'
import { useAppState } from '../../state/appStoreContext.js'
import type { Tool } from '../../Tool.js'
import { count } from '../../utils/array.js'
import { plural } from '../../utils/stringUtils.js'
import { ConfigurableShortcutHint } from '../ConfigurableShortcutHint.js'
import { Select } from '../CustomSelect/index.js'
import { Byline } from '../design-system/Byline.js'
import { Dialog } from '../design-system/Dialog.js'
import { EmptyState } from '../design-system/EmptyState.js'
import { KeyboardShortcutHint } from '../design-system/KeyboardShortcutHint.js'
import type { ServerInfo } from './types.js'

type Props = {
  server: ServerInfo
  onSelectTool: (tool: Tool) => void
  onBack: () => void
}

export function MCPToolListView({
  server,
  onSelectTool,
  onBack,
}: Props): React.ReactNode {
  const mcpTools = useAppState(s => s.mcp.tools)

  // Tools the organization blocked are listed last
  const serverTools = React.useMemo(() => {
    if (server.client.type !== 'connected') return []
    return filterToolsByServer(mcpTools, server.name).sort((a, b) => {
      const aBlocked = a.mcpInfo?.effectiveMaxPermission === 'blocked' ? 1 : 0
      const bBlocked = b.mcpInfo?.effectiveMaxPermission === 'blocked' ? 1 : 0
      return aBlocked - bBlocked
    })
  }, [server, mcpTools])
  const blockedCount = count(
    serverTools,
    tool => tool.mcpInfo?.effectiveMaxPermission === 'blocked',
  )

  const toolOptions = serverTools.map((tool, index) => {
    const toolName = getMcpDisplayName(tool.name, server.name)
    const fullDisplayName = tool.userFacingName
      ? tool.userFacingName({})
      : toolName
    // Extract just the tool display name without server prefix
    const displayName = extractMcpToolDisplayName(fullDisplayName)

    const isReadOnly = tool.isReadOnly?.({}) ?? false
    const isDestructive = tool.isDestructive?.({}) ?? false
    const isOpenWorld = tool.isOpenWorld?.({}) ?? false
    const maxPermission = tool.mcpInfo?.effectiveMaxPermission

    if (maxPermission === 'blocked') {
      return {
        label: displayName,
        value: index.toString(),
        disabled: true,
        description: 'disabled by your organization',
        descriptionColor: 'warning' as const,
      }
    }

    const annotations = []
    if (isReadOnly) annotations.push('read-only')
    if (isDestructive) annotations.push('destructive')
    if (isOpenWorld) annotations.push('open-world')
    if (maxPermission === 'ask') annotations.push('ask-only')

    return {
      label: displayName,
      value: index.toString(),
      description: annotations.length > 0 ? annotations.join(', ') : undefined,
    }
  })

  const availableCount = serverTools.length - blockedCount
  const subtitle =
    blockedCount > 0
      ? `${availableCount} ${plural(availableCount, 'tool')} · ${blockedCount} disabled by your organization`
      : `${serverTools.length} ${plural(serverTools.length, 'tool')}`

  return (
    <Dialog
      title={`Tools for ${server.name}`}
      subtitle={subtitle}
      onCancel={onBack}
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
      {serverTools.length === 0 ? (
        <EmptyState>No tools available</EmptyState>
      ) : (
        <Select
          options={toolOptions}
          onChange={value => {
            const tool = serverTools[parseInt(value)]
            if (tool) {
              onSelectTool(tool)
            }
          }}
          onCancel={onBack}
        />
      )}
    </Dialog>
  )
}
