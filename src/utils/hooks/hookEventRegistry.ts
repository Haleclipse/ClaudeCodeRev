/**
 * Hook event → executor table, plus the per-event executors that hooks.ts
 * re-exports.
 */
import type { HookEvent } from 'src/entrypoints/agentSdkTypes.js'
import {
  executePostCompactHooks,
  executePreCompactHooks,
} from './events/compact.js'
import { executeConfigChangeHooks } from './events/configChange.js'
import {
  executeElicitationHooks,
  executeElicitationResultHooks,
} from './events/elicitation.js'
import {
  executeCwdChangedHooks,
  executeFileChangedHooks,
} from './events/fileChanged.js'
import { executeInstructionsLoadedHooks } from './events/instructionsLoaded.js'
import { executeNotificationHooks } from './events/notification.js'
import {
  executeSessionEndHooks,
  executeSessionStartHooks,
  executeSetupHooks,
  executeSubagentStartHooks,
} from './events/session.js'
import { executeStopFailureHooks, executeStopHooks } from './events/stop.js'
import {
  executeTaskCompletedHooks,
  executeTaskCreatedHooks,
  executeTeammateIdleHooks,
} from './events/teammate.js'
import {
  executePermissionDeniedHooks,
  executePermissionRequestHooks,
  executePostToolBatchHooks,
  executePostToolHooks,
  executePostToolUseFailureHooks,
  executePreToolHooks,
} from './events/toolUse.js'
import { executeUserPromptExpansionHooks } from './events/userPromptExpansion.js'
import {
  applyHookSessionTitle,
  executeUserPromptSubmitHooks,
} from './events/userPromptSubmit.js'
import {
  executeWorktreeCreateHook,
  executeWorktreeRemoveHook,
} from './events/worktree.js'

// SubagentStop shares executeStopHooks with Stop.
export const HOOK_EVENT_REGISTRY: Record<
  HookEvent,
  (...args: never[]) => unknown
> = {
  PreToolUse: executePreToolHooks,
  PostToolUse: executePostToolHooks,
  PostToolUseFailure: executePostToolUseFailureHooks,
  PostToolBatch: executePostToolBatchHooks,
  PermissionDenied: executePermissionDeniedHooks,
  PermissionRequest: executePermissionRequestHooks,
  Notification: executeNotificationHooks,
  Stop: executeStopHooks,
  SubagentStop: executeStopHooks,
  StopFailure: executeStopFailureHooks,
  TeammateIdle: executeTeammateIdleHooks,
  TaskCreated: executeTaskCreatedHooks,
  TaskCompleted: executeTaskCompletedHooks,
  UserPromptSubmit: executeUserPromptSubmitHooks,
  UserPromptExpansion: executeUserPromptExpansionHooks,
  SessionStart: executeSessionStartHooks,
  SessionEnd: executeSessionEndHooks,
  Setup: executeSetupHooks,
  SubagentStart: executeSubagentStartHooks,
  PreCompact: executePreCompactHooks,
  PostCompact: executePostCompactHooks,
  ConfigChange: executeConfigChangeHooks,
  CwdChanged: executeCwdChangedHooks,
  FileChanged: executeFileChangedHooks,
  InstructionsLoaded: executeInstructionsLoadedHooks,
  Elicitation: executeElicitationHooks,
  ElicitationResult: executeElicitationResultHooks,
  WorktreeCreate: executeWorktreeCreateHook,
  WorktreeRemove: executeWorktreeRemoveHook,
}

export {
  applyHookSessionTitle,
  executeConfigChangeHooks,
  executeCwdChangedHooks,
  executeElicitationHooks,
  executeElicitationResultHooks,
  executeFileChangedHooks,
  executeInstructionsLoadedHooks,
  executeNotificationHooks,
  executePermissionDeniedHooks,
  executePermissionRequestHooks,
  executePostCompactHooks,
  executePostToolBatchHooks,
  executePostToolHooks,
  executePostToolUseFailureHooks,
  executePreCompactHooks,
  executePreToolHooks,
  executeSessionEndHooks,
  executeSessionStartHooks,
  executeSetupHooks,
  executeStopFailureHooks,
  executeStopHooks,
  executeSubagentStartHooks,
  executeTaskCompletedHooks,
  executeTaskCreatedHooks,
  executeTeammateIdleHooks,
  executeUserPromptExpansionHooks,
  executeUserPromptSubmitHooks,
  executeWorktreeCreateHook,
  executeWorktreeRemoveHook,
}
