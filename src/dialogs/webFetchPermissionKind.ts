/**
 * Contract of the WebFetch permission dialog.
 */
import { z } from 'zod/v4'
import { lazySchema } from '../utils/lazySchema.js'
import { defineDialogContract } from './dialogContract.js'
import type {
  PermissionDialogResult,
  WebFetchPermissionPayload,
} from './permissionPromptPayload.js'

export const webFetchPermissionDialog = defineDialogContract({
  kind: 'permission_webfetch',
  payload: lazySchema(() =>
    z.custom<WebFetchPermissionPayload>(
      value =>
        typeof value === 'object' &&
        value !== null &&
        'requestId' in value &&
        'toolName' in value &&
        'permissionResult' in value &&
        'hostname' in value,
    ),
  ),
  result: lazySchema(() =>
    z.custom<PermissionDialogResult>(
      value => typeof value === 'object' && value !== null && 'behavior' in value,
    ),
  ),
  default: { behavior: 'cancelled' } as PermissionDialogResult,
})
