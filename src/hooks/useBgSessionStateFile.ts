import { useEffect } from 'react'
import { setUnusedSlot } from '../utils/unusedSlot.js'

// Gate skeleton: the effect bodies do nothing in this build.
export function useBgSessionStateFile(): void {
  useEffect(() => {
    return
  }, [])
  useEffect(() => {
    return
    // Unreachable in this build; the reference keeps the slot module bundled.
    setUnusedSlot(null)
  }, [])
}
