/**
 * Contract of the exit plan mode dialog (plan approval). The payload carries
 * the plan besides the permission prompt fields.
 */
import { z } from 'zod/v4'
import { lazySchema } from '../utils/lazySchema.js'
import { defineDialogContract } from './dialogContract.js'
import type {
  ExitPlanModePermissionPayload,
  PermissionDialogResult,
} from './permissionPromptPayload.js'

export const exitPlanModePermissionDialog = defineDialogContract({
  kind: 'permission_exit_plan_mode_v2',
  payload: lazySchema(() =>
    z.custom<ExitPlanModePermissionPayload>(
      value =>
        typeof value === 'object' &&
        value !== null &&
        'requestId' in value &&
        'toolName' in value &&
        'permissionResult' in value &&
        'plan' in value,
    ),
  ),
  result: lazySchema(() =>
    z.custom<PermissionDialogResult>(
      value => typeof value === 'object' && value !== null && 'behavior' in value,
    ),
  ),
  default: { behavior: 'cancelled' } as PermissionDialogResult,
})
