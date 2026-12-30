// The dependency imports and one constant that nothing reads are all that is
// visible of this module.
import '../debug.js'
import '../envUtils.js'
import '../errors.js'
import '../frontmatterParser.js'
import '../settings/constants.js'
import '../settings/pluginOnlyPolicy.js'
import '../settings/types.js'
// Side-effect import; no visible usage.
import './pluginPolicy.js'
import './schemas.js'

export const PLUGIN_MANIFEST_COMPONENT_KEYS = [
  'mcpServers',
  'lspServers',
  'agents',
  'outputStyles',
  'themes',
  ...[],
  'channels',
  'monitors',
  'settings',
  'experimental',
]
