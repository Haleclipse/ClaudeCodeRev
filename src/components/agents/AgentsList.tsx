import figures from 'figures'
import * as React from 'react'
import type { SettingSource } from 'src/utils/settings/constants.js'
import { BLACK_CIRCLE } from '../../constants/figures.js'
import type { KeyboardEvent } from '../../ink/events/keyboard-event.js'
import { Box, Text } from '../../ink.js'
import type { ResolvedAgent } from '../../tools/AgentTool/agentDisplay.js'
import {
  AGENT_SOURCE_GROUPS,
  compareAgentsByName,
  getOverrideSourceLabel,
  resolveAgentModelDisplay,
} from '../../tools/AgentTool/agentDisplay.js'
import type { AgentDefinition } from '../../tools/AgentTool/loadAgentsDir.js'
import { Divider } from '../design-system/Divider.js'
import { useTabHeaderFocus } from '../design-system/Tabs.js'

type Props = {
  source: SettingSource | 'all' | 'built-in' | 'plugin'
  agents: ResolvedAgent[]
  runningByType?: ReadonlyMap<string, number>
  /** Agent types invoked this session; listed first when source is 'all'. */
  usedThisSession?: ReadonlySet<string>
  onSelect: (agent: AgentDefinition) => void
  onCreateNew?: () => void
  changes?: string[]
}

export function AgentsList({
  source,
  agents,
  runningByType,
  usedThisSession,
  onSelect,
  onCreateNew,
  changes,
}: Props): React.ReactNode {
  const [selectedAgent, setSelectedAgent] =
    React.useState<ResolvedAgent | null>(null)
  const [isCreateNewSelected, setIsCreateNewSelected] = React.useState(true)
  // Rendered as the Library tab of /agents: while the tab header has focus,
  // nothing is highlighted and keys go to the header.
  const { headerFocused, focusHeader } = useTabHeaderFocus()

  // Sort agents alphabetically by name within each source group; in the
  // "all" view, agent types invoked this session come first (stable sort)
  const sortedAgents = React.useMemo(() => {
    const sorted = [...agents].sort(compareAgentsByName)
    if (source !== 'all' || !usedThisSession || usedThisSession.size === 0) {
      return sorted
    }
    return sorted.sort((a, b) => {
      const aUsed = usedThisSession.has(a.agentType) ? 0 : 1
      const bUsed = usedThisSession.has(b.agentType) ? 0 : 1
      return aUsed - bUsed
    })
  }, [agents, source, usedThisSession])

  const getOverrideInfo = (agent: ResolvedAgent) => {
    return {
      isOverridden: !!agent.overriddenBy,
      overriddenBy: agent.overriddenBy || null,
    }
  }

  const renderCreateNewOption = () => {
    const isHighlighted = isCreateNewSelected && !headerFocused
    return (
      <Box>
        <Text color={isHighlighted ? 'suggestion' : undefined}>
          {isHighlighted ? `${figures.pointer} ` : '  '}
        </Text>
        <Text color={isHighlighted ? 'suggestion' : undefined}>
          Create new agent
        </Text>
      </Box>
    )
  }

  const renderAgent = (agent: ResolvedAgent) => {
    const isBuiltIn = agent.source === 'built-in'
    const isSelected =
      !isBuiltIn &&
      !headerFocused &&
      !isCreateNewSelected &&
      selectedAgent?.agentType === agent.agentType &&
      selectedAgent?.source === agent.source

    const { isOverridden, overriddenBy } = getOverrideInfo(agent)
    const dimmed = isBuiltIn || isOverridden
    const textColor = !isBuiltIn && isSelected ? 'suggestion' : undefined

    const resolvedModel = resolveAgentModelDisplay(agent)
    const runningCount = isOverridden
      ? 0
      : (runningByType?.get(agent.agentType) ?? 0)

    return (
      <Box key={`${agent.agentType}-${agent.source}`}>
        <Text dimColor={dimmed && !isSelected} color={textColor}>
          {isBuiltIn ? '' : isSelected ? `${figures.pointer} ` : '  '}
        </Text>
        <Text dimColor={dimmed && !isSelected} color={textColor}>
          {agent.agentType}
        </Text>
        {resolvedModel && (
          <Text dimColor={true} color={textColor}>
            {' · '}
            {resolvedModel}
          </Text>
        )}
        {agent.memory && (
          <Text dimColor={true} color={textColor}>
            {' · '}
            {agent.memory} memory
          </Text>
        )}
        {runningCount > 0 && (
          <Text color="success">
            {' '}
            {BLACK_CIRCLE} {runningCount} running
          </Text>
        )}
        {overriddenBy && (
          <Text
            dimColor={!isSelected}
            color={isSelected ? 'warning' : undefined}
          >
            {' '}
            {figures.warning} shadowed by {getOverrideSourceLabel(overriddenBy)}
          </Text>
        )}
      </Box>
    )
  }

  const selectableAgentsInOrder = React.useMemo(() => {
    const nonBuiltIn = sortedAgents.filter(a => a.source !== 'built-in')
    if (source === 'all') {
      return AGENT_SOURCE_GROUPS.filter(g => g.source !== 'built-in').flatMap(
        ({ source: groupSource }) =>
          nonBuiltIn.filter(a => a.source === groupSource),
      )
    }
    return nonBuiltIn
  }, [sortedAgents, source])

  // Set initial selection
  React.useEffect(() => {
    if (
      !selectedAgent &&
      !isCreateNewSelected &&
      selectableAgentsInOrder.length > 0
    ) {
      if (onCreateNew) {
        setIsCreateNewSelected(true)
      } else {
        setSelectedAgent(selectableAgentsInOrder[0] || null)
      }
    }
  }, [selectableAgentsInOrder, selectedAgent, isCreateNewSelected, onCreateNew])

  const handleKeyDown = (e: KeyboardEvent) => {
    if (headerFocused) return
    if (e.key === 'return') {
      e.preventDefault()
      if (isCreateNewSelected && onCreateNew) {
        onCreateNew()
      } else if (selectedAgent) {
        onSelect(selectedAgent)
      }
      return
    }

    if (e.key !== 'up' && e.key !== 'down') return
    e.preventDefault()

    // Handle navigation with "Create New Agent" option
    const hasCreateOption = !!onCreateNew
    const totalItems =
      selectableAgentsInOrder.length + (hasCreateOption ? 1 : 0)

    if (totalItems === 0) return

    // Calculate current position in list (0 = create new, 1+ = agents)
    let currentPosition = 0
    if (!isCreateNewSelected && selectedAgent) {
      const agentIndex = selectableAgentsInOrder.findIndex(
        a =>
          a.agentType === selectedAgent.agentType &&
          a.source === selectedAgent.source,
      )
      if (agentIndex >= 0) {
        currentPosition = hasCreateOption ? agentIndex + 1 : agentIndex
      }
    }

    // ↑ on the first item hands focus to the tab header; ↓ stops at the end
    if (e.key === 'up' && currentPosition === 0) {
      focusHeader()
      return
    }
    const newPosition =
      e.key === 'up'
        ? currentPosition - 1
        : Math.min(currentPosition + 1, totalItems - 1)

    // Update selection based on new position
    if (hasCreateOption && newPosition === 0) {
      setIsCreateNewSelected(true)
      setSelectedAgent(null)
    } else {
      const agentIndex = hasCreateOption ? newPosition - 1 : newPosition
      const newAgent = selectableAgentsInOrder[agentIndex]
      if (newAgent) {
        setIsCreateNewSelected(false)
        setSelectedAgent(newAgent)
      }
    }
  }

  const renderBuiltInAgentsSection = (
    title = 'Built-in (always available):',
  ) => {
    const builtInAgents = sortedAgents.filter(a => a.source === 'built-in')
    return (
      <Box flexDirection="column" marginBottom={1} paddingLeft={2}>
        <Text bold dimColor>
          {title}
        </Text>
        {builtInAgents.map(renderAgent)}
      </Box>
    )
  }

  const renderAgentGroup = (title: string, groupAgents: ResolvedAgent[]) => {
    if (!groupAgents.length) return null

    const folderPath = groupAgents[0]?.baseDir

    return (
      <Box flexDirection="column" marginBottom={1}>
        <Box paddingLeft={2}>
          <Text bold dimColor>
            {title}
          </Text>
          {folderPath && <Text dimColor> ({folderPath})</Text>}
        </Box>
        {groupAgents.map(agent => renderAgent(agent))}
      </Box>
    )
  }

  const builtInAgents = sortedAgents.filter(a => a.source === 'built-in')

  const hasNoAgents =
    !sortedAgents.length ||
    (source !== 'built-in' && !sortedAgents.some(a => a.source !== 'built-in'))

  if (hasNoAgents) {
    return (
      <Box
        flexDirection="column"
        gap={1}
        tabIndex={0}
        autoFocus
        onKeyDown={handleKeyDown}
      >
        {onCreateNew && <Box>{renderCreateNewOption()}</Box>}
        <Text dimColor>
          No agents found. Create specialized subagents that Claude can delegate
          to.
        </Text>
        <Text dimColor>
          Each subagent has its own context window, custom system prompt, and
          specific tools.
        </Text>
        <Text dimColor>
          Try creating: Code Reviewer, Code Simplifier, Security Reviewer, Tech
          Lead, or UX Reviewer.
        </Text>
        {source !== 'built-in' &&
          sortedAgents.some(a => a.source === 'built-in') && (
            <>
              <Divider />
              {renderBuiltInAgentsSection()}
            </>
          )}
      </Box>
    )
  }

  return (
    <Box
      flexDirection="column"
      tabIndex={0}
      autoFocus
      onKeyDown={handleKeyDown}
    >
      {changes && changes.length > 0 && (
        <Box marginBottom={1}>
          <Text dimColor>{changes.at(-1)}</Text>
        </Box>
      )}
      {onCreateNew && <Box marginBottom={1}>{renderCreateNewOption()}</Box>}
      {source === 'all' ? (
        <>
          {AGENT_SOURCE_GROUPS.filter(g => g.source !== 'built-in').map(
            ({ label, source: groupSource }) => (
              <React.Fragment key={groupSource}>
                {renderAgentGroup(
                  label,
                  sortedAgents.filter(a => a.source === groupSource),
                )}
              </React.Fragment>
            ),
          )}
          {builtInAgents.length > 0 && (
            <Box flexDirection="column" marginBottom={1} paddingLeft={2}>
              <Text dimColor>
                <Text bold>Built-in agents</Text> (always available)
              </Text>
              {builtInAgents.map(renderAgent)}
            </Box>
          )}
        </>
      ) : source === 'built-in' ? (
        <>
          <Text dimColor italic>
            Built-in agents are provided by default and cannot be modified.
          </Text>
          <Box marginTop={1} flexDirection="column">
            {sortedAgents.map(agent => renderAgent(agent))}
          </Box>
        </>
      ) : (
        <>
          {sortedAgents
            .filter(a => a.source !== 'built-in')
            .map(agent => renderAgent(agent))}
          {sortedAgents.some(a => a.source === 'built-in') && (
            <>
              <Divider />
              {renderBuiltInAgentsSection()}
            </>
          )}
        </>
      )}
    </Box>
  )
}
