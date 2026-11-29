import type * as hljsNamespace from 'highlight.js'
import cedar from './cedar.js'

type HLJSApi = typeof hljsNamespace

// Languages highlight.js doesn't bundle.
const EXTRA_LANGUAGES = {
  cedar,
}

export function registerExtraLanguages(hljs: HLJSApi): void {
  for (const [name, language] of Object.entries(EXTRA_LANGUAGES)) {
    if (!hljs.getLanguage(name)) {
      hljs.registerLanguage(
        name,
        language as Parameters<HLJSApi['registerLanguage']>[1],
      )
    }
  }
}
