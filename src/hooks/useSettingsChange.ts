import { useEffect, useRef } from 'react'
import { settingsChangeDetector } from '../utils/settings/changeDetector.js'
import type { SettingSource } from '../utils/settings/constants.js'
import { getSettings_DEPRECATED } from '../utils/settings/settings.js'
import type { SettingsJson } from '../utils/settings/types.js'

export function useSettingsChange(
  onChange: (source: SettingSource, settings: SettingsJson) => void,
): void {
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange

  // Subscribed once; each change goes to the latest callback
  useEffect(
    () =>
      settingsChangeDetector.subscribe(source => {
        // Cache is already reset by the notifier (changeDetector.fanOut) —
        // resetting here caused N-way thrashing with N subscribers: each
        // cleared the cache, re-read from disk, then the next cleared again.
        const newSettings = getSettings_DEPRECATED()
        onChangeRef.current(source, newSettings)
      }),
    [],
  )
}
