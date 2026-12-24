import chalk from 'chalk'
import * as React from 'react'
import { useEffect, useState } from 'react'
import {
  getIsRemoteMode,
  getTotalOutputTokens,
} from '../../bootstrap/state.js'
import type { CommandResultDisplay } from '../../commands.js'
import { ConfirmSelect } from '../../components/design-system/ConfirmSelect.js'
import { Dialog } from '../../components/design-system/Dialog.js'
import { ModelPicker } from '../../components/ModelPicker.js'
import { COMMON_HELP_ARGS, COMMON_INFO_ARGS } from '../../constants/xml.js'
import { useNotifications } from '../../context/notifications.js'
import { Box, Text } from '../../ink.js'
import {
  getRemoteSessionHandle,
  isWritableRemoteSession,
} from '../../remote/remoteSessionHandle.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import {
  useAppState,
  useAppStateStore,
  useSetAppState,
} from '../../state/appStoreContext.js'
import type { LocalJSXCommandCall } from '../../types/command.js'
import { logForDebugging } from '../../utils/debug.js'
import type { EffortLevel } from '../../utils/effort.js'
import { errorMessage } from '../../utils/errors.js'
import { isBilledAsExtraUsage } from '../../utils/extraUsage.js'
import {
  clearFastModeCooldown,
  isFastModeAvailable,
  isFastModeEnabled,
  isFastModeSupportedByModel,
} from '../../utils/fastMode.js'
import { getModelDeprecationWarning } from '../../utils/model/deprecation.js'
import {
  getDefaultMainLoopModelSetting,
  isOpus1mMergeEnabled,
  parseUserSpecifiedModel,
} from '../../utils/model/model.js'
import {
  formatCurrentModelMessage,
  renderModelLabel,
  setModelFromArg,
} from './setModel.js'

function ModelPickerWrapper({
  onDone,
}: {
  onDone: (
    result?: string,
    options?: { display?: CommandResultDisplay },
  ) => void
}): React.ReactNode {
  const mainLoopModel = useAppState(s => s.mainLoopModel)
  const mainLoopModelForSession = useAppState(s => s.mainLoopModelForSession)
  const isFastMode = useAppState(s => s.fastMode)
  const setAppState = useSetAppState()
  const { addNotification } = useNotifications()
  const [pendingSwitch, setPendingSwitch] = useState<{
    model: string | null
    effort: EffortLevel | undefined
  } | null>(null)

  function handleCancel(): void {
    logEvent('tengu_model_command_menu', {
      action:
        'cancel' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    const displayModel = renderModelLabel(mainLoopModel)
    onDone(`Kept model as ${chalk.bold(displayModel)}`, {
      display: 'system',
    })
  }

  function handleSelect(
    model: string | null,
    effort: EffortLevel | undefined,
  ): void {
    if (
      getTotalOutputTokens() > 0 &&
      resolveModelForCompare(model) !==
        resolveModelForCompare(mainLoopModelForSession ?? mainLoopModel)
    ) {
      setPendingSwitch({ model, effort })
      return
    }
    applyModelSelection(model, effort)
  }

  function applyModelSelection(
    model: string | null,
    effort: EffortLevel | undefined,
  ): void {
    logEvent('tengu_model_command_menu', {
      action:
        model as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      from_model:
        mainLoopModel as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      to_model:
        model as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    setAppState(prev => ({
      ...prev,
      mainLoopModel: model,
      mainLoopModelForSession: null,
    }))

    const deprecationWarning = getModelDeprecationWarning(model)
    if (deprecationWarning) {
      addNotification({
        key: 'model-deprecation-warning',
        text: deprecationWarning,
        color: 'warning',
        priority: 'immediate',
        invalidates: ['model-deprecation-warning'],
      })
    }

    let message = `Set model to ${chalk.bold(renderModelLabel(model))}`
    if (effort !== undefined) {
      message += ` with ${chalk.bold(effort)} effort`
    }

    // Turn off fast mode if switching to unsupported model
    let wasFastModeToggledOn = undefined
    if (isFastModeEnabled()) {
      clearFastModeCooldown()
      if (!isFastModeSupportedByModel(model) && isFastMode) {
        setAppState(prev => ({
          ...prev,
          fastMode: false,
        }))
        wasFastModeToggledOn = false
        // Do not update fast mode in settings since this is an automatic downgrade
      } else if (
        isFastModeSupportedByModel(model) &&
        isFastModeAvailable() &&
        isFastMode
      ) {
        message += ` · Fast mode ON`
        wasFastModeToggledOn = true
      }
    }

    if (
      isBilledAsExtraUsage(
        model,
        wasFastModeToggledOn === true,
        isOpus1mMergeEnabled(),
      )
    ) {
      message += ` · Billed as extra usage`
    }

    if (wasFastModeToggledOn === false) {
      // Fast mode was toggled off, show suffix after extra usage billing
      message += ` · Fast mode OFF`
    }

    onDone(message)
  }

  if (pendingSwitch) {
    return (
      <CacheMissWarningDialog
        toModel={pendingSwitch.model}
        onConfirm={() =>
          applyModelSelection(pendingSwitch.model, pendingSwitch.effort)
        }
        onCancel={() => setPendingSwitch(null)}
      />
    )
  }

  const picker = (
    <ModelPicker
      initial={mainLoopModel}
      sessionModel={mainLoopModelForSession}
      onSelect={handleSelect}
      onCancel={handleCancel}
      isStandaloneCommand
      showFastModeNotice={
        isFastModeEnabled() &&
        isFastMode &&
        isFastModeSupportedByModel(mainLoopModel) &&
        isFastModeAvailable()
      }
    />
  )
  return picker
}

function SetModelAndClose({
  args,
  onDone,
}: {
  args: string
  onDone: (
    result?: string,
    options?: { display?: CommandResultDisplay },
  ) => void
}): React.ReactNode {
  const store = useAppStateStore()
  const setAppState = useSetAppState()
  const { addNotification } = useNotifications()

  useEffect(() => {
    // A writable remote session owns its model; ask it to switch
    const remote = getRemoteSessionHandle()
    if (remote && isWritableRemoteSession()) {
      const model = args === 'default' ? null : args
      void remote
        .sendControlRequest({
          subtype: 'set_model',
          model: model ?? undefined,
        })
        .then(() => {
          setAppState(prev => ({
            ...prev,
            mainLoopModel: model,
            mainLoopModelForSession: null,
          }))
          onDone(`Set model to ${chalk.bold(renderModelLabel(model))}`)
        })
        .catch(error => {
          logForDebugging(
            `[remote] set_model rejected: ${errorMessage(error)}`,
          )
          onDone(`Remote session couldn't switch to ${args}`, {
            display: 'system',
          })
        })
      return
    }
    void setModelFromArg(args, () => store.getState(), setAppState).then(
      result => {
        if (result.ok) {
          const deprecationWarning = getModelDeprecationWarning(args)
          if (deprecationWarning) {
            addNotification({
              key: 'model-deprecation-warning',
              text: deprecationWarning,
              color: 'warning',
              priority: 'immediate',
              invalidates: ['model-deprecation-warning'],
            })
          }
        }
        onDone(result.message, result.ok ? undefined : { display: 'system' })
      },
    )
  }, [args, onDone, setAppState, store, addNotification])

  return null
}

export function CacheMissWarningDialog({
  toModel,
  onConfirm,
  onCancel,
}: {
  toModel: string | null
  onConfirm: () => void
  onCancel: () => void
}): React.ReactNode {
  return (
    <Dialog
      title="Switch model?"
      subtitle="Your next response will be slower and use more tokens"
      color="warning"
      onCancel={onCancel}
      hideInputGuide
    >
      <Box flexDirection="column" gap={1}>
        <Text>
          This conversation is cached for the current model. Switching to{' '}
          <Text bold>{renderModelLabel(toModel)}</Text> means the full history
          gets re-read on your next message.
        </Text>
        <ConfirmSelect
          confirmLabel={`Yes, switch to ${renderModelLabel(toModel)}`}
          cancelLabel="No, go back"
          onConfirm={onConfirm}
          onCancel={onCancel}
        />
      </Box>
    </Dialog>
  )
}

// Normalizes a model setting so the picked model and the session's current
// model can be compared as the same underlying model.
function resolveModelForCompare(model: string | null): string {
  return parseUserSpecifiedModel(model ?? getDefaultMainLoopModelSetting())
}

function ShowModelAndClose({
  onDone,
}: {
  onDone: (result?: string) => void
}): React.ReactNode {
  const mainLoopModel = useAppState(s => s.mainLoopModel)
  const mainLoopModelForSession = useAppState(s => s.mainLoopModelForSession)
  const effortValue = useAppState(s => s.effortValue)
  onDone(
    formatCurrentModelMessage(
      { mainLoopModel, mainLoopModelForSession, effortValue },
      chalk.bold,
    ),
  )
  return null
}

export const call: LocalJSXCommandCall = async (onDone, _context, args) => {
  args = args?.trim() || ''
  if (COMMON_INFO_ARGS.includes(args)) {
    logEvent('tengu_model_command_inline_help', {
      args: args as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    return <ShowModelAndClose onDone={onDone} />
  }
  if (COMMON_HELP_ARGS.includes(args)) {
    onDone(
      'Run /model to open the model selection menu, or /model [modelName] to set the model.',
      { display: 'system' },
    )
    return
  }

  if (args) {
    logEvent('tengu_model_command_inline', {
      args: args as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    return <SetModelAndClose args={args} onDone={onDone} />
  }

  if (getIsRemoteMode()) {
    onDone(
      'Model picker shows local options in remote sessions — pass a model name, e.g. /model sonnet',
      { display: 'system' },
    )
    return
  }

  return <ModelPickerWrapper onDone={onDone} />
}
