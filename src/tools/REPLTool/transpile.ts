let transpiler: Bun.Transpiler | undefined

function getTranspiler(): Bun.Transpiler {
  if (transpiler) return transpiler
  if (typeof Bun === 'undefined') throw new Error('unreachable: Bun required')
  transpiler = new Bun.Transpiler({ loader: 'js', replMode: true })
  return transpiler
}

export function transpileReplCode(code: string): string {
  const transpiled = getTranspiler().transformSync(code)
  assertNoModuleLoading(transpiled)
  return transpiled
}

const MODULE_LOADING_RE = /\b(import|require)\s*\(/

function assertNoModuleLoading(code: string): void {
  const match = MODULE_LOADING_RE.exec(code)
  if (match) {
    throw new Error(
      `Module loading (${match[1]}) is not available in REPL — the vm context is sealed. ` +
        "Use the tool globals instead: await Bash({command: '...'}), await Read({file_path: '...'}), await Glob({pattern: '...'}), etc.",
    )
  }
}

/** Unwrap a `{ value }` result object. */
export function unwrapReplValue(result: unknown): unknown {
  return result !== null && typeof result === 'object' && 'value' in result
    ? (result as { value: unknown }).value
    : result
}
