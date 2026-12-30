import type { FileStateCache } from '../../utils/fileStateCache.js'
import type { ThemeName } from '../../utils/theme.js'

export type TipContext = {
  theme: ThemeName
  readFileState?: FileStateCache
  bashTools?: Set<string>
}

export type Tip = {
  id: string
  // Built-in tips without this are left out when the API provider is not
  // firstParty or ANTHROPIC_BASE_URL is not an Anthropic URL
  providerAgnostic?: boolean
  /** Picks among tips not shown for equally long; higher first, default 0 */
  priority?: number
  content: (context: TipContext) => Promise<string>
  cooldownSessions: number
  isRelevant: (context?: TipContext) => Promise<boolean>
}
