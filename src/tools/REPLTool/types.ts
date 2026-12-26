import type { Context } from 'vm'
import type { ToolProgress } from '../../Tool.js'

export type ReplProgressData = {
  type: 'repl_tool_call'
  toolName: string
  toolInput: unknown
  toolUseId: string
  phase: 'start' | 'complete' | 'error'
  result?: unknown
  error?: string
}

export type ReplProgress = ToolProgress<ReplProgressData>

export type ReplProgressCallback = (progress: ReplProgress) => void

/** One inner tool call as cached for replay. */
export type ReplCall =
  | { kind: 'ok'; toolName: string; result: unknown }
  | { kind: 'err'; toolName: string; error: string }

/** One REPL invocation: its code, the inner calls it made, and whether it threw. */
export type ReplBlock = {
  code: string
  calls: ReplCall[]
  threw: boolean
}

export type ReplHydration =
  | { kind: 'fresh' }
  | { kind: 'resume' }
  | { kind: 'fork'; log: ReplBlock[] }

export type ReplHelperState = {
  cwd: string
  repo: string | null | undefined
}

export type ReplConsole = {
  log: (...args: unknown[]) => void
  error: (...args: unknown[]) => void
  warn: (...args: unknown[]) => void
  info: (...args: unknown[]) => void
  debug: (...args: unknown[]) => void
  getStdout: () => string
  getStderr: () => string
  clear: () => void
}

/** Helpers evaluated inside the VM realm to move data across the boundary. */
export type ReplSealers = {
  fn: <A extends unknown[], R>(f: (...args: A) => R) => (...args: A) => R
  clone: (value: unknown, seen?: WeakMap<object, unknown>) => unknown
  throwVM: (message: string) => never
  asyncData: (f: (input: any) => unknown) => unknown
  asyncDataN: (f: (...args: any[]) => unknown) => unknown
  asyncDataPropagate: (f: (input: any) => unknown) => unknown
}

export type ReplRegisteredTool = {
  name: string
  description: string
  schema: Record<string, unknown>
  handler: (args: Record<string, unknown>) => Promise<unknown>
  displayName?: string
}

/** REPL tool VM context — persists across REPL calls for state sharing */
export type ReplContext = {
  vmContext: Context
  registeredTools: Map<string, ReplRegisteredTool>
  reservedGlobals: Set<string>
  toolWrapperNames: Set<string>
  boundaryUuid: string | null
  console: ReplConsole
  sealers: ReplSealers
  // Cancels timers scheduled from inside the VM (agent teardown)
  clearAllTimers: () => void
  replayLog: ReplBlock[]
  helperState: ReplHelperState
}

/** Per-inner-call record built from repl_tool_call progress events. */
export type ReplToolEvent = {
  toolUseId: string
  toolName: string
  toolInput: unknown
  phase: 'start' | 'complete' | 'error'
  result?: unknown
  error?: string
}

export type ReplayResult =
  | { kind: 'ok'; consumed: number; total: number }
  | { kind: 'drift'; reason: string; consumed: number; total: number }
  | { kind: 'threw'; error: string }
