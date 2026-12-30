// The `/daemon` hub's remote-control server views: list, new-server form and
// detail.
import { basename, resolve } from 'path'
import React, { useState } from 'react'
// Side-effect import; no visible usage.
import '../../bootstrap/state.js'
import { bgSupervisorNoun } from '../../cli/fleetGate.js'
import { Select } from '../../components/CustomSelect/select.js'
import { ConfirmSelect } from '../../components/design-system/ConfirmSelect.js'
import { Dialog } from '../../components/design-system/Dialog.js'
import {
  type FormField,
  MultiFieldForm,
} from '../../components/design-system/MultiFieldForm.js'
import { StatusIcon } from '../../components/design-system/StatusIcon.js'
import { readDaemonConfig } from '../../daemon/daemonConfig.js'
import { readLiveDaemonLock } from '../../daemon/daemonLock.js'
import { getDaemonConfigPath } from '../../daemon/files.js'
import {
  removeRemoteControlEntry,
  upsertRemoteControlEntry,
} from '../../daemon/workers/remoteControl.js'
import { Box, Text } from '../../ink.js'
import type { LocalJSXCommandOnDone } from '../../types/command.js'
import { isPathTrusted, setPathTrusted } from '../../utils/config.js'
import { errorMessage } from '../../utils/errors.js'
import { logError } from '../../utils/log.js'
import { expandTilde } from '../../utils/permissions/pathValidation.js'

export type RemoteControlServerInfo = {
  dir: string
  name: string
  spawnMode: string
  isRunning: boolean
}

/** The configured servers; empty when daemon.json cannot be read. */
export async function listRemoteControlServers(): Promise<
  RemoteControlServerInfo[]
> {
  const result = await readDaemonConfig(getDaemonConfigPath())
  if (!result.ok) return []
  const servers = result.config.remoteControl ?? []
  const isRunning = (await readLiveDaemonLock()) !== null
  return servers.map(server => ({
    dir: server.dir,
    name: server.name ?? basename(server.dir),
    spawnMode: server.spawnMode ?? 'same-dir',
    isRunning,
  }))
}

export function RemoteControlDetail({
  server,
  onBack,
  onDone,
  refresh,
}: {
  server: RemoteControlServerInfo
  onBack: () => void
  onDone: LocalJSXCommandOnDone
  refresh: () => Promise<void>
}): React.ReactNode {
  const [busy, setBusy] = useState(false)
  const [confirmingRemove, setConfirmingRemove] = useState(false)

  async function run(action: string) {
    if (busy) return
    setBusy(true)
    try {
      if (action === 'remove') {
        await removeRemoteControlEntry(server.dir)
        await refresh()
        onDone(`Removed remote-control server for ${server.dir}.`, {
          display: 'system',
        })
      } else {
        onDone(
          'The background server picks up config changes automatically — no restart needed.',
          { display: 'system' },
        )
      }
    } catch (error) {
      logError(error)
      onDone(`Action failed: ${errorMessage(error)}`, { display: 'system' })
    }
  }

  if (confirmingRemove) {
    return (
      <Dialog
        title="Remove server?"
        subtitle={`Stop serving ${server.dir} to claude.ai. The ${bgSupervisorNoun()} will stop the worker on its next reconcile.`}
        onCancel={() => setConfirmingRemove(false)}
        color="error"
      >
        <ConfirmSelect
          cancelFirst
          focus="cancel"
          confirmLabel="Yes, remove"
          cancelLabel="No, cancel"
          onConfirm={() => void run('remove')}
          onCancel={() => setConfirmingRemove(false)}
        />
      </Dialog>
    )
  }

  const options = [
    { label: `Restart ${bgSupervisorNoun()}`, value: 'restart' },
    { label: 'Remove', value: 'remove' },
    { label: 'Back', value: 'back' },
  ]

  return (
    <Dialog title={server.name} onCancel={onBack}>
      <Box flexDirection="column" marginBottom={1}>
        <Text dimColor>Directory {server.dir}</Text>
        <Text dimColor>Spawn mode {server.spawnMode}</Text>
        <Text dimColor>
          Status{'     '}
          <StatusIcon
            status={server.isRunning ? 'success' : 'pending'}
            withSpace
          />
          {server.isRunning ? 'running' : 'not running'}
        </Text>
      </Box>
      <Select
        options={options}
        isDisabled={busy}
        onChange={value => {
          if (value === 'back') return onBack()
          if (value === 'remove') return setConfirmingRemove(true)
          void run(value)
        }}
        onCancel={onBack}
      />
    </Dialog>
  )
}

export function NewRemoteControlForm({
  defaultDir,
  onCancel,
  onAdded,
}: {
  defaultDir: string
  onCancel: () => void
  onAdded: (dir: string, sessionId?: string) => void
}): React.ReactNode {
  const [values, setValues] = useState<Record<string, string>>({
    dir: defaultDir,
    name: basename(defaultDir),
    spawnMode: 'same-dir',
  })
  const [nameEdited, setNameEdited] = useState(false)
  const [untrustedDir, setUntrustedDir] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  function setField(key: string, value: string) {
    if (key === 'name') setNameEdited(true)
    setValues(previous => {
      if (previous[key] === value) return previous
      const next = { ...previous, [key]: value }
      // The name follows the directory until it is edited.
      if (key === 'dir' && !nameEdited) {
        next.name = basename(resolve(expandTilde(value.trim() || defaultDir)))
      }
      return next
    })
  }

  const resolvedDir = resolve(expandTilde(values.dir?.trim() || defaultDir))

  const fields: FormField[] = [
    {
      type: 'text',
      key: 'dir',
      label: 'Directory',
      placeholder: defaultDir,
      required: true,
      hint: value => {
        const dir = resolve(expandTilde(value.trim() || defaultDir))
        return isPathTrusted(dir)
          ? 'Available on claude.ai/code and the Claude mobile app.'
          : `${dir} is not yet trusted — you'll be asked to trust it on submit.`
      },
    },
    {
      type: 'text',
      key: 'name',
      label: 'Name',
      hint: () =>
        nameEdited
          ? 'Shown in the claude.ai session picker.'
          : 'Auto-generated from the directory name.',
    },
    {
      type: 'select',
      key: 'spawnMode',
      label: 'Spawn mode',
      options: [
        { label: 'same-dir', value: 'same-dir' },
        { label: 'worktree', value: 'worktree' },
      ],
      hint: spawnModeHint,
    },
  ]

  async function create(dir: string) {
    setBusy(true)
    const name = values.name?.trim() || basename(dir)
    const spawnMode = (values.spawnMode ?? 'same-dir') as 'same-dir' | 'worktree'
    try {
      await upsertRemoteControlEntry({ dir, name, spawnMode })
      onAdded(dir, undefined)
    } catch (error) {
      logError(error)
      setBusy(false)
      onCancel()
    }
  }

  function handleSubmit() {
    if (busy) return
    if (!isPathTrusted(resolvedDir)) {
      setUntrustedDir(resolvedDir)
      return
    }
    void create(resolvedDir)
  }

  if (untrustedDir !== null) {
    return (
      <Dialog
        title="Trust this directory?"
        subtitle={`${untrustedDir} hasn't been trusted yet. Trusting allows Claude to read and execute files there.`}
        onCancel={() => setUntrustedDir(null)}
      >
        <ConfirmSelect
          cancelFirst
          focus="cancel"
          confirmLabel="Yes, trust and add server"
          cancelLabel="No, go back"
          onConfirm={() => {
            setPathTrusted(untrustedDir)
            setUntrustedDir(null)
            void create(untrustedDir)
          }}
          onCancel={() => setUntrustedDir(null)}
        />
      </Dialog>
    )
  }

  return (
    <MultiFieldForm
      title="New Remote Control Server"
      subtitle="Make a directory available on claude.ai/code and the Claude mobile app"
      fields={fields}
      values={values}
      onChange={setField}
      onSubmit={handleSubmit}
      onCancel={onCancel}
      submitLabel={busy ? 'Adding…' : 'Add server'}
    />
  )
}

function spawnModeHint(value: string): string {
  return value === 'worktree'
    ? 'Each session gets its own git worktree (requires a git repo).'
    : 'All sessions share the directory.'
}
