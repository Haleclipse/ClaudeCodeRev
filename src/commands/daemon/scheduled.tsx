// The `/daemon` hub's scheduled-task views: list data, task detail and the
// new / edit form.
// Side-effect import; no visible usage.
import 'react/compiler-runtime'
import { homedir } from 'os'
import { basename, resolve } from 'path'
import React, { useState } from 'react'
// Side-effect import; no visible usage.
import '../../bootstrap/state.js'
import { Select } from '../../components/CustomSelect/select.js'
import { ConfirmSelect } from '../../components/design-system/ConfirmSelect.js'
import { Dialog } from '../../components/design-system/Dialog.js'
import {
  type FormField,
  MultiFieldForm,
} from '../../components/design-system/MultiFieldForm.js'
import { StatusIcon } from '../../components/design-system/StatusIcon.js'
import { readLiveDaemonLock } from '../../daemon/daemonLock.js'
import {
  listScheduledTasks,
  removeScheduledTask,
  SCHEDULED_PERMISSION_MODES,
  type ScheduledTask,
  upsertScheduledTask,
} from '../../daemon/workers/scheduled.js'
import { Box, Text } from '../../ink.js'
import type { LocalJSXCommandOnDone } from '../../types/command.js'
import { cronToHuman, parseScheduleInput } from '../../utils/cron.js'
import { logForDebugging } from '../../utils/debug.js'
import { errorMessage } from '../../utils/errors.js'
import { logError } from '../../utils/log.js'

type ScheduledPermissionMode = ScheduledTask['permissionMode']

export type ModelChoice = {
  label: string
  value: string
  description?: string
}

/** Expand `~` and `~/...` to the home directory. */
function expandHomeDir(path: string): string {
  if (path === '~' || path.startsWith('~/')) return homedir() + path.slice(1)
  return path
}

export async function loadScheduledTasks(): Promise<{
  tasks: ScheduledTask[]
  daemonAlive: boolean
}> {
  const [tasks, daemonAlive] = await Promise.all([
    listScheduledTasks().catch(error => {
      logError(error)
      return []
    }),
    readLiveDaemonLock()
      .then(lock => lock !== null)
      .catch(() => false),
  ])
  return { tasks, daemonAlive }
}

export function ScheduledTaskDetail({
  task,
  onBack,
  onEdit,
  onDone,
  refresh,
}: {
  task: ScheduledTask
  onBack: () => void
  onEdit: (task: ScheduledTask) => void
  onDone: LocalJSXCommandOnDone
  refresh: () => Promise<void>
}): React.ReactNode {
  'use no memo'
  const [busy, setBusy] = useState(false)
  const [confirmingRemove, setConfirmingRemove] = useState(false)

  async function toggle() {
    if (busy) return
    setBusy(true)
    try {
      await upsertScheduledTask(
        pickTaskFields({ ...task, enabled: !task.enabled }),
      )
      await refresh()
      onDone(
        `${task.enabled ? 'Disabled' : 'Enabled'} scheduled task '${task.id}'.`,
        { display: 'system' },
      )
    } catch (error) {
      logError(error)
      onDone(`Toggle failed: ${errorMessage(error)}`, { display: 'system' })
    }
  }

  async function remove() {
    if (busy) return
    setBusy(true)
    try {
      await removeScheduledTask(task.id)
      await refresh()
      onDone(`Removed scheduled task '${task.id}'.`, { display: 'system' })
    } catch (error) {
      logForDebugging(
        `Failed to remove scheduled task '${task.id}' from daemon.json: ${errorMessage(error)}`,
        { level: 'error' },
      )
      onDone(`Remove failed: ${errorMessage(error)}`, { display: 'system' })
    }
  }

  if (confirmingRemove) {
    return (
      <Dialog
        title="Remove task?"
        subtitle={`Delete '${task.id}' from daemon.json. The daemon will stop firing it on its next reconcile.`}
        onCancel={() => setConfirmingRemove(false)}
        color="error"
      >
        <ConfirmSelect
          cancelFirst
          focus="cancel"
          confirmLabel="Yes, remove"
          cancelLabel="No, cancel"
          onConfirm={() => void remove()}
          onCancel={() => setConfirmingRemove(false)}
        />
      </Dialog>
    )
  }

  const options = [
    { label: task.enabled ? 'Disable' : 'Enable', value: 'toggle' },
    { label: 'Edit', value: 'edit' },
    { label: 'Remove', value: 'remove' },
    { label: 'Back', value: 'back' },
  ]

  return (
    <Dialog title={task.id} onCancel={onBack}>
      <Box flexDirection="column" marginBottom={1}>
        <Text dimColor>
          Cron {task.cron} ({cronToHuman(task.cron)})
        </Text>
        <Text dimColor>Directory {task.directory}</Text>
        <Text dimColor>Prompt {task.prompt}</Text>
        <Text dimColor>
          Status{' '}
          <StatusIcon
            status={task.enabled ? 'success' : 'pending'}
            withSpace
          />
          {task.enabled ? 'enabled' : 'disabled'}
        </Text>
        <Text dimColor>Mode {task.permissionMode}</Text>
        {task.model && <Text dimColor>Model {task.model}</Text>}
        <Text dimColor>Timeout {task.runTimeoutMinutes}m</Text>
        <Text dimColor>Max queue {task.maxQueued}</Text>
      </Box>
      <Select
        options={options}
        isDisabled={busy}
        onChange={value => {
          if (value === 'back') return onBack()
          if (value === 'edit') return onEdit(task)
          if (value === 'remove') return setConfirmingRemove(true)
          if (value === 'toggle') return void toggle()
        }}
        onCancel={onBack}
      />
    </Dialog>
  )
}

export function ScheduledTaskForm({
  defaultDir,
  existingIds,
  prefill,
  modelOptions = [{ label: 'default', value: '' }],
  onCancel,
  onDone,
  onSaved,
}: {
  defaultDir: string
  existingIds: string[]
  prefill?: ScheduledTask
  modelOptions?: ModelChoice[]
  onCancel: () => void
  onDone: LocalJSXCommandOnDone
  onSaved: (id: string, isEdit: boolean) => Promise<void>
}): React.ReactNode {
  'use no memo'
  const isEdit = prefill !== undefined
  const takenIds = isEdit
    ? existingIds.filter(id => id !== prefill.id)
    : existingIds
  const [values, setValues] = useState<Record<string, string>>({
    prompt: prefill?.prompt ?? '',
    schedule: prefill?.cron ?? '',
    dir: prefill?.directory ?? defaultDir,
    id: prefill?.id ?? '',
    permissionMode: prefill?.permissionMode ?? 'dontAsk',
    model: prefill?.model ?? '',
  })
  const [idEdited, setIdEdited] = useState(isEdit)
  const [saving, setSaving] = useState(false)

  function setField(key: string, value: string) {
    if (key === 'id') setIdEdited(true)
    setValues(previous => {
      if (previous[key] === value) return previous
      const next = { ...previous, [key]: value }
      // The id follows the prompt and directory until it is edited.
      if (key !== 'id' && !idEdited && (key === 'prompt' || key === 'dir')) {
        next.id = buildTaskId(
          resolve(expandHomeDir(next.dir?.trim() || defaultDir)),
          next.prompt ?? '',
        )
      }
      return next
    })
  }

  const models =
    prefill?.model && !modelOptions.some(o => o.value === prefill.model)
      ? [...modelOptions, { label: prefill.model, value: prefill.model }]
      : modelOptions

  const fields: FormField[] = [
    {
      type: 'text',
      key: 'prompt',
      label: 'Prompt',
      placeholder: '/babysit-prs',
      required: true,
      hint: () => 'Sent to Claude on each fire. Slash commands work.',
    },
    {
      type: 'text',
      key: 'schedule',
      label: 'Schedule',
      placeholder: '5m, 2h, 1d  or  */15 * * * *',
      required: true,
      validate: value =>
        value.trim() === ''
          ? null
          : (parseScheduleInput(value).error ?? null),
      hint: value => {
        if (value.trim() === '') return
        const schedule = parseScheduleInput(value)
        return schedule.error
          ? undefined
          : `${schedule.human} · ${schedule.cron}`
      },
    },
    { type: 'text', key: 'dir', label: 'Directory', placeholder: defaultDir },
    {
      type: 'text',
      key: 'id',
      label: 'Id',
      validate: value => {
        const id = value.trim()
        if (id !== '' && takenIds.includes(id)) {
          return `id '${id}' is already in use`
        }
        return null
      },
      hint: () =>
        idEdited ? undefined : 'Auto-generated from prompt and directory.',
    },
    {
      type: 'select',
      key: 'permissionMode',
      label: 'Permission mode',
      options: SCHEDULED_PERMISSION_MODES.map(mode => ({
        label: mode,
        value: mode,
      })),
    },
    {
      type: 'select',
      key: 'model',
      label: 'Model',
      options: models,
      hint: value =>
        models.find(o => o.value === value)?.description ??
        (value === '' ? 'Uses your configured default model.' : undefined),
    },
  ]

  async function save() {
    if (saving) return
    setSaving(true)
    const directory = resolve(expandHomeDir(values.dir?.trim() || defaultDir))
    const schedule = parseScheduleInput(values.schedule ?? '')
    if (schedule.cron === undefined) {
      setSaving(false)
      return
    }
    const id =
      values.id?.trim() ||
      buildTaskId(directory, values.prompt?.trim() ?? '')
    const permissionMode = (values.permissionMode ??
      'dontAsk') as ScheduledPermissionMode
    const model = values.model?.trim() || undefined
    const task = {
      id,
      cron: schedule.cron,
      prompt: values.prompt!.trim(),
      directory,
      enabled: prefill?.enabled ?? true,
      permissionMode,
      runTimeoutMinutes: prefill?.runTimeoutMinutes ?? 30,
      maxQueued: prefill?.maxQueued ?? 1,
      ...(model && { model }),
    }
    try {
      if (isEdit && prefill.id !== id) await removeScheduledTask(prefill.id)
      await upsertScheduledTask(task)
      await onSaved(id, isEdit)
    } catch (error) {
      logError(error)
      onDone(`Save failed: ${errorMessage(error)}`, { display: 'system' })
    }
  }

  return (
    <MultiFieldForm
      title={isEdit ? `Edit '${prefill.id}'` : 'New Scheduled Task'}
      subtitle="Fire a prompt on a recurring schedule"
      fields={fields}
      values={values}
      onChange={setField}
      onSubmit={() => void save()}
      onCancel={onCancel}
      submitLabel={isEdit ? 'Save changes' : 'Create task'}
    />
  )
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
}

/** slug(directory name) + slug(first four words of the prompt). */
function buildTaskId(dir: string, prompt: string): string {
  const dirSlug = slugify(basename(dir))
  const promptSlug = slugify(prompt.split(/\s+/).slice(0, 4).join(' '))
  return [dirSlug, promptSlug].filter(Boolean).join('-') || 'task'
}

/** Only the fields the daemon.json task schema accepts. */
function pickTaskFields(task: ScheduledTask): ScheduledTask {
  return {
    id: task.id,
    cron: task.cron,
    prompt: task.prompt,
    directory: task.directory,
    enabled: task.enabled,
    permissionMode: task.permissionMode,
    runTimeoutMinutes: task.runTimeoutMinutes,
    maxQueued: task.maxQueued,
    ...(task.model && { model: task.model }),
  }
}
