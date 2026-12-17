import type { UnifiedInstalledItem } from './unifiedTypes.js'

/** Rows the selection can land on: items and the disabled-section header. */
export function isSelectableRow<T extends { kind: string }>(
  row: T | undefined,
): row is Extract<T, { kind: 'item' | 'disabled-header' }> {
  return row?.kind === 'item' || row?.kind === 'disabled-header'
}

/** Items that need the user's attention are pinned in their own section. */
export function needsAttention(item: UnifiedInstalledItem): boolean {
  switch (item.type) {
    case 'plugin':
      return item.isEnabled && item.errorCount > 0
    case 'failed-plugin':
    case 'flagged-plugin':
      return true
    case 'mcp':
      return item.status === 'needs-auth' || item.status === 'failed'
  }
}

export function isDisabledItem(item: UnifiedInstalledItem): boolean {
  return (
    (item.type === 'plugin' && !item.isEnabled) ||
    (item.type === 'mcp' && item.status === 'disabled')
  )
}
