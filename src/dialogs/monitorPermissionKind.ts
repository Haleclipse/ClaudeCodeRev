/**
 * Contract of the Monitor permission dialog.
 */
import { z } from 'zod/v4'
import { lazySchema } from '../utils/lazySchema.js'
import { defineDialogContract } from './dialogContract.js'
import type {
  PermissionDialogResult,
  MonitorPermissionPayload,
} from './permissionPromptPayload.js'

export const monitorPermissionDialog = defineDialogContract({
  kind: 'permission_monitor',
  payload: lazySchema(() =>
    z.custom<MonitorPermissionPayload>(
      value =>
        typeof value === 'object' &&
        value !== null &&
        'requestId' in value &&
        'toolName' in value &&
        'permissionResult' in value &&
        'intervalMs' in value,
    ),
  ),
  result: lazySchema(() =>
    z.custom<PermissionDialogResult>(
      value => typeof value === 'object' && value !== null && 'behavior' in value,
    ),
  ),
  default: { behavior: 'cancelled' } as PermissionDialogResult,
})
