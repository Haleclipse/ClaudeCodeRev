import type * as hljsNamespace from 'highlight.js'
import { registerExtraLanguages } from './extraLanguages.js'
import {
  LANGUAGE_ALIASES,
  LANGUAGE_DEPENDENCIES,
  LANGUAGE_LOADERS,
} from './grammars.js'
import { logError } from '../log.js'

type HLJSApi = typeof hljsNamespace
type LanguageFn = Parameters<HLJSApi['registerLanguage']>[1]

// Lazy: defers loading highlight.js until first render. The full bundle
// registers 190+ language grammars at require time (~50MB, 100-200ms on
// macOS, several× that on Windows). With a top-level import, any caller
// chunk that reaches this module — including test/preload.ts via
// StructuredDiff.tsx → colorDiff.ts — pays that cost at module-eval time
// and carries the heap for the rest of the process. On Windows CI this
// pushed later tests in the same shard into GC-pause territory and a
// beforeEach/afterEach hook timeout (officialRegistry.test.ts, PR #24150).
// Same lazy pattern the NAPI wrapper used for dlopen.
//
// Only highlight.js/lib/core is required here. Grammars are registered on
// demand by loadLanguage().
let cachedHljs: HLJSApi | null = null
export function getHljs(): HLJSApi {
  if (cachedHljs) return cachedHljs
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mod = require('highlight.js/lib/core')
  // highlight.js uses `export =` (CJS). Under bun/ESM the interop wraps it
  // in .default; under node CJS the module IS the API. Check at runtime.
  const api: HLJSApi = 'default' in mod && mod.default ? mod.default : mod
  registerExtraLanguages(api)
  cachedHljs = api
  return api
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function interopDefault(mod: any): LanguageFn {
  return mod.default ?? mod
}

const loadedLanguages = new Set<string>()
const failedLanguages = new Set<string>()

/**
 * Resolves a language name or alias to a registered highlight.js language,
 * registering its grammar (and the grammars it depends on) on first use.
 * Returns null when the name is unknown or its grammar failed to load.
 */
export function loadLanguage(name: string): string | null {
  const api = getHljs()
  const lower = name.toLowerCase()
  const canonical = Object.prototype.hasOwnProperty.call(
    LANGUAGE_LOADERS,
    lower,
  )
    ? lower
    : Object.prototype.hasOwnProperty.call(LANGUAGE_ALIASES, lower)
      ? LANGUAGE_ALIASES[lower]!
      : null
  if (canonical !== null) {
    if (failedLanguages.has(canonical)) return null
    if (!loadedLanguages.has(canonical)) {
      const loader = LANGUAGE_LOADERS[canonical]
      if (typeof loader !== 'function') return null
      try {
        api.registerLanguage(canonical, interopDefault(loader()))
      } catch (error) {
        failedLanguages.add(canonical)
        logError(error)
        return null
      }
      loadedLanguages.add(canonical)
      for (const dependency of LANGUAGE_DEPENDENCIES[canonical] ?? []) {
        loadLanguage(dependency)
      }
    }
    return canonical
  }
  return api.getLanguage(lower) ? lower : null
}
