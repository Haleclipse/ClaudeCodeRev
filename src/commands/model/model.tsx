import chalk from 'chalk'
import * as React from 'react'
import { useEffect, useRef, useState } from 'react'
import {
  getIsRemoteMode,
  getTotalOutputTokens,
} from '../../bootstrap/state.js'
import type { CommandResultDisplay } from '../../commands.js'
import { CacheMissWarningDialog } from '../../components/CacheMissWarningDialog.js'
import { ModelPicker } from '../../components/ModelPicker.js'
import { COMMON_HELP_ARGS, COMMON_INFO_ARGS } from '../../constants/xml.js'
import { useNotifications } from '../../context/notifications.js'
import '../../ink.js'
import {
  getRemoteSessionHandle,
  isWritableRemoteSession,
} from '../../remote/remoteSessionHandle.js'
import {
  logFeatureBad,
  logFeatureOk,
} from '../../services/analytics/featureHealth.js'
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
import {
  type EffortLevel,
  persistEffortLevel,
  shouldConfirmEffortChange,
} from '../../utils/effort.js'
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
  setDefaultModel,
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
  const effortValue = useAppState(s => s.effortValue)
  const cacheMissAckedAtOutputTokens = useAppState(
    s => s.cacheMissAckedAtOutputTokens,
  )
  const setAppState = useSetAppState()
  const { addNotification } = useNotifications()
  const [pendingSwitch, setPendingSwitch] = useState<{
    model: string | null
    effort: EffortLevel | undefined
    kind: 'model' | 'effort'
  } | null>(null)
  // Set when the picker's "set as default" key saved the model being selected
  const savedAsDefaultRef = useRef(false)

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
    const resolvedModel = resolveModelForCompare(model)
    const outputTokens = getTotalOutputTokens()
    // Confirm only when there is cached output since the last confirmation
    if (outputTokens > 0 && outputTokens !== cacheMissAckedAtOutputTokens) {
      if (
        resolvedModel !==
        resolveModelForCompare(mainLoopModelForSession ?? mainLoopModel)
      ) {
        setPendingSwitch({ model, effort, kind: 'model' })
        return
      }
      if (
        effort !== undefined &&
        shouldConfirmEffortChange(
          effort,
          effortValue,
          resolvedModel,
          cacheMissAckedAtOutputTokens,
        )
      ) {
        setPendingSwitch({ model, effort, kind: 'effort' })
        return
      }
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
    // The picker leaves the settings alone, so a toggled effort is saved here,
    // once the switch is certain
    if (effort !== undefined) persistEffortLevel(effort)
    setAppState(prev => ({
      ...prev,
      mainLoopModel: model,
      mainLoopModelForSession: null,
      ...(effort !== undefined && { effortValue: effort }),
    }))
    logFeatureOk('model_switch')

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

    let message = `Set model to ${chalk.bold(renderModelLabel(model))}${savedAsDefaultRef.current ? ' and saved as default' : ' for this session'}`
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
      message += ` · Draws from usage credits`
    }

    if (wasFastModeToggledOn === false) {
      // Fast mode was toggled off, show suffix after the usage credits one
      message += ` · Fast mode OFF`
    }

    onDone(message)
  }

  if (pendingSwitch) {
    return (
      <CacheMissWarningDialog
        kind={pendingSwitch.kind}
        model={pendingSwitch.model}
        effort={pendingSwitch.effort}
        onConfirm={() =>
          applyModelSelection(pendingSwitch.model, pendingSwitch.effort)
        }
        onCancel={() => {
          setPendingSwitch(null)
          savedAsDefaultRef.current = false
        }}
      />
    )
  }

  const picker = (
    <ModelPicker
      initial={mainLoopModel}
      sessionModel={mainLoopModelForSession}
      onSelect={handleSelect}
      onSetDefault={m => {
        setDefaultModel(m)
        savedAsDefaultRef.current = true
      }}
      onCancel={handleCancel}
      isStandaloneCommand
      skipSettingsWrite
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
          logFeatureOk('model_switch')
          onDone(`Set model to ${chalk.bold(renderModelLabel(model))}`)
        })
        .catch(error => {
          logForDebugging(
            `[remote] set_model rejected: ${errorMessage(error)}`,
          )
          logFeatureBad('model_switch', 'remote_rejected')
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
