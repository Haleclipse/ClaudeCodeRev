import { useEffect, useState } from 'react'
import {
  type SecurityCheckResult,
  setManagedSettingsSecurityPromptHandler,
} from '../../services/remoteManagedSettings/securityCheck.js'
import type { SettingsJson } from '../../utils/settings/types.js'

/** A pending approval of new managed settings. */
export type ManagedSettingsSecurityPrompt = {
  settings: SettingsJson
  resolve: (result: SecurityCheckResult) => void
}

/**
 * While mounted, take over the managed settings security check's dialog: the
 * pending request is returned for the caller to render, and resolving it
 * answers the check.
 */
export function useManagedSettingsSecurityPrompt(): ManagedSettingsSecurityPrompt | null {
  const [prompt, setPrompt] = useState<ManagedSettingsSecurityPrompt | null>(
    null,
  )

  useEffect(() => {
    setManagedSettingsSecurityPromptHandler(
      settings =>
        new Promise(resolve => {
          setPrompt({
            settings,
            resolve: result => {
              setPrompt(null)
              resolve(result)
            },
          })
        }),
    )
    return () => setManagedSettingsSecurityPromptHandler(null)
  }, [])

  return prompt
}
