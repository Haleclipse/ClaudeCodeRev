/**
 * The dialogs on screen, the most recently opened one on top.
 */
import { useSyncExternalStore } from 'react'
import { createStore } from '../state/store.js'
import { createSignal } from '../utils/primitives/signal.js'
import type { DialogRequest } from './createDialogBus.js'

export type ClosedDialog =
  | { id: string; type: 'answered'; result: unknown }
  | { id: string; type: 'dismissed' }

const store = createStore<{ open: DialogRequest[] }>({ open: [] })
const closed = createSignal<[dialog: ClosedDialog]>()

export const openDialogs = {
  getState: store.getState,
  subscribe: store.subscribe,
  onClosed: closed.subscribe,
  open(dialog: DialogRequest): void {
    store.setState(state => ({ open: [...state.open, dialog] }))
  },
  answer(id: string, result: unknown): void {
    if (!removeDialog(id)) return
    closed.emit({ id, type: 'answered', result })
  },
  dismiss(id: string): void {
    if (!removeDialog(id)) return
    closed.emit({ id, type: 'dismissed' })
  },
  _resetForTests(): void {
    store.setState(() => ({ open: [] }))
  },
}

function removeDialog(id: string): boolean {
  let removed = false
  store.setState(state => {
    const open = state.open.filter(dialog => dialog.id !== id)
    if (open.length === state.open.length) return state
    removed = true
    return { open }
  })
  return removed
}

export function useTopDialog(): DialogRequest | null {
  return useSyncExternalStore(store.subscribe, getTopDialog, getTopDialog)
}

function getTopDialog(): DialogRequest | null {
  return store.getState().open.at(-1) ?? null
}
