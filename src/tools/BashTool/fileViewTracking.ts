import {
  parseCommandArgv,
  splitCommand_DEPRECATED,
} from '../../utils/bash/commands.js'
import type { FileStateCache } from '../../utils/fileStateCache.js'
import { getFsImplementation } from '../../utils/fsOperations.js'
import { expandPath } from '../../utils/path.js'

/**
 * A file (or line range of a file) whose content a Bash command printed
 * verbatim — the same thing the model would have seen from a Read call.
 */
type FileView = {
  filePath: string
  startLine: number | undefined
  endLine: number | undefined
  // `tail`: the number of lines shown from the end of the file
  tailLines?: number
}

// Lines `head` / `tail` show when no count is given
const HEAD_DEFAULT_LINES = 10
const TAIL_DEFAULT_LINES = 10

// sed -n 'X,Yp' / sed -n 'Xp'
const SED_RANGE_PRINT_RE = /^(\d+),(\d+)p$/
const SED_LINE_PRINT_RE = /^(\d+)p$/

// Output-only commands that may accompany a view in a compound command
// (`echo "---" && cat a`) without changing what the model sees of the file.
const NEUTRAL_COMMAND_RE = /^\s*(echo|printf|true|:)\b/

/**
 * Extracts the file views from a command made only of `cat` / `sed -n` /
 * `head` / `tail` views (plus neutral echo/printf). Anything else — pipes,
 * redirections, other commands — means the output can't be trusted to be the
 * file content.
 */
function extractFileViews(command: string): FileView[] {
  if (/[|<>]/.test(command)) return []
  let parts: string[]
  try {
    parts = splitCommand_DEPRECATED(command)
  } catch {
    return []
  }
  if (parts.length === 0) return []

  const views: FileView[] = []
  for (const part of parts) {
    const view =
      parseSedPrintView(part) ??
      parseCatView(part) ??
      parseHeadView(part) ??
      parseTailView(part)
    if (view) {
      views.push(view)
    } else if (parts.length > 1 && !NEUTRAL_COMMAND_RE.test(part)) {
      return []
    }
  }
  return views
}

/**
 * `sed -n 'X,Yp' file` / `sed -n 'Xp' file` → a line-range view.
 * Rejects in-place edits and -e/--expression scripts.
 */
function parseSedPrintView(command: string): FileView | null {
  let argv: string[]
  try {
    argv = parseCommandArgv(command)
  } catch {
    return null
  }
  if (argv[0] !== 'sed') return null

  let quiet = false
  let script: string | null = null
  let filePath: string | null = null
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg.startsWith('-')) {
      if (arg.startsWith('--')) {
        if (arg === '--in-place' || arg.startsWith('--in-place=')) return null
        if (arg === '--expression') return null
        if (arg === '--quiet' || arg === '--silent') quiet = true
      } else {
        if (arg.includes('i')) return null
        if (arg === '-e') return null
        if (arg.includes('n')) quiet = true
      }
      continue
    }
    if (script === null) script = arg
    else if (filePath === null) filePath = arg
    else return null
  }
  if (!quiet || script === null || filePath === null) return null

  const range = SED_RANGE_PRINT_RE.exec(script)
  if (range) {
    return {
      filePath,
      startLine: Number(range[1]),
      endLine: Number(range[2]),
    }
  }
  const single = SED_LINE_PRINT_RE.exec(script)
  if (single) {
    const line = Number(single[1])
    return { filePath, startLine: line, endLine: line }
  }
  return null
}

/** `cat file` / `cat -n file` → a whole-file view. */
function parseCatView(command: string): FileView | null {
  let argv: string[]
  try {
    argv = parseCommandArgv(command)
  } catch {
    return null
  }
  if (argv[0] !== 'cat') return null

  let filePath: string | null = null
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg.startsWith('-')) {
      if (arg !== '-n' && arg !== '--number') return null
      continue
    }
    if (filePath !== null) return null
    filePath = arg
  }
  if (filePath === null || filePath === '-') return null
  return { filePath, startLine: undefined, endLine: undefined }
}

/**
 * The count and single file of a `head` / `tail` command line. Only `-n N`,
 * `--lines N`, `--lines=N`, `-nN` and `-N` are accepted; `-` (stdin), a zero
 * count, a second file or any other option gives null.
 */
function parseHeadTailArgs(
  argv: string[],
  defaultCount: number,
): { count: number; filePath: string } | null {
  let count: number | null = null
  let filePath: string | null = null
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '-n' || arg === '--lines') {
      const value = argv[++i]
      if (value === undefined) return null
      if (!/^\d+$/.test(value)) return null
      count = Number(value)
      continue
    }
    if (arg.startsWith('--lines=')) {
      const value = arg.slice(8)
      if (!/^\d+$/.test(value)) return null
      count = Number(value)
      continue
    }
    if (/^-n\d+$/.test(arg)) {
      count = Number(arg.slice(2))
      continue
    }
    if (/^-\d+$/.test(arg)) {
      count = Number(arg.slice(1))
      continue
    }
    if (arg.startsWith('-')) return null
    if (filePath !== null) return null
    filePath = arg
  }
  if (filePath === null || filePath === '-') return null
  if (count === 0) return null
  return { count: count ?? defaultCount, filePath }
}

/** `head file` → a view of lines 1 to N. */
function parseHeadView(command: string): FileView | null {
  let argv: string[]
  try {
    argv = parseCommandArgv(command)
  } catch {
    return null
  }
  if (argv[0] !== 'head') return null

  const parsed = parseHeadTailArgs(argv, HEAD_DEFAULT_LINES)
  if (parsed === null) return null
  return { filePath: parsed.filePath, startLine: 1, endLine: parsed.count }
}

/** `tail file` → a view of the last N lines. */
function parseTailView(command: string): FileView | null {
  let argv: string[]
  try {
    argv = parseCommandArgv(command)
  } catch {
    return null
  }
  if (argv[0] !== 'tail') return null

  const parsed = parseHeadTailArgs(argv, TAIL_DEFAULT_LINES)
  if (parsed === null) return null
  return {
    filePath: parsed.filePath,
    startLine: undefined,
    endLine: undefined,
    tailLines: parsed.count,
  }
}

/**
 * Records files viewed via `cat` / `sed -n` / `head` / `tail` in
 * readFileState, so Edit works on them without a separate Read call. Existing
 * entries (from Read) win.
 */
export async function recordFileViewsFromCommand(
  command: string,
  readFileState: FileStateCache,
  signal: AbortSignal,
): Promise<void> {
  const views = extractFileViews(command)
  if (views.length === 0) return

  const fs = getFsImplementation()
  await Promise.all(
    views.map(async view => {
      const fullPath = expandPath(view.filePath)
      if (readFileState.has(fullPath)) return
      try {
        const stats = await fs.stat(fullPath)
        if (stats.size > 10 * 1024 * 1024) return
        if (signal.aborted) return
        const fileContent = await fs.readFile(fullPath, { encoding: 'utf8' })
        let content: string
        let offset: number | undefined
        let limit: number | undefined
        if (view.tailLines !== undefined) {
          const lines = fileContent.split('\n')
          if (lines.length > 0 && lines.at(-1) === '') lines.pop()
          if (lines.length === 0) return
          const count = Math.min(view.tailLines, lines.length)
          const start = lines.length - count + 1
          content = lines.slice(start - 1).join('\n')
          offset = start
          limit = count
        } else if (view.startLine === undefined) {
          content = fileContent
        } else {
          const lines = fileContent.split('\n')
          const start = Math.max(1, view.startLine)
          const end = Math.max(start, view.endLine ?? start)
          if (start > lines.length) return
          content = lines.slice(start - 1, end).join('\n')
          offset = start
          limit = end - start + 1
        }
        readFileState.set(fullPath, {
          content,
          timestamp: Math.floor(stats.mtimeMs),
          offset,
          limit,
        })
      } catch {
        // Unreadable or vanished — leave readFileState untouched
      }
    }),
  )
}
