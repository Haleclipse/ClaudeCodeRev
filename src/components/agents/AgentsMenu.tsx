import chalk from 'chalk'
import * as React from 'react'
import { useCallback, useMemo, useState } from 'react'
import type { SettingSource } from 'src/utils/settings/constants.js'
import type { CommandResultDisplay } from '../../commands.js'
import {
  DOWN_ARROW,
  LEFT_ARROW,
  RIGHT_ARROW,
  UP_ARROW,
} from '../../constants/figures.js'
import { useExitOnCtrlCDWithKeybindings } from '../../hooks/useExitOnCtrlCDWithKeybindings.js'
import { useMergedTools } from '../../hooks/useMergedTools.js'
import { useTerminalSize } from '../../hooks/useTerminalSize.js'
import { Box, Text } from '../../ink.js'
import { useKeybinding } from '../../keybindings/useKeybinding.js'
import { useAppState, useSetAppState } from '../../state/appStoreContext.js'
import { enterTeammateView } from '../../state/teammateViewHelpers.js'
import type { Tools, ToolUseContext } from '../../Tool.js'
import {
  type ResolvedAgent,
  resolveAgentOverrides,
} from '../../tools/AgentTool/agentDisplay.js'
import {
  type AgentDefinition,
  getActiveAgentsFromList,
} from '../../tools/AgentTool/loadAgentsDir.js'
import { logForDebugging } from '../../utils/debug.js'
import { toError } from '../../utils/errors.js'
import { Select } from '../CustomSelect/select.js'
import { Byline } from '../design-system/Byline.js'
import { ConfirmSelect } from '../design-system/ConfirmSelect.js'
import { Dialog } from '../design-system/Dialog.js'
import { ExitHint } from '../design-system/ExitHint.js'
import { KeyboardShortcutHint } from '../design-system/KeyboardShortcutHint.js'
import { Pane } from '../design-system/Pane.js'
import { Tab, Tabs } from '../design-system/Tabs.js'
import TextInput from '../TextInput.js'
import { BackgroundTasksDialog } from '../tasks/BackgroundTasksDialog.js'
import { AgentDetail } from './AgentDetail.js'
import { AgentEditor } from './AgentEditor.js'
import { AgentsList } from './AgentsList.js'
import { deleteAgentFromFile } from './agentFileUtils.js'
import { CreateAgentWizard } from './new-agent-creation/CreateAgentWizard.js'
import { RunningAgentsTab } from './RunningAgentsTab.js'
import { isPanelTask } from './AgentPanel.js'
import type { ModeState } from './types.js'

type Props = {
  tools: Tools
  onExit: (
    result?: string,
    options?: {
      display?: CommandResultDisplay
      nextInput?: string
      submitNextInput?: boolean
    },
  ) => void
  toolUseContext: ToolUseContext
}

export function AgentsMenu({
  tools,
  onExit,
  toolUseContext,
}: Props): React.ReactNode {
  // Footer under the agent menu and editor screens
  const navigationHint = (
    <ExitHint>
      <Byline>
        <KeyboardShortcutHint chord={['up', 'down']} action="navigate" />
        <KeyboardShortcutHint chord="enter" action="select" />
        <KeyboardShortcutHint chord="escape" action="go back" />
      </Byline>
    </ExitHint>
  )
  const [modeState, setModeState] = useState<ModeState>({
    mode: 'list-agents',
    source: 'all',
  })
  const [selectedTab, setSelectedTab] = useState('running')
  const agentDefinitions = useAppState(s => s.agentDefinitions)
  const mcpTools = useAppState(s => s.mcp.tools)
  const toolPermissionContext = useAppState(s => s.toolPermissionContext)
  const tasks = useAppState(s => s.tasks)
  const usedThisSession = useAppState(s => s.agentTypesInvokedThisSession)
  const setAppState = useSetAppState()
  const { columns } = useTerminalSize()
  const { allAgents, activeAgents: agents } = agentDefinitions
  const [changes, setChanges] = useState<string[]>([])
  // Prompt being typed in the run-agent dialog
  const [runPrompt, setRunPrompt] = useState('')
  const [runCursorOffset, setRunCursorOffset] = useState(0)

  // Live subagent instances per agent type, shown as "● N running" in the
  // list, and the total shown in the Running tab title
  const { runningByType, runningCount } = useMemo(() => {
    const counts = new Map<string, number>()
    let total = 0
    // Running panel tasks of every type (isPanelTask); external builds
    // show total
    let totalPanel = 0
    for (const task of Object.values(tasks)) {
      if (
        task.status === 'completed' ||
        task.status === 'failed' ||
        task.status === 'killed'
      ) {
        continue
      }
      if (isPanelTask(task)) {
        totalPanel++
        if (task.type === 'local_agent') {
          counts.set(task.agentType, (counts.get(task.agentType) ?? 0) + 1)
          total++
        }
      }
    }
    return {
      runningByType: counts,
      runningCount: "external" === 'ant' ? totalPanel : total,
    }
  }, [tasks])

  // Get MCP tools from app state and merge with local tools
  const mergedTools = useMergedTools(tools, mcpTools, toolPermissionContext)

  // Double-press ctrl+c/d to exit is active only on the tabbed list
  const exitState = useExitOnCtrlCDWithKeybindings(
    undefined,
    undefined,
    modeState.mode === 'list-agents',
  )

  const agentsBySource: Record<
    SettingSource | 'all' | 'built-in' | 'plugin',
    AgentDefinition[]
  > = useMemo(
    () => ({
      'built-in': allAgents.filter(a => a.source === 'built-in'),
      userSettings: allAgents.filter(a => a.source === 'userSettings'),
      projectSettings: allAgents.filter(a => a.source === 'projectSettings'),
      policySettings: allAgents.filter(a => a.source === 'policySettings'),
      localSettings: allAgents.filter(a => a.source === 'localSettings'),
      flagSettings: allAgents.filter(a => a.source === 'flagSettings'),
      plugin: allAgents.filter(a => a.source === 'plugin'),
      all: allAgents,
    }),
    [allAgents],
  )

  const handleAgentCreated = useCallback((message: string) => {
    setChanges(prev => [...prev, message])
    setModeState({ mode: 'list-agents', source: 'all' })
  }, [])

  const handleAgentDeleted = useCallback(
    async (agent: AgentDefinition) => {
      try {
        await deleteAgentFromFile(agent)
        setAppState(state => {
          const allAgents = state.agentDefinitions.allAgents.filter(
            a =>
              !(a.agentType === agent.agentType && a.source === agent.source),
          )
          return {
            ...state,
            agentDefinitions: {
              ...state.agentDefinitions,
              allAgents,
              activeAgents: getActiveAgentsFromList(allAgents),
            },
          }
        })

        setChanges(prev => [
          ...prev,
          `Deleted agent: ${chalk.bold(agent.agentType)}`,
        ])
        // Go back to the agents list after deletion
        setModeState({ mode: 'list-agents', source: 'all' })
      } catch (error) {
        logForDebugging(
          `Failed to delete agent file for ${agent.agentType}: ${toError(error).message}`,
          { level: 'error' },
        )
      }
    },
    [setAppState],
  )

  // Render based on mode
  switch (modeState.mode) {
    case 'task-detail': {
      return (
        <BackgroundTasksDialog
          toolUseContext={toolUseContext}
          initialDetailTaskId={modeState.taskId}
          onBack={() => setModeState({ mode: 'list-agents', source: 'all' })}
          onDone={result => {
            if (result === 'Viewing teammate' || result === 'Viewing leader') {
              onExit(undefined, { display: 'skip' })
            } else {
              setModeState({ mode: 'list-agents', source: 'all' })
            }
          }}
        />
      )
    }
    case 'list-agents': {
      const agentsToShow =
        modeState.source === 'all'
          ? [
              ...agentsBySource['built-in'],
              ...agentsBySource['userSettings'],
              ...agentsBySource['projectSettings'],
              ...agentsBySource['localSettings'],
              ...agentsBySource['policySettings'],
              ...agentsBySource['flagSettings'],
              ...agentsBySource['plugin'],
            ]
          : agentsBySource[modeState.source]

      // Resolve overrides and filter to the agents we want to show
      const allResolved = resolveAgentOverrides(agentsToShow, agents)
      const resolvedAgents: ResolvedAgent[] = allResolved

      const handleClose = () => {
        const exitMessage =
          changes.length > 0
            ? `Agent changes:\n${changes.join('\n')}`
            : undefined
        onExit(exitMessage ?? 'Agents dialog dismissed', {
          display: changes.length === 0 ? 'system' : undefined,
        })
      }
      const runningTabTitle =
        runningCount > 0 ? `Running (${runningCount})` : 'Running'

      return (
        <>
          <Pane color="permission">
            <Tabs
              title="Agents"
              color="permission"
              navFromContent
              selectedTab={selectedTab}
              onTabChange={setSelectedTab}
            >
              <Tab title={runningTabTitle} id="running">
                <RunningAgentsTab
                  onExit={() => onExit(undefined, { display: 'skip' })}
                />
              </Tab>
              <Tab title="Library" id="definitions">
                <AgentsList
                  source={modeState.source}
                  agents={resolvedAgents}
                  runningByType={runningByType}
                  usedThisSession={usedThisSession}
                  onSelect={agent =>
                    setModeState({
                      mode: 'agent-menu',
                      agent,
                      previousMode: modeState,
                    })
                  }
                  onCreateNew={() => setModeState({ mode: 'create-agent' })}
                  changes={changes}
                />
              </Tab>
            </Tabs>
            <Box marginTop={1}>
              <Text dimColor>
                {exitState.pending
                  ? `Press ${exitState.keyName} again to exit`
                  : `${LEFT_ARROW}/${RIGHT_ARROW} to switch · ${UP_ARROW}/${DOWN_ARROW} to navigate · Enter to select · Esc to close`}
              </Text>
            </Box>
          </Pane>
          <AgentsMenuCancelHandler onCancel={handleClose} />
        </>
      )
    }

    case 'create-agent':
      return (
        <CreateAgentWizard
          tools={mergedTools}
          existingAgents={agents}
          onComplete={handleAgentCreated}
          onCancel={() => setModeState({ mode: 'list-agents', source: 'all' })}
        />
      )

    case 'agent-menu': {
      // Always use fresh agent data
      const freshAgent = allAgents.find(
        a =>
          a.agentType === modeState.agent.agentType &&
          a.source === modeState.agent.source,
      )
      const agentToUse = freshAgent || modeState.agent

      const isEditable =
        agentToUse.source !== 'built-in' &&
        agentToUse.source !== 'plugin' &&
        agentToUse.source !== 'flagSettings'
      const runningInstanceCount =
        runningByType.get(agentToUse.agentType) ?? 0
      const menuItems = [
        { label: 'Run agent', value: 'run' },
        ...(runningInstanceCount > 0
          ? [{ label: 'View running instance', value: 'view-running' }]
          : []),
        { label: 'View agent', value: 'view' },
        ...(isEditable
          ? [
              { label: 'Edit agent', value: 'edit' },
              { label: 'Delete agent', value: 'delete' },
            ]
          : []),
        { label: 'Back', value: 'back' },
      ]

      const handleMenuSelect = (value: string): void => {
        switch (value) {
          case 'run':
            setRunPrompt('')
            setRunCursorOffset(0)
            setModeState({
              mode: 'run-agent',
              agent: agentToUse,
              previousMode: modeState,
            })
            break
          case 'view-running': {
            // Open the first running instance of this agent type
            const runningTask = Object.values(tasks).find(
              task =>
                task.type === 'local_agent' &&
                task.agentType === agentToUse.agentType &&
                task.status !== 'completed' &&
                task.status !== 'failed' &&
                task.status !== 'killed',
            )
            if (runningTask) {
              enterTeammateView(runningTask.id, setAppState)
              onExit(undefined, { display: 'skip' })
            }
            break
          }
          case 'view':
            setModeState({
              mode: 'view-agent',
              agent: agentToUse,
              previousMode: modeState.previousMode,
            })
            break
          case 'edit':
            setModeState({
              mode: 'edit-agent',
              agent: agentToUse,
              previousMode: modeState,
            })
            break
          case 'delete':
            setModeState({
              mode: 'delete-confirm',
              agent: agentToUse,
              previousMode: modeState,
            })
            break
          case 'back':
            setModeState(modeState.previousMode)
            break
        }
      }

      return (
        <>
          <Dialog
            title={modeState.agent.agentType}
            onCancel={() => setModeState(modeState.previousMode)}
            hideInputGuide
          >
            <Box flexDirection="column">
              <Select
                options={menuItems}
                onChange={handleMenuSelect}
                onCancel={() => setModeState(modeState.previousMode)}
              />
              {changes.length > 0 && (
                <Box marginTop={1}>
                  <Text dimColor>{changes.at(-1)}</Text>
                </Box>
              )}
            </Box>
          </Dialog>
          <Box marginLeft={2} marginTop={1}>
            {navigationHint}
          </Box>
        </>
      )
    }

    case 'view-agent': {
      // Always use fresh agent data from allAgents
      const freshAgent = allAgents.find(
        a =>
          a.agentType === modeState.agent.agentType &&
          a.source === modeState.agent.source,
      )
      const agentToDisplay = freshAgent || modeState.agent

      return (
        <>
          <Dialog
            title={agentToDisplay.agentType}
            onCancel={() =>
              setModeState({
                mode: 'agent-menu',
                agent: agentToDisplay,
                previousMode: modeState.previousMode,
              })
            }
            hideInputGuide
          >
            <AgentDetail
              agent={agentToDisplay}
              tools={mergedTools}
              allAgents={allAgents}
              onBack={() =>
                setModeState({
                  mode: 'agent-menu',
                  agent: agentToDisplay,
                  previousMode: modeState.previousMode,
                })
              }
            />
          </Dialog>
          <Box marginLeft={2} marginTop={1}>
            <ExitHint>
              <Byline>
                <KeyboardShortcutHint
                  chord={['enter', 'escape']}
                  action="go back"
                />
              </Byline>
            </ExitHint>
          </Box>
        </>
      )
    }

    case 'delete-confirm': {
      const cancelDelete = () => {
        if ('previousMode' in modeState) setModeState(modeState.previousMode)
      }

      return (
        <>
          <Dialog title="Delete agent" onCancel={cancelDelete} color="error">
            <Text>
              Are you sure you want to delete the agent{' '}
              <Text bold>{modeState.agent.agentType}</Text>?
            </Text>
            <Box marginTop={1}>
              <Text dimColor>Source: {modeState.agent.source}</Text>
            </Box>
            <Box marginTop={1}>
              <ConfirmSelect
                confirmLabel="Yes, delete"
                cancelLabel="No, cancel"
                onConfirm={() => void handleAgentDeleted(modeState.agent)}
                onCancel={cancelDelete}
              />
            </Box>
          </Dialog>
          <Box marginLeft={2} marginTop={1}>
            <ExitHint>
              <Byline>
                <KeyboardShortcutHint
                  chord={['up', 'down']}
                  action="navigate"
                />
                <KeyboardShortcutHint chord="enter" action="select" />
                <KeyboardShortcutHint chord="escape" action="cancel" />
              </Byline>
            </ExitHint>
          </Box>
        </>
      )
    }

    case 'run-agent': {
      const agent = modeState.agent
      return (
        <>
          <Dialog
            title={`Run ${agent.agentType}`}
            subtitle="Enter a prompt for this subagent"
            onCancel={() => setModeState(modeState.previousMode)}
            isCancelActive={false}
            hideInputGuide
          >
            <Box marginTop={1}>
              <TextInput
                value={runPrompt}
                onChange={setRunPrompt}
                onSubmit={value => {
                  const prompt = value.trim()
                  if (!prompt) return
                  // Close the menu and send "@agent-<type> <prompt>" right away
                  onExit(undefined, {
                    display: 'skip',
                    nextInput: `@agent-${agent.agentType} ${prompt}`,
                    submitNextInput: true,
                  })
                }}
                onExit={() => setModeState(modeState.previousMode)}
                focus
                showCursor
                columns={columns}
                cursorOffset={runCursorOffset}
                onChangeCursorOffset={setRunCursorOffset}
                placeholder="Describe the task…"
              />
            </Box>
          </Dialog>
          <Box marginLeft={2} marginTop={1}>
            <ExitHint>Enter to run · Esc to go back</ExitHint>
          </Box>
        </>
      )
    }

    case 'edit-agent': {
      // Always use fresh agent data
      const freshAgent = allAgents.find(
        a =>
          a.agentType === modeState.agent.agentType &&
          a.source === modeState.agent.source,
      )
      const agentToEdit = freshAgent || modeState.agent

      return (
        <>
          <Dialog
            title={`Edit agent: ${agentToEdit.agentType}`}
            onCancel={() => setModeState(modeState.previousMode)}
            hideInputGuide
          >
            <AgentEditor
              agent={agentToEdit}
              tools={mergedTools}
              onSaved={message => {
                handleAgentCreated(message)
                setModeState(modeState.previousMode)
              }}
              onBack={() => setModeState(modeState.previousMode)}
            />
          </Dialog>
          <Box marginLeft={2} marginTop={1}>
            {navigationHint}
          </Box>
        </>
      )
    }

    default:
      return null
  }
}

/**
 * Esc (confirm:no) on the tabbed agents list closes the menu; renders nothing.
 */
function AgentsMenuCancelHandler({
  onCancel,
}: {
  onCancel: () => void
}): null {
  useKeybinding('confirm:no', onCancel, { context: 'Confirmation' })
  return null
}
