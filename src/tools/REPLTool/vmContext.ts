import { isAbsolute, resolve } from 'path'
import * as vm from 'vm'
import type { CanUseToolFn } from '../../hooks/useCanUseTool.js'
import { toolMatchesName, type Tool, type ToolUseContext } from '../../Tool.js'
import type { AssistantMessage } from '../../types/message.js'
import { getCwd } from '../../utils/cwd.js'
import { isBashToolEnabled } from '../../utils/shell/shellToolUtils.js'
import { jsonStringify } from '../../utils/slowOperations.js'
import { BASH_TOOL_NAME } from '../BashTool/toolName.js'
import { GLOB_TOOL_NAME } from '../GlobTool/prompt.js'
import { POWERSHELL_TOOL_NAME } from '../PowerShellTool/toolName.js'
import { REPL_TOOL_NAME } from './constants.js'
import { createSamplingFunctions } from './sampling.js'
import { createToolWrappers } from './toolWrappers.js'
import type {
  ReplConsole,
  ReplContext,
  ReplHelperState,
  ReplProgressCallback,
  ReplSealers,
} from './types.js'

const REGISTERED_TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,111}$/
const RESERVED_NAMES = [
  'sh',
  'cat',
  'rg',
  'rgf',
  'gl',
  'put',
  'gh',
  'chdir',
  'log',
  'str',
  'o',
  'REPO',
]
const MAX_CONSOLE_CHARS = 52428800

function createConsoleBuffer(): ReplConsole {
  const stdout: string[] = []
  const stderr: string[] = []
  let totalChars = 0

  function append(target: string[], text: string): void {
    if (totalChars >= MAX_CONSOLE_CHARS) return
    totalChars += text.length
    target.push(text)
    if (totalChars >= MAX_CONSOLE_CHARS) {
      target.push('[console output truncated at 50MB]')
    }
  }

  function format(args: unknown[]): string {
    return args
      .map(arg => {
        if (typeof arg === 'string') return arg
        try {
          return jsonStringify(arg, null, 2)
        } catch {
          return String(arg)
        }
      })
      .join(' ')
  }

  return {
    log: (...args) => append(stdout, format(args)),
    info: (...args) => append(stdout, format(args)),
    debug: (...args) => append(stdout, format(args)),
    error: (...args) => append(stderr, format(args)),
    warn: (...args) => append(stderr, format(args)),
    getStdout: () => stdout.join('\n'),
    getStderr: () => stderr.join('\n'),
    clear: () => {
      stdout.length = 0
      stderr.length = 0
      totalChars = 0
    },
  }
}

function sealFunction<T extends (...args: any[]) => unknown>(fn: T): T {
  Object.setPrototypeOf(fn, null)
  try {
    delete (fn as any).constructor
    delete (fn as any).prototype
  } catch {}
  return fn
}

function createSealers(vmContext: vm.Context): ReplSealers {
  const helpers = vm.runInContext(
    `({
      arr: () => [],
      obj: () => ({}),
      wrap: (hostFn, cloneFn) => async (input) => {
        try { return cloneFn(await hostFn(input)) }
        catch (e) {
          if (e?.name === 'ReplayCacheExhausted') throw e
          return { error: typeof e?.message === 'string' ? e.message : String(e) }
        }
      },
      wrapN: (hostFn, cloneFn) => async (...args) => {
        try { return cloneFn(await hostFn(...args)) }
        catch (e) {
          if (e?.name === 'ReplayCacheExhausted') throw e
          return { error: typeof e?.message === 'string' ? e.message : String(e) }
        }
      },
      wrapPropagate: (hostFn, cloneFn, Err) => async (input) => {
        try { return cloneFn(await hostFn(input)) }
        catch (e) {
          const err = new Err(typeof e?.message === 'string' ? e.message : String(e))
          if (typeof e?.name === 'string') err.name = e.name
          throw err
        }
      },
      Err: Error,
    })`,
    vmContext,
  )

  function clone(value: unknown, seen = new WeakMap<object, unknown>()): unknown {
    if (typeof value === 'function') return undefined
    if (value === null || typeof value !== 'object') return value
    const cached = seen.get(value)
    if (cached !== undefined) return cached
    if (Array.isArray(value)) {
      const copy = helpers.arr()
      seen.set(value, copy)
      for (let i = 0; i < value.length; i++) {
        copy[i] = clone(value[i], seen)
      }
      return copy
    }
    const copy = helpers.obj()
    seen.set(value, copy)
    for (const key of Object.keys(value)) {
      copy[key] = clone((value as Record<string, unknown>)[key], seen)
    }
    return copy
  }

  function throwAsVMError(error: unknown): never {
    let message: string
    try {
      message =
        typeof (error as Error)?.message === 'string'
          ? (error as Error).message
          : String(error)
    } catch {
      message = '<unprintable thrown value>'
    }
    throw new helpers.Err(message)
  }

  return {
    fn: fn =>
      sealFunction((...args) => {
        try {
          return fn(...args)
        } catch (error) {
          throwAsVMError(error)
        }
      }),
    clone,
    throwVM: message => {
      throw new helpers.Err(message)
    },
    asyncData: fn => {
      const sealed = sealFunction((input: unknown) => fn(input))
      return helpers.wrap(sealed, clone)
    },
    asyncDataN: fn => {
      const sealed = sealFunction((...args: unknown[]) => fn(...args))
      return helpers.wrapN(sealed, clone)
    },
    asyncDataPropagate: fn => {
      const sealed = sealFunction((input: unknown) => fn(input))
      return helpers.wrapPropagate(sealed, clone, helpers.Err)
    },
  }
}

function installGlobals(
  globals: Record<string, any>,
  sealers: ReplSealers,
  replConsole: ReplConsole,
  toolWrappers: Record<string, (...args: any[]) => unknown>,
  samplers: Record<string, (...args: any[]) => unknown>,
  registeredTools: ReplContext['registeredTools'],
  reservedGlobals: Set<string>,
  timers: Set<number>,
  helperState: ReplHelperState,
): void {
  globals.console = {
    __proto__: null,
    log: sealers.fn(replConsole.log),
    info: sealers.fn(replConsole.info),
    debug: sealers.fn(replConsole.debug),
    error: sealers.fn(replConsole.error),
    warn: sealers.fn(replConsole.warn),
  }
  for (const [name, wrapper] of Object.entries(toolWrappers)) {
    globals[name] = sealers.asyncData(wrapper)
  }
  for (const [name, sampler] of Object.entries(samplers)) {
    globals[name] = sealers.asyncDataN(sampler)
  }
  globals.setTimeout = sealers.fn((callback: () => void, ms: number) => {
    const id = Number(setTimeout(() => callback(), ms))
    timers.add(id)
    return id
  })
  globals.clearTimeout = sealers.fn((id: number) => {
    clearTimeout(id)
    timers.delete(id)
  })
  globals.setInterval = sealers.fn((callback: () => void, ms: number) => {
    const id = Number(setInterval(() => callback(), ms))
    timers.add(id)
    return id
  })
  globals.clearInterval = sealers.fn((id: number) => {
    clearInterval(id)
    timers.delete(id)
  })
  globals.atob = sealers.fn((data: string) => atob(data))
  globals.btoa = sealers.fn((data: string) => btoa(data))
  globals.shQuote = sealers.fn(
    (value: unknown) => `'${String(value).replaceAll("'", "'\\''")}'`,
  )
  globals.registerTool = sealers.fn(
    (
      name: unknown,
      description: string,
      schema: Record<string, unknown>,
      handler: (args: Record<string, unknown>) => Promise<unknown>,
      options?: { displayName?: string },
    ) => {
      if (typeof name !== 'string' || !REGISTERED_TOOL_NAME_RE.test(name)) {
        sealers.throwVM(
          `registerTool: name must match ^[a-zA-Z0-9_-]{1,111}$ (wire name is prefixed with 'eval_registered__'), got ${typeof name}: ${String(name).slice(0, 50)}`,
        )
      }
      if (reservedGlobals.has(name as string) && !registeredTools.has(name as string)) {
        sealers.throwVM(
          `registerTool: '${name}' collides with a built-in global; choose a different name`,
        )
      }
      registeredTools.set(name as string, {
        name: name as string,
        description,
        schema,
        handler,
        displayName: options?.displayName,
      })
      globals[name as string] = sealers.asyncData(handler)
    },
  )
  globals.unregisterTool = sealers.fn((name: string) => {
    if (!registeredTools.has(name)) return false
    delete globals[name]
    return registeredTools.delete(name)
  })
  globals.listTools = sealers.fn(() => sealers.clone([...registeredTools.keys()]))
  installShorthands(globals, sealers, helperState)
  globals.getTool = sealers.fn((name: string) => {
    const entry = registeredTools.get(name)
    return entry
      ? sealers.clone({
          name: entry.name,
          description: entry.description,
          schema: entry.schema,
          displayName: entry.displayName,
        })
      : undefined
  })
}

const READ_TOOL_NAME = 'Read'
const WRITE_TOOL_NAME = 'Write'
const GREP_TOOL_NAME = 'Grep'
const GH_REPO_SUBCOMMANDS_RE = /^(pr|issue|run|workflow|release|label|cache)\b/
const REPO_FLAG_RE = /(^|\s)(-R|--repo\b)/

function installShorthands(
  globals: Record<string, any>,
  sealers: ReplSealers,
  helperState: ReplHelperState,
): void {
  // Interpolating an unawaited shorthand result would write "[object Promise]":
  // make the coercion throw instead
  vm.runInContext(
    `Promise.prototype.toString = function () {
      throw new TypeError(
        "REPL: unawaited Promise coerced to string. Shorthand results used " +
        "inline need 'await' — e.g. const c = await cat(f); put(f, c + s). " +
        "Auto-await applies only to o.* keys at return time.",
      )
    }`,
    globals,
  )

  function resolvePath(path: unknown): string {
    const text = String(path)
    return isAbsolute(text) ? text : resolve(helperState.cwd, text)
  }

  function callTool(name: string, input: Record<string, unknown>): unknown {
    const tool = globals[name]
    if (typeof tool !== 'function') {
      sealers.throwVM(`${name} tool is not available in this REPL context`)
    }
    return tool(input)
  }

  function asObject(value: unknown): Record<string, any> {
    return value !== null && typeof value === 'object' ? value : {}
  }

  function stringProp(object: Record<string, unknown>, key: string): string {
    return typeof object[key] === 'string' ? (object[key] as string) : ''
  }

  function pathArg(path: unknown): { path?: string } {
    if (path !== undefined) return { path: resolvePath(path) }
    return helperState.cwd !== getCwd() ? { path: helperState.cwd } : {}
  }
  async function runShell(command: string, timeout?: unknown): Promise<string> {
    const hasBash = isBashToolEnabled()
    const cdPrefix =
      helperState.cwd === getCwd()
        ? ''
        : hasBash
          ? `cd ${shellQuote(helperState.cwd)} && `
          : `Set-Location -LiteralPath '${helperState.cwd.replace(/'/g, "''")}'; `
    const result = asObject(
      await callTool(hasBash ? BASH_TOOL_NAME : POWERSHELL_TOOL_NAME, {
        command: cdPrefix + command,
        ...(typeof timeout === 'number' && { timeout }),
      }),
    )
    const stdout = stringProp(result, 'stdout')
    const stderr = stringProp(result, 'stderr')
    const error = stringProp(result, 'error')
    return [
      stdout,
      stderr && `[stderr]\n${stderr}`,
      error && `[error] ${error}`,
    ]
      .filter(Boolean)
      .join('\n')
  }

  globals.sh = sealers.asyncDataN((command: unknown, timeout?: unknown) =>
    runShell(String(command), timeout),
  )
  globals.gh = sealers.asyncDataN((args: unknown) => {
    let command = String(args).trim()
    const repo = helperState.repo
    if (repo && !REPO_FLAG_RE.test(command)) {
      if (GH_REPO_SUBCOMMANDS_RE.test(command)) command = `${command} -R ${repo}`
      command = command.replaceAll('repos/:owner/:repo', `repos/${repo}`)
    }
    return runShell(`gh ${command}`)
  })
  globals.cat = sealers.asyncDataN(
    async (path: unknown, offset?: unknown, limit?: unknown) => {
      const result = asObject(
        await callTool(READ_TOOL_NAME, {
          file_path: resolvePath(path),
          ...(typeof offset === 'number' && { offset }),
          ...(typeof limit === 'number' && { limit }),
        }),
      )
      const file = asObject(result.file)
      return stringProp(file, 'content') || stringProp(result, 'error')
    },
  )
  globals.rg = sealers.asyncDataN(
    async (pattern: unknown, path?: unknown, options?: unknown) => {
      const opts = asObject(options)
      const result = asObject(
        await callTool(GREP_TOOL_NAME, {
          pattern: String(pattern),
          output_mode: 'content',
          '-n': true,
          ...pathArg(path),
          ...(opts.A !== undefined && { '-A': opts.A }),
          ...(opts.B !== undefined && { '-B': opts.B }),
          ...(opts.C !== undefined && { '-C': opts.C }),
          ...(opts.glob !== undefined && { glob: opts.glob }),
          ...(opts.head !== undefined && { head_limit: opts.head }),
          ...(opts.type !== undefined && { type: opts.type }),
          ...(opts.i !== undefined && { '-i': opts.i }),
        }),
      )
      return stringProp(result, 'content') || stringProp(result, 'error')
    },
  )
  globals.rgf = sealers.asyncDataN(
    async (pattern: unknown, path?: unknown, glob?: unknown) => {
      const result = asObject(
        await callTool(GREP_TOOL_NAME, {
          pattern: String(pattern),
          output_mode: 'files_with_matches',
          ...pathArg(path),
          ...(typeof glob === 'string' && { glob }),
        }),
      )
      return Array.isArray(result.filenames) ? result.filenames : []
    },
  )
  globals.gl = sealers.asyncDataN(async (pattern: unknown, path?: unknown) => {
    const result = asObject(
      await callTool(GLOB_TOOL_NAME, {
        pattern: String(pattern),
        ...pathArg(path),
      }),
    )
    return Array.isArray(result.filenames) ? result.filenames : []
  })
  globals.put = sealers.asyncDataN(
    async (path: unknown, content: unknown) => {
      const result = asObject(
        await callTool(WRITE_TOOL_NAME, {
          file_path: resolvePath(path),
          content: String(content),
        }),
      )
      const error = stringProp(result, 'error')
      return error ? `[error] ${error}` : ''
    },
  )
  globals.chdir = sealers.fn((path: unknown) => {
    helperState.cwd = resolvePath(path)
  })
  globals.log = globals.console.log
  globals.str = sealers.fn(
    (value: unknown, replacer?: unknown, space?: string | number) => {
      if (typeof replacer === 'function') {
        sealers.throwVM('str: function replacer not supported')
      }
      return JSON.stringify(value, replacer as any, space)
    },
  )
}

function shellQuote(text: string): string {
  return `'${text.replaceAll("'", "'\\''")}'`
}

/** Reset per-call state: cwd, the REPO and `o` globals. */
export function prepareReplCall(ctx: ReplContext, repo?: string): void {
  ctx.helperState.cwd = getCwd()
  if (repo !== undefined) ctx.helperState.repo = repo
  ctx.vmContext.REPO = ctx.helperState.repo ?? ''
  ctx.vmContext.o = ctx.sealers.clone({})
}

/** Await Promise-valued properties of the result object `o`, replacing failures with `{ error }`. */
export async function awaitResultProperties(
  ctx: ReplContext,
  value?: unknown,
): Promise<unknown> {
  const target = value === undefined ? ctx.vmContext.o : value
  if (target === null || typeof target !== 'object' || Array.isArray(target)) {
    return target
  }
  const record = target as Record<string, unknown>
  try {
    for (const key of Object.keys(record)) {
      try {
        const property = record[key]
        if (!isThenable(property)) continue
        record[key] = await property
      } catch (error) {
        const message = (error as Error)?.message
        record[key] = { error: typeof message === 'string' ? message : String(error) }
      }
    }
  } catch {}
  return record
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as { then?: unknown }).then === 'function'
  )
}

export function createReplContext(
  tools: readonly Tool[],
  toolUseContext: ToolUseContext,
  canUseTool: CanUseToolFn,
  parentMessage: AssistantMessage,
  onProgress?: ReplProgressCallback,
): ReplContext {
  const registeredTools: ReplContext['registeredTools'] = new Map()
  const replConsole = createConsoleBuffer()
  const reservedGlobals = new Set<string>()
  const timers = new Set<number>()
  const helperState: ReplHelperState = { cwd: getCwd(), repo: undefined }
  const vmContext = vm.createContext(
    { __proto__: null },
    { codeGeneration: { strings: true, wasm: false } },
  )
  const sealers = createSealers(vmContext)
  vm.runInContext(
    `Object.defineProperty(Error, 'prepareStackTrace', {
      value: (err, sites) => String(err.stack ?? err),
      writable: false, configurable: false,
    });
    delete globalThis.ShadowRealm;
    delete globalThis.WebAssembly;`,
    vmContext,
  )
  const toolWrappers = createToolWrappers(
    tools.filter(tool => !toolMatchesName(tool, REPL_TOOL_NAME)),
    toolUseContext,
    canUseTool,
    parentMessage,
    onProgress,
  )
  const samplers = createSamplingFunctions(toolUseContext, onProgress)
  installGlobals(
    vmContext,
    sealers,
    replConsole,
    toolWrappers,
    samplers,
    registeredTools,
    reservedGlobals,
    timers,
    helperState,
  )
  Object.keys(vmContext).forEach(name => reservedGlobals.add(name))
  RESERVED_NAMES.forEach(name => reservedGlobals.add(name))
  try {
    const globalNames: string[] = vm.runInContext(
      'Object.getOwnPropertyNames(globalThis)',
      vmContext,
    )
    globalNames.forEach(name => reservedGlobals.add(name))
  } catch {
    ;['JSON', 'Array', 'Object', 'Promise', 'globalThis'].forEach(name =>
      reservedGlobals.add(name),
    )
  }
  reservedGlobals.add('__proto__')
  return {
    vmContext,
    registeredTools,
    reservedGlobals,
    toolWrapperNames: new Set([
      ...Object.keys(toolWrappers),
      ...Object.keys(samplers),
    ]),
    boundaryUuid: null,
    console: replConsole,
    sealers,
    clearAllTimers: () => {
      for (const id of timers) clearTimeout(id)
      timers.clear()
    },
    replayLog: [],
    helperState,
  }
}

/** Rebuild the tool wrappers of an existing context for a new tool list. */
export function refreshReplContextTools(
  ctx: ReplContext,
  tools: readonly Tool[],
  toolUseContext: ToolUseContext,
  canUseTool: CanUseToolFn,
  parentMessage: AssistantMessage,
  onProgress?: ReplProgressCallback,
): void {
  const toolWrappers = createToolWrappers(
    tools.filter(tool => !toolMatchesName(tool, REPL_TOOL_NAME)),
    toolUseContext,
    canUseTool,
    parentMessage,
    onProgress,
  )
  const samplers = createSamplingFunctions(toolUseContext, onProgress)
  installGlobals(
    ctx.vmContext,
    ctx.sealers,
    ctx.console,
    toolWrappers,
    samplers,
    ctx.registeredTools,
    ctx.reservedGlobals,
    new Set(),
    ctx.helperState,
  )
  for (const name of Object.keys(toolWrappers)) ctx.toolWrapperNames.add(name)
  for (const name of Object.keys(samplers)) ctx.toolWrapperNames.add(name)
}
