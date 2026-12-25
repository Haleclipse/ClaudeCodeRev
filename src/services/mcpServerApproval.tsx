import { feature } from 'bun:bundle'
import React from 'react'
import { MCPServerApprovalDialog } from '../components/MCPServerApprovalDialog.js'
import { MCPServerMultiselectDialog } from '../components/MCPServerMultiselectDialog.js'
import type { Root } from '../ink.js'
import { readJobState, writeJobState } from '../jobs/state.js'
import { KeybindingSetup } from '../keybindings/KeybindingProviderSetup.js'
import { AppStateProvider } from '../state/AppState.js'
import { isBgSession } from '../utils/concurrentSessions.js'
import { logError } from '../utils/log.js'
import { plural } from '../utils/stringUtils.js'
import { getMcpConfigsByScope } from './mcp/config.js'
import { getProjectMcpServerStatus } from './mcp/utils.js'

/**
 * Show MCP server approval dialogs for pending project servers.
 * Uses the provided Ink root to render (reusing the existing instance
 * from main.tsx instead of creating a separate one).
 */
export async function handleMcpjsonServerApprovals(root: Root): Promise<void> {
  const { servers: projectServers } = getMcpConfigsByScope('project')
  const pendingServers = Object.keys(projectServers).filter(
    serverName => getProjectMcpServerStatus(serverName) === 'pending',
  )

  if (pendingServers.length === 0) {
    return
  }

  await markJobBlockedOnMcpApproval(pendingServers)
  try {
    await new Promise<void>(resolve => {
      const done = (): void => void resolve()
      if (pendingServers.length === 1 && pendingServers[0] !== undefined) {
        const serverName = pendingServers[0]
        root.render(
          <AppStateProvider>
            <KeybindingSetup>
              <MCPServerApprovalDialog serverName={serverName} onDone={done} />
            </KeybindingSetup>
          </AppStateProvider>,
        )
      } else {
        root.render(
          <AppStateProvider>
            <KeybindingSetup>
              <MCPServerMultiselectDialog
                serverNames={pendingServers}
                onDone={done}
              />
            </KeybindingSetup>
          </AppStateProvider>,
        )
      }
    })
  } finally {
    await unblockJobAfterMcpApproval()
  }
}

/**
 * Show a background job as blocked while its approval dialog waits for someone
 * to attach.
 */
async function markJobBlockedOnMcpApproval(
  serverNames: string[],
): Promise<void> {
  if (feature('BG_SESSIONS')) {
    if (!isBgSession()) return
    const jobDir = process.env.CLAUDE_JOB_DIR
    if (!jobDir) return
    const record = await readJobState(jobDir)
    if (!record) return
    const count = serverNames.length,
      servers = plural(count, 'server'),
      need = plural(count, 'needs', 'need')
    try {
      await writeJobState(jobDir, {
        ...record,
        state: 'blocked',
        detail: `${count} new MCP ${servers} ${need} approval`,
        tempo: 'blocked',
        needs: `approve ${count} new MCP ${servers} in .mcp.json (${serverNames.join(', ')}) — attach to respond`,
        updatedAt: new Date().toISOString(),
      })
    } catch (error) {
      logError(error)
    }
  }
}

/** Once the approval dialog is done, a job still shown as blocked goes on. */
async function unblockJobAfterMcpApproval(): Promise<void> {
  if (feature('BG_SESSIONS')) {
    if (!isBgSession()) return
    const jobDir = process.env.CLAUDE_JOB_DIR
    if (!jobDir) return
    const record = await readJobState(jobDir)
    if (!record || record.state !== 'blocked') return
    try {
      await writeJobState(jobDir, {
        ...record,
        state: 'working',
        tempo: 'idle',
        needs: undefined,
        block: undefined,
        detail: record.intent ?? '',
        updatedAt: new Date().toISOString(),
      })
    } catch (error) {
      logError(error)
    }
  }
}
