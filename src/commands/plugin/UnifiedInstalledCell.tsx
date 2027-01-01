import figures from 'figures'
import * as React from 'react'
import { ConfigurableShortcutHint } from '../../components/ConfigurableShortcutHint.js'
import { Badge } from '../../components/design-system/Badge.js'
import { ListItem } from '../../components/design-system/ListItem.js'
import { Box, color, Text, useTheme } from '../../ink.js'
import type { SkillHealth } from '../../services/api/skillHealth.js'
import { getPluginDisplayName } from '../../utils/plugins/pluginDisplayName.js'
import { plural } from '../../utils/stringUtils.js'
import type { UnifiedInstalledItem } from './unifiedTypes.js'

type Props = {
  item: UnifiedInstalledItem
  isSelected: boolean
  health?: SkillHealth
}

// Dot color per health rating
const HEALTH_COLORS = {
  good: 'success',
  warn: 'warning',
  poor: 'error',
} as const

export function UnifiedInstalledCell({
  item,
  isSelected,
  health,
}: Props): React.ReactNode {
  const [theme] = useTheme()

  if (item.type === 'plugin') {
    // Status icon and text
    let statusIcon: string
    let statusText: string

    // Show pending toggle status if set, otherwise show current status
    if (item.pendingToggle) {
      statusIcon = color('suggestion', theme)(figures.arrowRight)
      statusText =
        item.pendingToggle === 'will-enable' ? 'will enable' : 'will disable'
    } else if (item.errorCount > 0) {
      statusIcon = color('error', theme)(figures.cross)
      statusText = `${item.errorCount} ${plural(item.errorCount, 'error')}`
    } else if (!item.isEnabled) {
      statusIcon = color('inactive', theme)(figures.radioOff)
      statusText = 'disabled'
    } else {
      statusIcon = color('success', theme)(figures.tick)
      statusText = 'enabled'
    }

    return (
      <ListItem isFocused={isSelected} styled={false}>
        <Text>
          <Text color={isSelected ? 'suggestion' : undefined}>{getPluginDisplayName(item)}</Text>
          {health && (
            <Text> {color(HEALTH_COLORS[health], theme)(figures.bullet)}</Text>
          )}
          <Text dimColor={!isSelected}>
            {' '}
            <Badge color="userMessageBackground" textColor="text">
              Plugin
            </Badge>
          </Text>
          <Text dimColor> · {item.marketplace}</Text>
          <Text dimColor={!isSelected}> · {statusIcon} </Text>
          <Text dimColor={!isSelected}>{statusText}</Text>
        </Text>
      </ListItem>
    )
  }

  if (item.type === 'flagged-plugin') {
    const statusIcon = color('warning', theme)(figures.warning)

    return (
      <ListItem isFocused={isSelected} styled={false}>
        <Text>
          <Text color={isSelected ? 'suggestion' : undefined}>{getPluginDisplayName(item)}</Text>
          <Text dimColor={!isSelected}>
            {' '}
            <Badge color="userMessageBackground" textColor="text">
              Plugin
            </Badge>
          </Text>
          <Text dimColor> · {item.marketplace}</Text>
          <Text dimColor={!isSelected}> · {statusIcon} </Text>
          <Text dimColor={!isSelected}>removed</Text>
        </Text>
      </ListItem>
    )
  }

  if (item.type === 'failed-plugin') {
    const statusIcon = color('error', theme)(figures.cross)
    const statusText = `failed to load · ${item.errorCount} ${plural(item.errorCount, 'error')}`

    return (
      <ListItem isFocused={isSelected} styled={false}>
        <Text>
          <Text color={isSelected ? 'suggestion' : undefined}>{getPluginDisplayName(item)}</Text>
          <Text dimColor={!isSelected}>
            {' '}
            <Badge color="userMessageBackground" textColor="text">
              Plugin
            </Badge>
          </Text>
          <Text dimColor> · {item.marketplace}</Text>
          <Text dimColor={!isSelected}> · {statusIcon} </Text>
          <Text dimColor={!isSelected}>{statusText}</Text>
        </Text>
      </ListItem>
    )
  }

  // MCP server
  let statusIcon: string
  let statusText: React.ReactNode

  if (item.status === 'connected') {
    statusIcon = color('success', theme)(figures.tick)
    statusText = 'connected'
  } else if (item.status === 'disabled') {
    statusIcon = color('inactive', theme)(figures.radioOff)
    statusText = 'disabled'
  } else if (item.status === 'pending') {
    statusIcon = color('inactive', theme)(figures.radioOff)
    statusText = 'connecting…'
  } else if (item.status === 'needs-auth') {
    statusIcon = color('warning', theme)(figures.triangleUpOutline)
    statusText = (
      <ConfigurableShortcutHint
        action="select:accept"
        context="Select"
        fallback="Enter"
        description="auth"
      />
    )
  } else {
    statusIcon = color('error', theme)(figures.cross)
    statusText = 'failed'
  }

  // Indented MCPs (child of a plugin)
  if (item.indented) {
    return (
      <ListItem isFocused={isSelected} styled={false}>
        <Text>
          <Text dimColor={!isSelected}>└ </Text>
          <Text color={isSelected ? 'suggestion' : undefined}>{getPluginDisplayName(item)}</Text>
          <Text dimColor={!isSelected}>
            {' '}
            <Badge color="userMessageBackground" textColor="text">
              MCP
            </Badge>
          </Text>
          <Text dimColor={!isSelected}> · {statusIcon} </Text>
          <Text dimColor={!isSelected}>{statusText}</Text>
        </Text>
      </ListItem>
    )
  }

  return (
    <ListItem isFocused={isSelected} styled={false}>
      <Text>
        <Text color={isSelected ? 'suggestion' : undefined}>{getPluginDisplayName(item)}</Text>
        <Text dimColor={!isSelected}>
          {' '}
          <Badge color="userMessageBackground" textColor="text">
              MCP
            </Badge>
        </Text>
        <Text dimColor={!isSelected}> · {statusIcon} </Text>
        <Text dimColor={!isSelected}>{statusText}</Text>
      </Text>
    </ListItem>
  )
}
