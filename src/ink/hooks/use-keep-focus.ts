import { type RefObject, useEffect } from 'react'
import type { DOMElement } from '../dom.js'
import { getFocusManager } from '../focus.js'

/**
 * While active, keep keyboard focus on the referenced element: take it on
 * activation, and take it back when it is lost or lands on an ancestor of the
 * element. Focus that moves anywhere else is left alone.
 */
export function useKeepFocus(
  ref: RefObject<DOMElement | null>,
  isActive: boolean,
): void {
  useEffect(() => {
    if (!isActive || !ref.current) return
    const focusManager = getFocusManager(ref.current)
    focusManager.focus(ref.current)
    // Take focus back when it is lost (or lands on an ancestor of this element)
    return focusManager.subscribe(() => {
      const element = ref.current
      if (!element || focusManager.activeElement === element) return
      if (!focusManager.activeElement) {
        focusManager.focus(element)
        return
      }
      let node = element.parentNode
      while (node) {
        if (node === focusManager.activeElement) {
          focusManager.focus(element)
          return
        }
        node = node.parentNode
      }
    })
  }, [isActive, ref])
}
