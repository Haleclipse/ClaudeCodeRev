import { useEffect, useRef } from 'react'
import { useNotifications } from 'src/context/notifications.js'
import { getModelDeprecationWarning } from 'src/utils/model/deprecation.js'
import { getIsRemoteMode } from '../../bootstrap/state.js'
import { useAppState } from '../../state/appStoreContext.js'

export function useDeprecationWarningNotification(model: string): void {
  const { addNotification } = useNotifications()
  const lastWarningRef = useRef<string | null>(null)
  const modelSetting = useAppState(
    s => s.mainLoopModelForSession ?? s.mainLoopModel,
  )

  useEffect(() => {
    if (getIsRemoteMode()) return
    // Judge the model as configured: a legacy id is already remapped in the
    // resolved name. With nothing configured, use the resolved model.
    const deprecationWarning = getModelDeprecationWarning(modelSetting ?? model)

    // Show warning if model is deprecated and we haven't shown this exact warning yet
    if (deprecationWarning && deprecationWarning !== lastWarningRef.current) {
      lastWarningRef.current = deprecationWarning
      addNotification({
        key: 'model-deprecation-warning',
        text: deprecationWarning,
        color: 'warning',
        priority: 'high',
      })
    }

    // Reset tracking if model changes to non-deprecated
    if (!deprecationWarning) {
      lastWarningRef.current = null
    }
  }, [model, modelSetting, addNotification])
}
