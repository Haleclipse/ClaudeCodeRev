import {
  getIsRemoteMode,
  setMainLoopModelOverride,
} from '../bootstrap/state.js'
import { setRespawnFlag } from '../jobs/state.js'
import { isBackgroundTask } from '../tasks/types.js'
import {
  clearApiKeyHelperCache,
  clearAwsCredentialsCache,
  clearGcpCredentialsCache,
  resetAwsAuthRefreshCooldown,
} from '../utils/auth.js'
import {
  checkHasTrustDialogAccepted,
  getGlobalConfig,
  saveGlobalConfig,
} from '../utils/config.js'
import { logForDebugging } from '../utils/debug.js'
import { isEffortLevel } from '../utils/effort.js'
import { toError } from '../utils/errors.js'
import { applyConfigEnvironmentVariables } from '../utils/managedEnv.js'
import { getDefaultMainLoopModel } from '../utils/model/model.js'
import {
  permissionModeFromString,
  toExternalPermissionMode,
} from '../utils/permissions/PermissionMode.js'
import type {
  SessionExternalMetadata,
  SessionInternalMetadata,
  SessionState,
} from '../utils/sessionState.js'
import { setUserSetting } from '../utils/settings/configSettings.js'
import {
  getSettingsForSource,
  updateSettingsForSource,
} from '../utils/settings/settings.js'
import type { AppState } from './AppStateStore.js'

// Inverse of the push below — restore on worker restart.
export function externalMetadataToAppState(
  metadata: SessionExternalMetadata,
): (prev: AppState) => AppState {
  return prev => ({
    ...prev,
    ...(typeof metadata.permission_mode === 'string' && {
      toolPermissionContext: {
        ...prev.toolPermissionContext,
        mode: permissionModeFromString(metadata.permission_mode),
      },
    }),
    ...(typeof metadata.is_ultraplan_mode === 'boolean' && {
      isUltraplanMode: metadata.is_ultraplan_mode,
    }),
  })
}

// Restores the session-level allow rules on worker restart.
export function internalMetadataToAppState(
  metadata: SessionInternalMetadata,
): (prev: AppState) => AppState {
  const rules = metadata.session_allow_rules
  if (!Array.isArray(rules)) return prev => prev
  const sessionRules = rules.filter(
    rule => typeof rule === 'string' && !rule.startsWith('mcp__'),
  )
  if (sessionRules.length === 0) return prev => prev
  return prev => ({
    ...prev,
    toolPermissionContext: {
      ...prev.toolPermissionContext,
      alwaysAllowRules: {
        ...prev.toolPermissionContext.alwaysAllowRules,
        session: sessionRules,
      },
    },
  })
}

export function onChangeAppState(
  {
    newState,
    oldState,
  }: {
    newState: AppState
    oldState: AppState
  },
  sessionState?: SessionState,
) {
  // toolPermissionContext.mode — single choke point for CCR/SDK mode sync.
  //
  // Prior to this block, mode changes were relayed to CCR by only 2 of 8+
  // mutation paths: a bespoke setAppState wrapper in print.ts (headless/SDK
  // mode only) and a manual notify in the set_permission_mode handler.
  // Every other path — Shift+Tab cycling, ExitPlanModePermissionRequest
  // dialog options, the /plan slash command, rewind, the REPL bridge's
  // onSetPermissionMode — mutated AppState without telling
  // CCR, leaving external_metadata.permission_mode stale and the web UI out
  // of sync with the CLI's actual mode.
  //
  // Hooking the diff here means ANY setAppState call that changes the mode
  // notifies CCR (via sessionState.notifyMetadataChanged → ccrClient.reportMetadata)
  // and the SDK status stream (via sessionState.notifyPermissionModeChanged →
  // registered in print.ts). The scattered callsites above need zero changes.
  const prevMode = oldState.toolPermissionContext.mode
  const newMode = newState.toolPermissionContext.mode
  if (prevMode !== newMode) {
    // CCR external_metadata must not receive internal-only mode names
    // (bubble, ungated auto). Externalize first — and skip
    // the CCR notify if the EXTERNAL mode didn't change (e.g.,
    // default→bubble→default is noise from CCR's POV since both
    // externalize to 'default'). The SDK channel (notifyPermissionModeChanged)
    // passes raw mode; its listener in print.ts applies its own filter.
    const prevExternal = toExternalPermissionMode(prevMode)
    const newExternal = toExternalPermissionMode(newMode)
    if (prevExternal !== newExternal) {
      // Ultraplan = first plan cycle only. The initial control_request
      // sets mode and isUltraplanMode atomically, so the flag's
      // transition gates it. null per RFC 7396 (removes the key).
      const isUltraplan =
        newExternal === 'plan' &&
        newState.isUltraplanMode &&
        !oldState.isUltraplanMode
          ? true
          : null
      sessionState?.notifyMetadataChanged({
        permission_mode: newExternal,
        is_ultraplan_mode: isUltraplan,
      })
    }
    sessionState?.notifyPermissionModeChanged(newMode)
    void setRespawnFlag('--permission-mode', [], newMode)
  }

  // Report changes of the running shell and monitor tasks
  if (sessionState && newState.tasks !== oldState.tasks) {
    const prevTasks = getRunningShellTasks(oldState)
    const nextTasks = getRunningShellTasks(newState)
    if (
      prevTasks.length !== nextTasks.length ||
      nextTasks.some((task, i) => task.task_id !== prevTasks[i]?.task_id)
    ) {
      sessionState.notifyInternalMetadataChanged({
        running_background_tasks: nextTasks,
      })
    }
  }

  // Report changes of the session-level allow rules, without the mcp__ ones
  const prevSessionRules = oldState.toolPermissionContext.alwaysAllowRules.session
  const newSessionRules = newState.toolPermissionContext.alwaysAllowRules.session
  if (prevSessionRules !== newSessionRules) {
    const rules = newSessionRules?.filter(rule => !rule.startsWith('mcp__'))
    sessionState?.notifyInternalMetadataChanged({
      session_allow_rules: rules?.length ? rules : null,
    })
  }

  // mainLoopModel: persist the choice to user settings. A model set in project
  // or local settings would win on the next start, so a different choice is
  // also written to local settings; otherwise a local value is removed.
  // Nothing is persisted in a --remote session.
  if (newState.mainLoopModel !== oldState.mainLoopModel) {
    const model = newState.mainLoopModel
    if (!getIsRemoteMode()) {
      updateSettingsForSource('userSettings', { model: model ?? undefined })
      const projectModel = getSettingsForSource('projectSettings')?.model
      const localModel = getSettingsForSource('localSettings')?.model
      if (
        model !== null &&
        (projectModel !== undefined || localModel !== undefined) &&
        model !== projectModel
      ) {
        updateSettingsForSource('localSettings', { model })
      } else if (localModel !== undefined) {
        updateSettingsForSource('localSettings', { model: undefined })
      }
    }
    setMainLoopModelOverride(model)
    sessionState?.notifyMetadataChanged({
      model: model ?? getDefaultMainLoopModel(),
    })
    void setRespawnFlag('--model', ['-m'], model)
  }

  if (newState.effortValue !== oldState.effortValue) {
    sessionState?.notifyMetadataChanged({
      effort_level:
        newState.effortValue == null ? null : String(newState.effortValue),
    })
    const effort = newState.effortValue
    if (effort === undefined) {
      void setRespawnFlag('--effort', [], null)
    } else if (isEffortLevel(String(effort))) {
      void setRespawnFlag('--effort', [], String(effort))
    }
  }

  // expandedView → persist as showExpandedTodos + showSpinnerTree for backwards compat
  if (newState.expandedView !== oldState.expandedView) {
    const showExpandedTodos = newState.expandedView === 'tasks'
    const showSpinnerTree = newState.expandedView === 'teammates'
    saveGlobalConfig(current => {
      if (
        current.showExpandedTodos === showExpandedTodos &&
        current.showSpinnerTree === showSpinnerTree
      ) {
        return current
      }
      return { ...current, showExpandedTodos, showSpinnerTree }
    })
  }

  // verbose → persist to user settings
  if (newState.verbose !== oldState.verbose) {
    setUserSetting('verbose', newState.verbose)
  }

  // tungstenPanelVisible (ant-only tmux panel sticky toggle)
  if (process.env.USER_TYPE === 'ant') {
    if (
      newState.tungstenPanelVisible !== oldState.tungstenPanelVisible &&
      newState.tungstenPanelVisible !== undefined &&
      getGlobalConfig().tungstenPanelVisible !== newState.tungstenPanelVisible
    ) {
      const tungstenPanelVisible = newState.tungstenPanelVisible
      saveGlobalConfig(current => ({ ...current, tungstenPanelVisible }))
    }
  }

  // settings: clear auth-related caches when settings change
  // This ensures apiKeyHelper and AWS/GCP credential changes take effect immediately
  if (newState.settings !== oldState.settings) {
    try {
      clearApiKeyHelperCache()
      clearAwsCredentialsCache()
      resetAwsAuthRefreshCooldown()
      clearGcpCredentialsCache()

      // Re-apply environment variables when settings.env changes, once the
      // workspace is trusted
      // This is additive-only: new vars are added, existing may be overwritten, nothing is deleted
      if (
        newState.settings.env !== oldState.settings.env &&
        checkHasTrustDialogAccepted()
      ) {
        applyConfigEnvironmentVariables()
      }
    } catch (error) {
      logForDebugging(
        `Failed to apply settings change (clear auth caches / re-apply env): ${toError(error).message}`,
        { level: 'error' },
      )
    }
  }
}

function getRunningShellTasks(
  state: AppState,
): NonNullable<SessionInternalMetadata['running_background_tasks']> {
  return Object.values(state.tasks)
    .filter(
      task =>
        isBackgroundTask(task) &&
        (task.type === 'local_bash' || task.type === 'monitor_mcp'),
    )
    .map(task => ({ task_id: task.id, description: task.description }))
}
