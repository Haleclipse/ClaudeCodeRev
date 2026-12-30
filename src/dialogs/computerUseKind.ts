/**
 * Contract of the computer use approval dialog.
 */
import {
  type CuPermissionRequest,
  type CuPermissionResponse,
  DEFAULT_GRANT_FLAGS,
} from '@ant/computer-use-mcp'
import { z } from 'zod/v4'
import { lazySchema } from '../utils/lazySchema.js'
import { defineDialogContract } from './dialogContract.js'

export const computerUseApprovalDialog = defineDialogContract({
  kind: 'computer_use_approval',
  payload: lazySchema(() =>
    z.custom<CuPermissionRequest>(
      value => typeof value === 'object' && value !== null,
    ),
  ),
  result: lazySchema(() =>
    z.custom<CuPermissionResponse>(
      value => typeof value === 'object' && value !== null,
    ),
  ),
  default: {
    granted: [],
    denied: [],
    flags: DEFAULT_GRANT_FLAGS,
  } as CuPermissionResponse,
})
