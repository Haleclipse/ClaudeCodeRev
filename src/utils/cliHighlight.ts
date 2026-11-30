// highlight.js's type defs carry `/// <reference lib="dom" />`. SSETransport,
// mcp/client, ssh, dumpPrompts use DOM types (TextDecodeOptions, RequestInfo)
// that only typecheck because of that reference. tsconfig has lib: ["ESNext"]
// only — fixing the actual DOM-type deps is a separate sweep; this ref
// preserves the status quo.
/// <reference lib="dom" />

import chalk from 'chalk'
import { extname } from 'path'
import { getHljs, loadLanguage } from './highlight/hljs.js'

export type CliHighlight = {
  highlight: (code: string, options?: { language?: string }) => string
  supportsLanguage: (language: string) => boolean
}

type HljsNode = {
  scope?: string
  kind?: string
  children: (HljsNode | string)[]
}

type Emitter = { rootNode?: HljsNode | string; root?: HljsNode | string }

// highlight.js scope → chalk style
const THEME: Record<string, (text: string) => string> = {
  keyword: chalk.blue,
  built_in: chalk.cyan,
  type: chalk.cyan.dim,
  literal: chalk.blue,
  number: chalk.green,
  regexp: chalk.red,
  string: chalk.red,
  subst: chalk.reset,
  symbol: chalk.reset,
  class: chalk.blue,
  function: chalk.yellow,
  title: chalk.reset,
  params: chalk.reset,
  comment: chalk.green,
  doctag: chalk.green,
  meta: chalk.grey,
  'meta-keyword': chalk.reset,
  'meta-string': chalk.reset,
  section: chalk.reset,
  tag: chalk.grey,
  name: chalk.blue,
  attr: chalk.cyan,
  attribute: chalk.reset,
  variable: chalk.reset,
  bullet: chalk.reset,
  code: chalk.reset,
  emphasis: chalk.italic,
  strong: chalk.bold,
  link: chalk.underline,
  quote: chalk.reset,
  addition: chalk.green,
  deletion: chalk.red,
}

function renderNode(node: HljsNode | string): string {
  if (typeof node === 'string') return node
  const text = node.children.map(renderNode).join('')
  const scope = node.scope ?? node.kind
  const style = scope ? THEME[scope.replace(/^hljs-/, '')] : undefined
  return style ? style(text) : text
}

// Only highlights when a language is given (no auto-detection); returns the
// input unchanged when the language is unknown or highlighting fails.
function highlight(code: string, options?: { language?: string }): string {
  const language = options?.language
  if (!language) return code
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let result: any
  try {
    const resolved = loadLanguage(language)
    if (!resolved) return code
    result = getHljs().highlight(code, {
      language: resolved,
      ignoreIllegals: true,
    })
  } catch {
    return code
  }
  const emitter: Emitter | undefined = result._emitter ?? result.emitter
  const root = emitter?.rootNode ?? emitter?.root
  if (!root || typeof root === 'string') return code
  return root.children.map(renderNode).join('')
}

function supportsLanguage(language: string): boolean {
  return loadLanguage(language) !== null
}

const cliHighlight: CliHighlight = { highlight, supportsLanguage }

let cliHighlightPromise: Promise<CliHighlight> | undefined

// One promise shared by Fallback.tsx, markdown.ts, events.ts, getLanguageName.
export function getCliHighlightPromise(): Promise<CliHighlight> {
  cliHighlightPromise ??= Promise.resolve(cliHighlight)
  return cliHighlightPromise
}

/**
 * eg. "foo/bar.ts" → "TypeScript". Resolves the extension through
 * loadLanguage(), then reads highlight.js's language registry. All callers
 * are telemetry (OTel counter attributes, permission-dialog unary events) —
 * none block on this, they fire-and-forget or the consumer already handles
 * Promise<string>.
 */
export async function getLanguageName(file_path: string): Promise<string> {
  const ext = extname(file_path).slice(1)
  if (!ext) return 'unknown'
  const language = loadLanguage(ext)
  if (!language) return 'unknown'
  return getHljs().getLanguage(language)?.name ?? 'unknown'
}
