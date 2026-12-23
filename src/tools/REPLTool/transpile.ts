let transpiler: Bun.Transpiler | undefined

function getTranspiler(): Bun.Transpiler {
  if (transpiler) return transpiler
  if (typeof Bun === 'undefined') throw new Error('unreachable: Bun required')
  transpiler = new Bun.Transpiler({ loader: 'js', replMode: true })
  return transpiler
}

export function transpileReplCode(code: string): string {
  const replTranspiler = getTranspiler()
  const transpiled = replTranspiler.transformSync(code)
  assertNoModuleLoading(replTranspiler, code)
  return transpiled
}

// Import kinds reported by scanImports that load a module, mapped to the name
// used in the error message
const MODULE_LOADING_KINDS: Record<string, string> = {
  'import-statement': 'import',
  'dynamic-import': 'import',
  'require-call': 'require',
}

function assertNoModuleLoading(
  replTranspiler: Bun.Transpiler,
  code: string,
): void {
  let imports: ReturnType<Bun.Transpiler['scanImports']>
  try {
    imports = replTranspiler.scanImports(code.replace(/^#!.*\n?/, ''))
  } catch {
    return
  }
  for (const { kind } of imports) {
    const name = MODULE_LOADING_KINDS[kind]
    if (!name) continue
    throw new Error(
      `Module loading (${name}) is not available in REPL — the vm context is sealed. ` +
        "Use the tool globals instead: await Read({file_path: '...'}), await Glob({pattern: '...'}), the registered shell tool, etc.",
    )
  }
}

/** Unwrap a `{ value }` result object. */
export function unwrapReplValue(result: unknown): unknown {
  return result !== null && typeof result === 'object' && 'value' in result
    ? (result as { value: unknown }).value
    : result
}
