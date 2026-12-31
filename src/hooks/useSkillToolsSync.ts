import { useEffect } from 'react'
import { getOriginalCwd, getSessionSkillAllowlist } from '../bootstrap/state.js'
import {
  filterShadowedFallbackSkills,
  filterSkillsByAllowlist,
  getMcpSkillCommands,
  getSkillToolCommands,
} from '../commands.js'
import type { AppState } from '../state/AppStateStore.js'
import { useAppState, useSetAppState } from '../state/appStoreContext.js'
import type { Tools } from '../Tool.js'
import { isSkillsAsToolsEnabled } from '../tools/skillToolsEnabled.js'
import type { Command } from '../types/command.js'
import { logError } from '../utils/log.js'

// Conditionally required module that builds the skill tools
const skillToolsModule = null as {
  skillToolMembershipUnchanged(
    previous: Tools,
    skills: Command[],
  ): boolean
  buildSkillTools(
    skills: Command[],
    options: { emitTelemetry: boolean },
  ): Tools
} | null

/**
 * Keeps appState.skillTools in step with the skills available to the model
 * (skill tool commands and MCP skills, filtered by the session allowlist).
 */
export function useSkillToolsSync(): void {
  const setAppState = useSetAppState()
  const mcpCommands = useAppState(s => s.mcp.commands)
  useEffect(() => {
    if (!skillToolsModule || !isSkillsAsToolsEnabled()) return
    let cancelled = false
    getSkillToolCommands(getOriginalCwd())
      .then(toolCommands => {
        if (cancelled) return
        const mcpSkills = getMcpSkillCommands(mcpCommands)
        const skills = filterSkillsByAllowlist(
          filterShadowedFallbackSkills([...toolCommands, ...mcpSkills]),
          getSessionSkillAllowlist(),
        )
        setAppState(prev => {
          if (
            skillToolsModule.skillToolMembershipUnchanged(
              prev.skillTools,
              skills,
            )
          ) {
            return prev
          }
          return {
            ...prev,
            skillTools: skillToolsModule.buildSkillTools(skills, {
              emitTelemetry: prev.skillTools.length === 0,
            }) as AppState['skillTools'],
          }
        })
      })
      .catch(logError)
    return () => {
      cancelled = true
    }
  }, [setAppState, mcpCommands])
}
