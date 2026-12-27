import { type RefObject, useEffect } from 'react'
import type { DOMElement } from '../dom.js'
import { getFocusManager } from '../focus.js'

/**
 * While active, keep keyboard focus on the referenced element: take it on
 * activation, and take it back when it is lost or lands on an ancestor of the
 * element. Focus that moves anywhere else is left alone. With
 * blurWhenInactive, deactivating drops focus still held by the element.
 */
export function useKeepFocus(
  ref: RefObject<DOMElement | null>,
  isActive: boolean,
  blurWhenInactive = false,
): void {
  useEffect(() => {
    const node = ref.current
    if (!node) return
    const focusManager = getFocusManager(node)
    if (!isActive) {
      if (blurWhenInactive && focusManager.activeElement === node) {
        focusManager.blur()
      }
      return
    }
    focusManager.focus(node)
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
  }, [isActive, ref, blurWhenInactive])
}
