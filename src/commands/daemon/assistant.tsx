// The `/daemon` hub's assistant views: detail and install wizard.
// Side-effect import; no visible usage.
import 'react/compiler-runtime'
import { stat, unlink } from 'fs/promises'
import { homedir } from 'os'
import { basename, join, resolve } from 'path'
import React, { useState } from 'react'
import { scaffoldAssistant } from '../../assistant/install.js'
import { getOriginalCwd } from '../../bootstrap/state.js'
import { clearBridgePointer } from '../../bridge/bridgePointer.js'
import { Select } from '../../components/CustomSelect/select.js'
import { ConfirmSelect } from '../../components/design-system/ConfirmSelect.js'
import { Dialog } from '../../components/design-system/Dialog.js'
import {
  type FormField,
  MultiFieldForm,
} from '../../components/design-system/MultiFieldForm.js'
import { StatusIcon } from '../../components/design-system/StatusIcon.js'
// Side-effect import; no visible usage.
import '../../daemon/daemonConfig.js'
import '../../daemon/daemonLock.js'
import '../../daemon/files.js'
import {
  removeAssistantEntry,
  upsertAssistantEntry,
} from '../../daemon/workers/assistant.js'
import { Box, Text } from '../../ink.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import type { LocalJSXCommandOnDone } from '../../types/command.js'
import { isPathTrusted } from '../../utils/config.js'
import { logForDebugging } from '../../utils/debug.js'
import { errorMessage, isENOENT } from '../../utils/errors.js'
import { isDirEmpty } from '../../utils/file.js'
// Side-effect import; no visible usage.
import '../../utils/json.js'
import { logError } from '../../utils/log.js'
import { expandTilde } from '../../utils/permissions/pathValidation.js'

export type AssistantInfo = {
  dir: string
  name: string
  isRunning: boolean
  sessionId?: string
}

/**
 * Where the install wizard starts: the original cwd when it is empty, else
 * ~/code/assistant when that does not exist yet, else the cwd.
 */
export async function getDefaultInstallDir(): Promise<string> {
  const cwd = getOriginalCwd()
  if (isDirEmpty(cwd)) return cwd
  const candidate = join(homedir(), 'code', 'assistant')
  try {
    await stat(candidate)
  } catch (e) {
    if (isENOENT(e)) return candidate
    logForDebugging(
      `Failed to stat candidate install dir ${candidate}: ${errorMessage(e)}`,
      { level: 'error' },
    )
  }
  return cwd
}

export function AssistantDetail({
  assistant,
  canGoBack,
  onBack,
  onDone,
  refresh,
}: {
  assistant: AssistantInfo
  canGoBack: boolean
  onBack: () => void
  onDone: LocalJSXCommandOnDone
  refresh: () => Promise<void>
}): React.ReactNode {
  'use no memo'
  const [busy, setBusy] = useState(false)
  const [confirmingClear, setConfirmingClear] = useState(false)

  async function run(action: string) {
    if (busy) return
    setBusy(true)
    try {
      if (action === 'clear') {
        await clearBridgePointer(assistant.dir)
        try {
          await unlink(
            join(assistant.dir, '.claude', 'assistant-daemon-state.json'),
          )
        } catch (e) {
          if (!isENOENT(e)) throw e
        }
        onDone(
          `Cleared conversation history for ${assistant.name}. The change takes effect the next time the background server starts.`,
          { display: 'system' },
        )
      } else if (action === 'uninstall') {
        await removeAssistantEntry(assistant.dir)
        await refresh()
        onDone(
          `Removed ${assistant.name}. The .claude/ directory in ${assistant.dir} was left in place.`,
          { display: 'system' },
        )
      } else {
        onDone(
          'The background server picks up config changes automatically — no restart needed.',
          { display: 'system' },
        )
      }
    } catch (e) {
      logError(e)
      onDone(`Action failed: ${errorMessage(e)}`, { display: 'system' })
    }
  }

  if (confirmingClear) {
    return (
      <Dialog
        title="Clear conversation history?"
        subtitle={`This will permanently discard the conversation history for ${assistant.name} and start a fresh session.`}
        onCancel={() => setConfirmingClear(false)}
        color="error"
      >
        <ConfirmSelect
          cancelFirst
          focus="cancel"
          confirmLabel="Yes, clear history"
          cancelLabel="No, cancel"
          onConfirm={() => void run('clear')}
          onCancel={() => setConfirmingClear(false)}
        />
      </Dialog>
    )
  }

  const options = [
    { label: 'Restart', value: 'restart' },
    { label: 'Uninstall', value: 'uninstall' },
    { label: 'Clear conversation history', value: 'clear' },
    ...(canGoBack ? [{ label: 'Back', value: 'back' }] : []),
  ]

  return (
    <Dialog
      title={assistant.name}
      onCancel={canGoBack ? onBack : () => onDone()}
    >
      <Box flexDirection="column" marginBottom={1}>
        <Text dimColor>Directory {assistant.dir}</Text>
        <Text dimColor>
          Status{'    '}
          <StatusIcon
            status={assistant.isRunning ? 'success' : 'pending'}
            withSpace
          />
          {assistant.isRunning ? 'running' : 'not running'}
        </Text>
        <Text dimColor>
          Session{'   '}
          {assistant.sessionId ?? '—'}
        </Text>
      </Box>
      <Select
        options={options}
        isDisabled={busy}
        onChange={value => {
          if (value === 'back') return onBack()
          if (value === 'clear') return setConfirmingClear(true)
          void run(value)
        }}
        onCancel={canGoBack ? onBack : () => onDone()}
      />
    </Dialog>
  )
}

const PERMISSION_MODE_OPTIONS = [
  { label: 'auto (recommended)', value: 'auto' },
  { label: 'default', value: 'default' },
]

export function NewAssistantWizard({
  defaultDir,
  onCancel,
  onError,
  onInstalled,
}: {
  defaultDir: string
  onCancel: () => void
  onError?: (message: string) => void
  onInstalled: (dir: string, sessionId?: string) => void
}): React.ReactNode {
  'use no memo'
  const [values, setValues] = useState<Record<string, string>>({
    dir: defaultDir,
    name: '',
    permissionMode: 'auto',
    model: '',
  })
  const [installing, setInstalling] = useState(false)

  function setField(key: string, value: string) {
    setValues(previous =>
      previous[key] === value ? previous : { ...previous, [key]: value },
    )
  }

  const fields: FormField[] = [
    {
      type: 'text',
      key: 'dir',
      label: 'Directory',
      placeholder: defaultDir,
      required: true,
      hint: () => 'Install into a new, empty directory.',
    },
    {
      type: 'text',
      key: 'name',
      label: 'Name',
      placeholder: 'auto',
      hint: (value, all) =>
        value.trim() === ''
          ? basename(resolve(expandTilde(all.dir?.trim() || defaultDir)))
          : 'Shown in the mobile app and other Claude surfaces.',
    },
    {
      type: 'select',
      key: 'permissionMode',
      label: 'Permission mode',
      options: PERMISSION_MODE_OPTIONS,
    },
    { type: 'text', key: 'model', label: 'Model', placeholder: 'default' },
  ]

  async function install() {
    if (installing) return
    setInstalling(true)
    const dir = resolve(expandTilde(values.dir!.trim()))
    const name = values.name?.trim() || basename(dir)
    const permissionMode = values.permissionMode ?? 'auto'
    const model = values.model?.trim() || null
    try {
      if (!isPathTrusted(dir)) {
        throw new Error(
          `${dir} is not a trusted directory. Run \`claude\` there once and accept the trust dialog, then retry.`,
        )
      }
      await scaffoldAssistant(dir, {
        permissionMode,
        assistantName: name,
        model,
      })
      await upsertAssistantEntry(dir, undefined, name)
      logEvent('tengu_assistant_install', {
        interactive: true,
        permission_mode:
          permissionMode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      onInstalled(dir, undefined)
    } catch (e) {
      logForDebugging(
        `Assistant install failed for ${dir}: ${errorMessage(e)}`,
        { level: 'error' },
      )
      setInstalling(false)
      if (onError) onError(errorMessage(e))
      else onCancel()
    }
  }

  return (
    <MultiFieldForm
      title="New Assistant"
      subtitle="Install a daemonized assistant"
      fields={fields}
      values={values}
      onChange={setField}
      onSubmit={() => void install()}
      onCancel={onCancel}
      submitLabel={installing ? 'Installing…' : 'Install'}
    />
  )
}
