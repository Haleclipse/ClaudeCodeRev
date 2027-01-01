import type { UnifiedInstalledItem } from './unifiedTypes.js'

export type PluginListRow =
  | { kind: 'spacer' }
  | { kind: 'section-header'; section: 'attention' | 'favorites' }
  | { kind: 'scope-header'; scope: string }
  | {
      kind: 'item'
      section: 'attention' | 'favorites' | 'main' | 'disabled'
      item: UnifiedInstalledItem
    }
  | { kind: 'disabled-header'; count: number }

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

/**
 * Rows of the Installed list: while searching, a flat list of matches
 * (name or description); otherwise sections: needs attention, favorites,
 * the main list grouped by scope, and a collapsible disabled section.
 * An item pinned under needs attention or favorites is left out of the
 * later favorites and main sections.
 * Spacer, section-header and scope-header rows are not selectable.
 */
export function buildUnifiedRows(
  unifiedItems: UnifiedInstalledItem[],
  {
    searchQuery,
    favoriteIds,
    showDisabled,
  }: {
    searchQuery: string
    favoriteIds: Set<string>
    showDisabled: boolean
  },
): PluginListRow[] {
  if (searchQuery) {
    const lowerQuery = searchQuery.toLowerCase()
    return unifiedItems
      .filter(
        item =>
          item.name.toLowerCase().includes(lowerQuery) ||
          ('displayName' in item &&
            (item.displayName as string | undefined)
              ?.toLowerCase()
              .includes(lowerQuery)) ||
          ('description' in item &&
            item.description?.toLowerCase().includes(lowerQuery)),
      )
      .map(item => ({ kind: 'item', section: 'main', item }))
  }
  const result: PluginListRow[] = []
  let last: {
    section: 'attention' | 'favorites' | 'main' | 'disabled'
    item: UnifiedInstalledItem
  } | null = null
  // Set when the main list leaves an item out, so that an indented MCP
  // server is not drawn under the wrong plugin
  let skippedItem = false
  const push = (
    section: 'attention' | 'favorites' | 'main' | 'disabled',
    item: UnifiedInstalledItem,
  ) => {
    const sectionChanged = last?.section !== section
    if (sectionChanged) {
      if (result.length > 0 && result.at(-1)?.kind !== 'disabled-header') {
        result.push({ kind: 'spacer' })
      }
      if (section === 'attention' || section === 'favorites') {
        result.push({ kind: 'section-header', section })
      }
    }
    if (
      (section === 'main' || section === 'disabled') &&
      (sectionChanged || last?.item.scope !== item.scope)
    ) {
      if (!sectionChanged) result.push({ kind: 'spacer' })
      result.push({ kind: 'scope-header', scope: item.scope })
    }
    const followsPlugin =
      !sectionChanged && !skippedItem && last?.item.type === 'plugin'
    const placed =
      item.type === 'mcp' && item.indented && !followsPlugin
        ? { ...item, indented: false }
        : item
    result.push({ kind: 'item', section, item: placed })
    last = { section, item: placed }
    skippedItem = false
  }
  const pinnedIds = new Set<string>()
  for (const item of unifiedItems) {
    if (needsAttention(item)) {
      push('attention', item)
      pinnedIds.add(item.id)
    }
  }
  for (const item of unifiedItems) {
    if (favoriteIds.has(item.id) && !pinnedIds.has(item.id)) {
      push('favorites', item)
      pinnedIds.add(item.id)
    }
  }
  for (const item of unifiedItems) {
    if (!isDisabledItem(item) && !pinnedIds.has(item.id)) push('main', item)
    else skippedItem = true
  }
  const disabledItems = unifiedItems.filter(isDisabledItem)
  if (disabledItems.length > 0) {
    if (result.length > 0) result.push({ kind: 'spacer' })
    result.push({ kind: 'disabled-header', count: disabledItems.length })
    if (showDisabled) {
      for (const item of disabledItems) push('disabled', item)
    }
  }
  return result
}
