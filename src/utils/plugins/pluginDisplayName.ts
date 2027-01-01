/**
 * Display names of plugins and marketplace entries.
 */

type NamedPlugin = {
  name: string
  displayName?: unknown
}

type ManifestPlugin = {
  name: string
  manifest: { displayName?: unknown }
}

/**
 * The display name of a loaded plugin or a marketplace entry (`displayName`
 * from its manifest when it has one, otherwise its own field), falling back to
 * `name` when that is missing or blank.
 */
export function getPluginDisplayName(
  plugin: NamedPlugin | ManifestPlugin,
): string {
  const displayName = hasManifest(plugin)
    ? plugin.manifest.displayName
    : plugin.displayName
  return toNonBlankString(displayName) ?? plugin.name
}

/** `value` when it is a string with something other than whitespace in it. */
export function toNonBlankString(value: unknown): string | undefined {
  if (typeof value !== 'string') return
  return value.trim() ? value : undefined
}

function hasManifest(plugin: object): plugin is ManifestPlugin {
  return (
    'manifest' in plugin &&
    typeof plugin.manifest === 'object' &&
    plugin.manifest !== null
  )
}
