// `/daemon`: the hub for scheduled tasks, remote-control servers and the
// background service.
import figures from 'figures'
import React, { useEffect, useState } from 'react'
import { getOriginalCwd } from '../../bootstrap/state.js'
import { Byline } from '../../components/design-system/Byline.js'
import { Dialog } from '../../components/design-system/Dialog.js'
import { EmptyState } from '../../components/design-system/EmptyState.js'
import { KeyboardShortcutHint } from '../../components/design-system/KeyboardShortcutHint.js'
import { ListItem } from '../../components/design-system/ListItem.js'
import {
  Tab,
  Tabs,
  useTabHeaderFocus,
} from '../../components/design-system/Tabs.js'
import { readRoster } from '../../daemon/roster.js'
import { readLiveDaemonLock } from '../../daemon/daemonLock.js'
import { getDaemonConfigPath, getDaemonLogPath } from '../../daemon/files.js'
import {
  installService,
  isServiceInstalled,
  isServiceInstallSupported,
  restartService,
  startService,
  stopService,
  uninstallService,
} from '../../daemon/launchd.js'
import { readDaemonStatus } from '../../daemon/statusFile.js'
import {
  readScheduledWorkerStatus,
  type ScheduledTask,
} from '../../daemon/workers/scheduled.js'
import { stringWidth } from '../../ink/stringWidth.js'
import { Box, Text } from '../../ink.js'
import { useKeybindings } from '../../keybindings/useKeybinding.js'
import type { LocalJSXCommandOnDone } from '../../types/command.js'
import {
  computeNextCronRun,
  cronToHuman,
  parseCronExpression,
} from '../../utils/cron.js'
import { formatRelativeTime } from '../../utils/format.js'
import { getModelOptions } from '../../utils/model/modelOptions.js'
import { plural } from '../../utils/stringUtils.js'
import type { Theme } from '../../utils/theme.js'
import { truncateStartToWidth } from '../../utils/truncate.js'
import {
  AssistantDetail,
  type AssistantInfo,
  getDefaultInstallDir,
  NewAssistantWizard,
} from './assistant.js'
import {
  listRemoteControlServers,
  NewRemoteControlForm,
  RemoteControlDetail,
  type RemoteControlServerInfo,
} from './remoteControl.js'
import {
  loadScheduledTasks,
  type ModelChoice,
  ScheduledTaskDetail,
  ScheduledTaskForm,
} from './scheduled.js'

type HubKind = 'scheduled' | 'assistant' | 'remoteControl'

type ServiceAction = 'install' | 'uninstall' | 'start' | 'stop' | 'restart'

type HubEntry = ScheduledTask | AssistantInfo | RemoteControlServerInfo

type HubData = Awaited<ReturnType<typeof loadHubSnapshot>>

type View =
  | { type: 'hub' }
  | { type: 'detail-scheduled'; entry: ScheduledTask }
  | { type: 'detail-assistant'; entry: AssistantInfo }
  | { type: 'detail-remoteControl'; entry: RemoteControlServerInfo }
  | { type: 'new'; kind: HubKind; prefill?: ScheduledTask }

async function loadHubSnapshot() {
  const serviceSupported = isServiceInstallSupported()
  const [
    scheduled,
    assistants,
    servers,
    lock,
    status,
    scheduledStatus,
    roster,
    serviceInstalled,
  ] = await Promise.all([
    loadScheduledTasks(),
    Promise.resolve([] as AssistantInfo[]),
    listRemoteControlServers(),
    readLiveDaemonLock().catch(() => null),
    readDaemonStatus().catch(() => null),
    readScheduledWorkerStatus().catch(() => null),
    readRoster({ silent: true }),
    serviceSupported ? isServiceInstalled() : Promise.resolve(false),
  ])
  return {
    tasks: scheduled.tasks,
    assistants,
    servers,
    lock,
    status,
    scheduledStatus,
    bgCount: Object.keys(roster.workers).length,
    serviceInstalled,
    serviceSupported,
  }
}

function getModelChoices(): ModelChoice[] {
  return getModelOptions(false).map(option => ({
    label: option.label,
    value: option.value ?? '',
    description: option.description,
  }))
}

export async function call(
  onDone: LocalJSXCommandOnDone,
): Promise<React.ReactNode> {
  const [data, installDir] = await Promise.all([
    loadHubSnapshot(),
    getDefaultInstallDir(),
  ])
  return (
    <DaemonHub
      initialData={data}
      defaultInstallDir={installDir}
      modelOptions={getModelChoices()}
      onDone={onDone}
    />
  )
}

export function DaemonHub({
  initialData,
  defaultInstallDir,
  modelOptions,
  onDone,
}: {
  initialData: HubData
  defaultInstallDir: string
  modelOptions: ModelChoice[]
  onDone: LocalJSXCommandOnDone
}): React.ReactNode {
  'use no memo'
  const [data, setData] = useState(initialData)
  const [now, setNow] = useState(() => Date.now())
  const [view, setView] = useState<View>({ type: 'hub' })
  const [selectedTab, setSelectedTab] = useState('scheduled')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)

  async function reload() {
    const next = await loadHubSnapshot()
    setData(next)
  }

  // The clock ticks every second; the data is reloaded every other tick.
  useEffect(() => {
    if (view.type !== 'hub') return
    let ticks = 0
    const timer = setInterval(
      (tick: typeof setNow, refresh: typeof reload) => {
        tick(Date.now())
        if (ticks++ % 2 === 0) void refresh()
      },
      1000,
      setNow,
      reload,
    )
    return () => clearInterval(timer)
  }, [view.type])

  async function runServiceAction(action: ServiceAction) {
    if (busy) return
    setBusy(true)
    setMessage(null)
    let result: { ok: boolean; error?: string }
    try {
      switch (action) {
        case 'install': {
          const installed = await installService({
            jsonPath: getDaemonConfigPath(),
            logPath: getDaemonLogPath(),
          })
          result = installed.ok
            ? { ok: true }
            : { ok: false, error: installed.error }
          break
        }
        case 'uninstall':
          result = await uninstallService()
          break
        case 'start':
          result = await startService()
          break
        case 'stop':
          result = await stopService()
          break
        case 'restart':
          result = await restartService()
          break
      }
      if (!result.ok) setMessage(`${action} failed: ${result.error}`)
    } finally {
      try {
        await reload()
      } catch {}
      setBusy(false)
    }
  }

  function backToHub() {
    void reload()
    setView({ type: 'hub' })
  }

  switch (view.type) {
    case 'detail-scheduled':
      return (
        <ScheduledTaskDetail
          task={view.entry}
          onBack={backToHub}
          onEdit={task =>
            setView({ type: 'new', kind: 'scheduled', prefill: task })
          }
          onDone={onDone}
          refresh={reload}
        />
      )
    case 'detail-assistant':
      return (
        <AssistantDetail
          assistant={view.entry}
          canGoBack
          onBack={backToHub}
          onDone={onDone}
          refresh={reload}
        />
      )
    case 'detail-remoteControl':
      return (
        <RemoteControlDetail
          server={view.entry}
          onBack={backToHub}
          onDone={onDone}
          refresh={reload}
        />
      )
    case 'new':
      if (view.kind === 'assistant') {
        return (
          <NewAssistantWizard
            defaultDir={defaultInstallDir}
            onCancel={backToHub}
            onError={error =>
              onDone(`Installation failed: ${error}`, { display: 'system' })
            }
            onInstalled={() => backToHub()}
          />
        )
      }
      if (view.kind === 'remoteControl') {
        return (
          <NewRemoteControlForm
            defaultDir={getOriginalCwd()}
            onCancel={backToHub}
            onAdded={() => backToHub()}
          />
        )
      }
      return (
        <ScheduledTaskForm
          defaultDir={getOriginalCwd()}
          existingIds={data.tasks.map(task => task.id)}
          prefill={view.prefill}
          modelOptions={modelOptions}
          onCancel={backToHub}
          onDone={onDone}
          onSaved={async () => backToHub()}
        />
      )
    case 'hub':
      break
  }

  const tabs = [
    <Tab key="scheduled" id="scheduled" title="Scheduled">
      <HubTab
        kind="scheduled"
        data={data}
        now={now}
        busy={busy}
        message={message}
        onSelect={entry =>
          setView({
            type: 'detail-scheduled',
            entry: entry as ScheduledTask,
          })
        }
        onAddNew={() => setView({ type: 'new', kind: 'scheduled' })}
        onService={action => void runServiceAction(action)}
        onCancel={() => onDone()}
      />
    </Tab>,
  ]
  tabs.push(
    <Tab key="remoteControl" id="remoteControl" title="Remote Control">
      <HubTab
        kind="remoteControl"
        data={data}
        now={now}
        busy={busy}
        message={message}
        onSelect={entry =>
          setView({
            type: 'detail-remoteControl',
            entry: entry as RemoteControlServerInfo,
          })
        }
        onAddNew={() => setView({ type: 'new', kind: 'remoteControl' })}
        onService={action => void runServiceAction(action)}
        onCancel={() => onDone()}
      />
    </Tab>,
  )

  return (
    <Dialog title="Claude Daemon" onCancel={() => onDone()} hideInputGuide>
      <Tabs
        color="permission"
        selectedTab={selectedTab}
        onTabChange={id => setSelectedTab(id)}
      >
        {tabs}
      </Tabs>
    </Dialog>
  )
}

const KIND_LABELS: Record<HubKind, string> = {
  scheduled: 'scheduled task',
  assistant: 'assistant',
  remoteControl: 'remote-control server',
}

/** One tab: the entry table, the add row and the background service block. */
function HubTab({
  kind,
  data,
  now,
  busy,
  message,
  onSelect,
  onAddNew,
  onService,
  onCancel,
}: {
  kind: HubKind
  data: HubData
  now: number
  busy: boolean
  message: string | null
  onSelect: (entry: HubEntry) => void
  onAddNew: () => void
  onService: (action: ServiceAction) => void
  onCancel: () => void
}): React.ReactNode {
  const { headerFocused, focusHeader } = useTabHeaderFocus()
  const entries: HubEntry[] =
    kind === 'scheduled'
      ? data.tasks
      : kind === 'assistant'
        ? data.assistants
        : data.servers
  const actions = getServiceActions(data)
  const addIndex = entries.length
  const rowCount = entries.length + 1 + actions.length
  const [focusedIndex, setFocusedIndex] = useState(0)

  useEffect(() => {
    if (focusedIndex >= rowCount) setFocusedIndex(Math.max(0, rowCount - 1))
  }, [rowCount, focusedIndex])

  useKeybindings(
    {
      'select:previous': () => {
        if (focusedIndex === 0) focusHeader()
        else setFocusedIndex(focusedIndex - 1)
      },
      'select:next': () =>
        setFocusedIndex(Math.min(rowCount - 1, focusedIndex + 1)),
      'select:accept': () => {
        if (busy) return
        if (focusedIndex < entries.length) onSelect(entries[focusedIndex]!)
        else if (focusedIndex === addIndex) onAddNew()
        else onService(actions[focusedIndex - addIndex - 1]!)
      },
      'select:cancel': onCancel,
    },
    { context: 'Select', isActive: !headerFocused },
  )

  const table = buildTable(kind, entries, data, now)

  return (
    <Box flexDirection="column">
      <Text dimColor>{'  ' + table.header}</Text>
      {entries.length === 0 && (
        <EmptyState>{`  (no ${KIND_LABELS[kind]}s)`}</EmptyState>
      )}
      {entries.map((_, index) => {
        const isFocused = !headerFocused && focusedIndex === index
        return (
          <Box key={table.keys[index]}>
            <Text color={isFocused ? 'suggestion' : undefined}>
              {isFocused ? figures.pointer : ' '}{' '}
            </Text>
            <Text bold={isFocused}>{table.rows[index]!.text}</Text>
            {table.rows[index]!.suffix}
          </Box>
        )
      })}
      <Box marginTop={1}>
        <HubMenuItem
          isFocused={!headerFocused && focusedIndex === addIndex}
          label={`+ Add new ${KIND_LABELS[kind]}…`}
        />
      </Box>
      <Box
        marginTop={1}
        flexDirection="column"
        borderStyle="single"
        borderBottom={false}
        borderLeft={false}
        borderRight={false}
        borderDimColor
      >
        <Box>
          <Text bold>Daemon service</Text>
          <Text dimColor> · </Text>
          <ServiceStatusLine
            data={data}
            message={busy ? 'working…' : message}
          />
        </Box>
        {actions.map((action, index) => (
          <HubMenuItem
            key={action}
            isFocused={
              !headerFocused && focusedIndex === addIndex + 1 + index
            }
            label={SERVICE_ACTION_LABELS[action]}
            color={action === 'uninstall' ? 'error' : undefined}
          />
        ))}
      </Box>
      <Box marginTop={1}>
        <Text dimColor>
          <Byline>
            <KeyboardShortcutHint chord={['left', 'right']} action="tabs" />
            <KeyboardShortcutHint chord={['up', 'down']} action="move" />
            <KeyboardShortcutHint chord="enter" action="select" />
            <KeyboardShortcutHint chord="escape" action="close" />
          </Byline>
        </Text>
      </Box>
    </Box>
  )
}

function HubMenuItem({
  isFocused,
  label,
  color,
}: {
  isFocused: boolean
  label: string
  color?: keyof Theme
}): React.ReactNode {
  return (
    <ListItem isFocused={isFocused} styled={false}>
      <Text bold={isFocused} color={isFocused ? undefined : color}>
        {label}
      </Text>
    </ListItem>
  )
}

/**
 * Header, rows and row keys for a tab. The status column is rendered apart so
 * that "running" can be coloured.
 */
function buildTable(
  kind: HubKind,
  entries: HubEntry[],
  data: HubData,
  now: number,
) {
  const nowDate = new Date(now)
  const daemonRunning = data.lock !== null
  let headers: string[]
  let cells: string[][]
  let keys: string[]
  let statusColumn: number
  if (kind === 'scheduled') {
    headers = ['Name', 'Schedule', 'Next Run', 'Last Run', 'PID']
    statusColumn = 2
    const tasks = entries as ScheduledTask[]
    const workerPid =
      data.scheduledStatus?.workerPid ??
      data.status?.workers['scheduled:0']?.pid
    keys = tasks.map(task => task.id)
    cells = tasks.map(task => {
      const state = data.scheduledStatus?.tasks[task.id]
      const nextRun = task.enabled ? getNextRun(task.cron, nowDate) : null
      return [
        task.id,
        cronToHuman(task.cron),
        !task.enabled
          ? 'disabled'
          : !daemonRunning
            ? 'daemon stopped'
            : state?.running
              ? 'running'
              : nextRun
                ? formatRelativeTime(nextRun, { now: nowDate })
                : '—',
        state?.lastFiredAt
          ? formatRelativeTime(new Date(state.lastFiredAt), { now: nowDate })
          : '—',
        state?.running && workerPid !== undefined ? String(workerPid) : '—',
      ]
    })
  } else {
    headers = ['Name', 'Directory', 'Status', 'PID']
    statusColumn = 2
    const services = entries as (AssistantInfo | RemoteControlServerInfo)[]
    keys = services.map(service => service.dir)
    cells = services.map((service, index) => {
      const pid = data.status?.workers[`${kind}:${index}`]?.pid
      const running =
        daemonRunning && (data.status === null || pid !== undefined)
      return [
        service.name,
        truncateDir(service.dir),
        running ? 'running' : 'stopped',
        pid !== undefined ? String(pid) : running ? '—' : '',
      ]
    })
  }
  const widths = headers.map((header, column) =>
    Math.max(
      stringWidth(header),
      ...cells.map(row => stringWidth(row[column] ?? '')),
    ),
  )
  const pad = (text: string, column: number) =>
    text + ' '.repeat(Math.max(0, widths[column]! - stringWidth(text)))
  const header = headers.map(pad).join('  ')
  const rows = cells.map(row => ({
    text: row.slice(0, statusColumn).map(pad).join('  ') + '  ',
    suffix: (
      <>
        {renderStatusCell(row[statusColumn]!, widths[statusColumn]!)}
        <Text>
          {row
            .slice(statusColumn + 1)
            .map((cell, index) => '  ' + pad(cell, statusColumn + 1 + index))
            .join('')}
        </Text>
      </>
    ),
  }))
  return { header, rows, keys }
}

function renderStatusCell(status: string, width: number): React.ReactNode {
  const padded =
    status + ' '.repeat(Math.max(0, width - stringWidth(status)))
  return status === 'running' ? (
    <Text color="success">{padded}</Text>
  ) : (
    <Text dimColor>{padded}</Text>
  )
}

function getNextRun(cron: string, from: Date): Date | null {
  const fields = parseCronExpression(cron)
  return fields ? computeNextCronRun(fields, from) : null
}

function truncateDir(dir: string): string {
  return truncateStartToWidth(dir, 40)
}

const SERVICE_ACTION_LABELS: Record<ServiceAction, string> = {
  install: 'Install service',
  uninstall: 'Uninstall service',
  start: 'Start',
  stop: 'Stop',
  restart: 'Restart',
}

function getServiceActions(data: HubData): ServiceAction[] {
  if (!data.serviceSupported) return []
  if (!data.serviceInstalled) return ['install']
  if (data.lock === null) return ['start', 'uninstall']
  return ['restart', 'stop', 'uninstall']
}

function ServiceStatusLine({
  data,
  message,
}: {
  data: HubData
  message: string | null
}): React.ReactNode {
  if (message) return <Text dimColor>{message}</Text>
  if (!data.serviceSupported) {
    return <Text dimColor>not supported on this platform</Text>
  }
  if (data.lock === null) {
    return (
      <Text dimColor>
        {data.serviceInstalled ? 'installed · not running' : 'not installed'}
      </Text>
    )
  }
  const needsRestart =
    data.status === null || data.lock.version !== MACRO.VERSION
  return (
    <Text dimColor>
      <Byline>
        <Text color="success">running</Text>
        <>pid {data.lock.pid}</>
        <>v{data.lock.version}</>
        {data.bgCount > 0 && (
          <>
            {data.bgCount} {plural(data.bgCount, 'background session')}
          </>
        )}
        {!data.serviceInstalled && <>not installed as service</>}
        {needsRestart && <Text color="warning">restart to update</Text>}
      </Byline>
    </Text>
  )
}

/** The hub as its own Ink root, for `claude daemon` on a terminal. */
export async function renderDaemonHubStandalone(): Promise<void> {
  const [{ createRoot }, { getBaseRenderOptions }] = await Promise.all([
    import('../../ink.js'),
    import('../../utils/renderOptions.js'),
  ])
  const { AppStateProvider } = await import('../../state/AppState.js')
  const { KeybindingSetup } = await import(
    '../../keybindings/KeybindingProviderSetup.js'
  )
  const { clearTerminal } = await import('../../ink/clearTerminal.js')
  const [data, installDir] = await Promise.all([
    loadHubSnapshot(),
    getDefaultInstallDir(),
  ])
  process.stdout.write(clearTerminal)
  const root = await createRoot(getBaseRenderOptions(false))
  await new Promise<void>(resolve => {
    root.render(
      <AppStateProvider>
        <KeybindingSetup>
          <DaemonHub
            initialData={data}
            defaultInstallDir={installDir}
            modelOptions={getModelChoices()}
            onDone={result => {
              if (result) process.stdout.write(result + '\n')
              resolve()
            }}
          />
        </KeybindingSetup>
      </AppStateProvider>,
    )
  })
  root.unmount()
}
