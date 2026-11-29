import { useMemo } from 'react'
import {
  createTaskRegistry,
  type TaskRegistry,
} from '../utils/task/framework.js'
import { useAppStateStore } from '../state/appStoreContext.js'

/**
 * Task registry bound to the AppState store, stable for the store's lifetime.
 */
export function useTaskRegistry(): TaskRegistry {
  const store = useAppStateStore()
  return useMemo(
    () => createTaskRegistry(() => store.getState(), store.setState),
    [store],
  )
}
