import { type RefObject, useContext, useSyncExternalStore } from 'react'
import AppContext from '../components/AppContext.js'
import type { DOMElement } from '../dom.js'

const noopSubscribe = () => () => {}

/** Whether document focus is on the element held by `ref` or inside it. */
export function useHasFocus(ref: RefObject<DOMElement | null>): boolean {
  const { focusManager } = useContext(AppContext)
  return useSyncExternalStore(
    focusManager?.subscribe ?? noopSubscribe,
    () => {
      const node = ref.current
      const active = focusManager?.activeElement
      if (!node || !active) return false
      let current: DOMElement | undefined = active
      while (current) {
        if (current === node) return true
        current = current.parentNode
      }
      return false
    },
    () => false,
  )
}
