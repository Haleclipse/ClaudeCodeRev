import figures from 'figures'
import * as React from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { SettingSource } from 'src/utils/settings/constants.js'
import { BLACK_CIRCLE } from '../../constants/figures.js'
import { useTerminalSize } from '../../hooks/useTerminalSize.js'
import type { DOMElement } from '../../ink/dom.js'
import type { KeyboardEvent } from '../../ink/events/keyboard-event.js'
import { useKeepFocus } from '../../ink/hooks/use-keep-focus.js'
import { Box, Text } from '../../ink.js'
import type { ResolvedAgent } from '../../tools/AgentTool/agentDisplay.js'
import {
  AGENT_SOURCE_GROUPS,
  compareAgentsByName,
  getOverrideSourceLabel,
  resolveAgentModelDisplay,
} from '../../tools/AgentTool/agentDisplay.js'
import type { AgentDefinition } from '../../tools/AgentTool/loadAgentsDir.js'
import { Annotation } from '../design-system/Annotation.js'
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
    useState<ResolvedAgent | null>(null)
  const [isCreateNewSelected, setIsCreateNewSelected] = useState(true)
  // Rendered as the Library tab of /agents: while the tab header has focus,
  // nothing is highlighted and keys go to the header.
  const { headerFocused, focusHeader } = useTabHeaderFocus()
  const listRef = useRef<DOMElement>(null)
  useKeepFocus(listRef, !headerFocused)

  // Sort agents alphabetically by name within each source group; in the
  // "all" view, agent types invoked this session come first (stable sort)
  const sortedAgents = useMemo(() => {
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

  // Nothing is highlighted while the create option or the tab header has focus
  const activeSelection =
    headerFocused || isCreateNewSelected ? null : selectedAgent

  const selectableAgentsInOrder = useMemo(() => {
    const nonBuiltIn = sortedAgents.filter(a => a.source !== 'built-in')
    if (source === 'all') {
      return AGENT_SOURCE_GROUPS.filter(g => g.source !== 'built-in').flatMap(
        ({ source: groupSource }) =>
          nonBuiltIn.filter(a => a.source === groupSource),
      )
    }
    return nonBuiltIn
  }, [sortedAgents, source])

  // Only a window of the selectable agents is rendered; it follows the
  // highlighted one
  const { rows } = useTerminalSize()
  const [windowStart, setWindowStart] = useState(0)
  const visibleCount = Math.max(5, rows - 14)
  const agentIndexByKey = useMemo(() => {
    const indexes = new Map<string, number>()
    for (let i = 0; i < selectableAgentsInOrder.length; i++) {
      const agent = selectableAgentsInOrder[i]!
      indexes.set(`${agent.agentType}-${agent.source}`, i)
    }
    return indexes
  }, [selectableAgentsInOrder])
  const isAgentVisible = useCallback(
    (agent: ResolvedAgent) => {
      const index = agentIndexByKey.get(`${agent.agentType}-${agent.source}`)
      if (index === undefined) return true
      return index >= windowStart && index < windowStart + visibleCount
    },
    [agentIndexByKey, visibleCount, windowStart],
  )
  const hasMoreAbove = windowStart > 0
  const hasMoreBelow =
    windowStart + visibleCount < selectableAgentsInOrder.length

  // Set initial selection
  useEffect(() => {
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
      setWindowStart(0)
    } else {
      const agentIndex = hasCreateOption ? newPosition - 1 : newPosition
      const newAgent = selectableAgentsInOrder[agentIndex]
      if (newAgent) {
        setIsCreateNewSelected(false)
        setSelectedAgent(newAgent)
        if (agentIndex < windowStart) {
          setWindowStart(agentIndex)
        } else if (agentIndex >= windowStart + visibleCount) {
          setWindowStart(agentIndex - visibleCount + 1)
        }
      }
    }
  }

  const builtInAgents = sortedAgents.filter(a => a.source === 'built-in')

  const hasNoAgents =
    !sortedAgents.length ||
    (source !== 'built-in' && !sortedAgents.some(a => a.source !== 'built-in'))

  if (hasNoAgents) {
    return (
      <Box
        ref={listRef}
        flexDirection="column"
        gap={1}
        tabIndex={0}
        autoFocus
        onKeyDown={handleKeyDown}
      >
        {onCreateNew && (
          <Box>
            <CreateNewAgentOption active={isCreateNewSelected && !headerFocused} />
          </Box>
        )}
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
        {source !== 'built-in' && builtInAgents.length > 0 && (
          <>
            <Divider />
            <BuiltInAgentsSection
              agents={builtInAgents}
              runningByType={runningByType}
            />
          </>
        )}
      </Box>
    )
  }

  return (
    <Box
      ref={listRef}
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
      {onCreateNew && !hasMoreAbove && (
        <Box marginBottom={1}>
          <CreateNewAgentOption active={isCreateNewSelected && !headerFocused} />
        </Box>
      )}
      {hasMoreAbove && (
        <Box paddingLeft={2}>
          <Text dimColor>
            {figures.arrowUp} {windowStart} more
          </Text>
        </Box>
      )}
      {source === 'all' ? (
        <>
          {AGENT_SOURCE_GROUPS.filter(g => g.source !== 'built-in').map(
            ({ label, source: groupSource }) => (
              <AgentGroup
                key={groupSource}
                title={label}
                agents={sortedAgents
                  .filter(a => a.source === groupSource)
                  .filter(isAgentVisible)}
                activeSelection={activeSelection}
                runningByType={runningByType}
              />
            ),
          )}
          {hasMoreBelow && (
            <Box paddingLeft={2}>
              <Text dimColor>
                {figures.arrowDown}{' '}
                {selectableAgentsInOrder.length - windowStart - visibleCount}{' '}
                more
              </Text>
            </Box>
          )}
          {!hasMoreBelow && builtInAgents.length > 0 && (
            <Box flexDirection="column" marginBottom={1} paddingLeft={2}>
              <Text dimColor>
                <Text bold>Built-in agents</Text> (always available)
              </Text>
              {builtInAgents.map(agent => (
                <AgentRow
                  key={`${agent.agentType}-${agent.source}`}
                  agent={agent}
                  activeSelection={activeSelection}
                  runningByType={runningByType}
                />
              ))}
            </Box>
          )}
        </>
      ) : source === 'built-in' ? (
        <>
          <Text dimColor italic>
            Built-in agents are provided by default and cannot be modified.
          </Text>
          <Box marginTop={1} flexDirection="column">
            {sortedAgents.map(agent => (
              <AgentRow
                key={`${agent.agentType}-${agent.source}`}
                agent={agent}
                activeSelection={activeSelection}
                runningByType={runningByType}
              />
            ))}
          </Box>
        </>
      ) : (
        <>
          {sortedAgents
            .filter(a => a.source !== 'built-in')
            .filter(isAgentVisible)
            .map(agent => (
              <AgentRow
                key={`${agent.agentType}-${agent.source}`}
                agent={agent}
                activeSelection={activeSelection}
                runningByType={runningByType}
              />
            ))}
          {hasMoreBelow && (
            <Box paddingLeft={2}>
              <Text dimColor>
                {figures.arrowDown}{' '}
                {selectableAgentsInOrder.length - windowStart - visibleCount}{' '}
                more
              </Text>
            </Box>
          )}
          {!hasMoreBelow && builtInAgents.length > 0 && (
            <>
              <Divider />
              <BuiltInAgentsSection
                agents={builtInAgents}
                runningByType={runningByType}
              />
            </>
          )}
        </>
      )}
    </Box>
  )
}

function CreateNewAgentOption({ active }: { active: boolean }): React.ReactNode {
  return (
    <Box>
      <Text color={active ? 'suggestion' : undefined}>
        {active ? `${figures.pointer} ` : '  '}
      </Text>
      <Text color={active ? 'suggestion' : undefined}>Create new agent</Text>
    </Box>
  )
}

function AgentRow({
  agent,
  activeSelection,
  runningByType,
}: {
  agent: ResolvedAgent
  activeSelection: ResolvedAgent | null
  runningByType?: ReadonlyMap<string, number>
}): React.ReactNode {
  const isBuiltIn = agent.source === 'built-in'
  const isSelected =
    !isBuiltIn &&
    activeSelection?.agentType === agent.agentType &&
    activeSelection?.source === agent.source

  const overriddenBy = agent.overriddenBy || null
  const isOverridden = !!overriddenBy
  const dimmed = isBuiltIn || isOverridden
  const textColor = !isBuiltIn && isSelected ? 'suggestion' : undefined

  const resolvedModel = resolveAgentModelDisplay(agent)
  const runningCount = isOverridden
    ? 0
    : (runningByType?.get(agent.agentType) ?? 0)

  return (
    <Box>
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
        <Text dimColor={!isSelected} color={isSelected ? 'warning' : undefined}>
          {' '}
          {figures.warning} shadowed by {getOverrideSourceLabel(overriddenBy)}
        </Text>
      )}
    </Box>
  )
}

function BuiltInAgentsSection({
  agents,
  runningByType,
}: {
  agents: ResolvedAgent[]
  runningByType?: ReadonlyMap<string, number>
}): React.ReactNode {
  return (
    <Box flexDirection="column" marginBottom={1} paddingLeft={2}>
      <Text bold dimColor>
        Built-in (always available):
      </Text>
      {agents.map(agent => (
        <AgentRow
          key={`${agent.agentType}-${agent.source}`}
          agent={agent}
          activeSelection={null}
          runningByType={runningByType}
        />
      ))}
    </Box>
  )
}

function AgentGroup({
  title,
  agents,
  activeSelection,
  runningByType,
}: {
  title: string
  agents: ResolvedAgent[]
  activeSelection: ResolvedAgent | null
  runningByType?: ReadonlyMap<string, number>
}): React.ReactNode {
  if (!agents.length) return null

  const folderPath = agents[0]?.baseDir

  return (
    <Box flexDirection="column" marginBottom={1}>
      <Box paddingLeft={2}>
        <Text bold dimColor>
          {title}
        </Text>
        <Annotation when={folderPath ?? false}>{folderPath}</Annotation>
      </Box>
      {agents.map(agent => (
        <AgentRow
          key={`${agent.agentType}-${agent.source}`}
          agent={agent}
          activeSelection={activeSelection}
          runningByType={runningByType}
        />
      ))}
    </Box>
  )
}
