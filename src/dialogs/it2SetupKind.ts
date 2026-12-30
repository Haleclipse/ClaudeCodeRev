/**
 * Contract of the iTerm2 setup dialog shown before spawning teammate panes.
 */
import { z } from 'zod/v4'
import { lazySchema } from '../utils/lazySchema.js'
import { defineDialogContract } from './dialogContract.js'

export type It2SetupResult = 'installed' | 'use-tmux' | 'cancelled'

export const it2SetupDialog = defineDialogContract({
  kind: 'it2_setup',
  payload: lazySchema(() => z.object({ tmuxAvailable: z.boolean() })),
  result: lazySchema(() => z.enum(['installed', 'use-tmux', 'cancelled'])),
  default: 'cancelled' as It2SetupResult,
})
