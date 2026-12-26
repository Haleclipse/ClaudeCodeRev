/**
 * Agents subcommand handler — prints the list of configured agents.
 * Dynamically imported only when `claude agents` runs.
 */

import React from 'react'
import type { Root } from '../../ink.js'
import { Box, Text } from '../../ink.js'
import { logFeatureOk } from '../../services/analytics/featureHealth.js'
import {
  AGENT_SOURCE_GROUPS,
  compareAgentsByName,
  getOverrideSourceLabel,
  type ResolvedAgent,
  resolveAgentModelDisplay,
  resolveAgentOverrides,
} from '../../tools/AgentTool/agentDisplay.js'
import {
  getActiveAgentsFromList,
  getAgentDefinitionsWithOverrides,
} from '../../tools/AgentTool/loadAgentsDir.js'
import { getCwd } from '../../utils/cwd.js'
import { RenderOnceAndExit } from '../../utils/staticRender.js'

function formatAgent(agent: ResolvedAgent): string {
  const model = resolveAgentModelDisplay(agent)
  const parts = [agent.agentType]
  if (model) {
    parts.push(model)
  }
  if (agent.memory) {
    parts.push(`${agent.memory} memory`)
  }
  return parts.join(' · ')
}

type AgentGroup = { label: string; rows: string[] }

export function AgentsList({
  groups,
  totalActive,
}: {
  groups: AgentGroup[]
  totalActive: number
}): React.ReactNode {
  if (groups.length === 0) {
    return <Text>No agents found.</Text>
  }
  return (
    <Box flexDirection="column">
      <Text>{totalActive} active agents</Text>
      {groups.map(renderAgentGroup)}
    </Box>
  )
}

function renderAgentGroup(group: AgentGroup): React.ReactNode {
  return (
    <Box key={group.label} flexDirection="column">
      <Text> </Text>
      <Text>{group.label}:</Text>
      {group.rows.map(renderAgentRow)}
    </Box>
  )
}

function renderAgentRow(row: string, index: number): React.ReactNode {
  return <Text key={index}>{`  ${row}`}</Text>
}

export async function agentsHandler(root: Root): Promise<void> {
  const cwd = getCwd()
  const { allAgents } = await getAgentDefinitionsWithOverrides(cwd)
  const activeAgents = getActiveAgentsFromList(allAgents)
  const resolvedAgents = resolveAgentOverrides(allAgents, activeAgents)

  const groups: AgentGroup[] = []
  let totalActive = 0

  for (const { label, source } of AGENT_SOURCE_GROUPS) {
    const groupAgents = resolvedAgents
      .filter(a => a.source === source)
      .sort(compareAgentsByName)

    if (groupAgents.length === 0) continue

    const rows = groupAgents.map(agent => {
      if (agent.overriddenBy) {
        const winnerSource = getOverrideSourceLabel(agent.overriddenBy)
        return `(shadowed by ${winnerSource}) ${formatAgent(agent)}`
      }
      totalActive++
      return formatAgent(agent)
    })
    groups.push({ label, rows })
  }

  logFeatureOk('cli_agents_list')
  root.render(
    <RenderOnceAndExit>
      <AgentsList groups={groups} totalActive={totalActive} />
    </RenderOnceAndExit>,
  )
  await root.waitUntilExit()
}
