import { useEffect, useRef } from 'react'
import useStdin from '../../ink/hooks/use-stdin.js'
import instances from '../../ink/instances.js'
import { env } from '../../utils/env.js'
import { isFullscreenEnvEnabled } from '../../utils/fullscreen.js'
import { sleep } from '../../utils/sleep.js'

/**
 * In fullscreen on iTerm2 and Apple Terminal, poll for the terminal clearing
 * the screen on its own (their Cmd+K); after the redraw, call
 * `onExternalClear`.
 */
export function useExternalClearRedraw(onExternalClear: () => void): void {
  const onExternalClearRef = useRef(onExternalClear)
  onExternalClearRef.current = onExternalClear
  const { internal_querier: querier } = useStdin()

  useEffect(() => {
    if (!isFullscreenEnvEnabled() || !querier) return
    if (env.terminal !== 'iTerm.app' && env.terminal !== 'Apple_Terminal') {
      return
    }
    const ink = instances.get(process.stdout)
    if (!ink) return
    const controller = new AbortController()
    void (async () => {
      while (!controller.signal.aborted) {
        const wiped = await ink.probeExternalClear(querier)
        if (controller.signal.aborted) return
        if (wiped) onExternalClearRef.current()
        await sleep(200, controller.signal, { unref: true })
      }
    })()
    return () => controller.abort()
  }, [querier])
}
