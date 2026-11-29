import { logEvent } from '../../services/analytics/index.js'
import { getParserModule, type TsNode } from './bashParser.js'

export type Node = TsNode

export interface ParsedCommandData {
  rootNode: Node
  envVars: string[]
  commandNode: Node | null
  originalCommand: string
}

const MAX_COMMAND_LENGTH = 10000
const DECLARATION_COMMANDS = new Set([
  'export',
  'declare',
  'typeset',
  'readonly',
  'local',
  'unset',
  'unsetenv',
])
const ARGUMENT_TYPES = new Set(['word', 'string', 'raw_string', 'number'])
const SUBSTITUTION_TYPES = new Set([
  'command_substitution',
  'process_substitution',
])
const COMMAND_TYPES = new Set(['command', 'declaration_command'])

export async function parseCommand(
  command: string,
): Promise<ParsedCommandData | null> {
  if (!command || command.length > MAX_COMMAND_LENGTH) return null

  // The pure-TS parser is always available — no load step, no legacy
  // regex/shell-quote fallback.
  try {
    const rootNode = getParserModule().parse(command)
    if (!rootNode) return null

    const commandNode = findCommandNode(rootNode, null)
    const envVars = extractEnvVars(commandNode)

    return { rootNode, envVars, commandNode, originalCommand: command }
  } catch {
    return null
  }
}

/**
 * SECURITY: Sentinel for "parser was loaded and attempted, but aborted"
 * (timeout / node budget / Rust panic). Distinct from `null` (module not
 * loaded). Adversarial input can trigger abort under MAX_COMMAND_LENGTH:
 * `(( a[0][0]... ))` with ~2800 subscripts hits PARSE_TIMEOUT_MICROS.
 * Callers MUST treat this as fail-closed (too-complex), NOT route to legacy.
 */
export const PARSE_ABORTED = Symbol('parse-aborted')

/**
 * Raw parse — skips findCommandNode/extractEnvVars which the security
 * walker in ast.ts doesn't use. Saves one tree walk per bash command.
 *
 * Returns:
 *   - Node: parse succeeded
 *   - null: empty command
 *   - PARSE_ABORTED: over-length, or parse failed (timeout/panic)
 */
export async function parseCommandRaw(
  command: string,
): Promise<Node | null | typeof PARSE_ABORTED> {
  if (!command) return null
  // SECURITY: Over-length is fail-closed too. There is no legacy path left to
  // route to, so `null` here would read as "nothing to check".
  if (command.length > MAX_COMMAND_LENGTH) {
    logEvent('tengu_tree_sitter_parse_abort', {
      cmdLength: command.length,
      panic: false,
    })
    return PARSE_ABORTED
  }
  try {
    const result = getParserModule().parse(command)
    // SECURITY: null here = timeout/node-budget abort in
    // bashParser.ts (PARSE_TIMEOUT_MS=50, MAX_NODES=50_000).
    // Previously collapsed into `return null` → parse-unavailable → legacy
    // path, which lacks EVAL_LIKE_BUILTINS — `trap`, `enable`, `hash` leaked.
    if (result === null) {
      logEvent('tengu_tree_sitter_parse_abort', {
        cmdLength: command.length,
        panic: false,
      })
      return PARSE_ABORTED
    }
    return result
  } catch {
    logEvent('tengu_tree_sitter_parse_abort', {
      cmdLength: command.length,
      panic: true,
    })
    return PARSE_ABORTED
  }
}

export function findCommandNode(
  node: Node,
  parent: Node | null,
): Node | null {
  const { type, children } = node

  if (COMMAND_TYPES.has(type)) return node

  // Variable assignment followed by command
  if (type === 'variable_assignment' && parent) {
    return (
      parent.children.find(
        c => COMMAND_TYPES.has(c.type) && c.startIndex > node.startIndex,
      ) ?? null
    )
  }

  // Pipeline: recurse into first child (which may be a redirected_statement)
  if (type === 'pipeline') {
    for (const child of children) {
      const result = findCommandNode(child, node)
      if (result) return result
    }
    return null
  }

  // Redirected statement: find the command inside
  if (type === 'redirected_statement') {
    return children.find(c => COMMAND_TYPES.has(c.type)) ?? null
  }

  // Recursive search
  for (const child of children) {
    const result = findCommandNode(child, node)
    if (result) return result
  }

  return null
}

function extractEnvVars(commandNode: Node | null): string[] {
  if (!commandNode || commandNode.type !== 'command') return []

  const envVars: string[] = []
  for (const child of commandNode.children) {
    if (child.type === 'variable_assignment') {
      envVars.push(child.text)
    } else if (child.type === 'command_name' || child.type === 'word') {
      break
    }
  }
  return envVars
}

export function extractCommandArguments(commandNode: Node): string[] {
  // Declaration commands
  if (commandNode.type === 'declaration_command') {
    const firstChild = commandNode.children[0]
    return firstChild && DECLARATION_COMMANDS.has(firstChild.text)
      ? [firstChild.text]
      : []
  }

  const args: string[] = []
  let foundCommandName = false

  for (const child of commandNode.children) {
    if (child.type === 'variable_assignment') continue

    // Command name
    if (
      child.type === 'command_name' ||
      (!foundCommandName && child.type === 'word')
    ) {
      foundCommandName = true
      // command_name wraps the actual word/string node; unwrap so a quoted
      // name ("git") compares equal to the bare one.
      const nameNode = child.children[0] ?? child
      args.push(stripQuotes(nameNode.text))
      continue
    }

    // Arguments
    if (ARGUMENT_TYPES.has(child.type)) {
      args.push(argumentValue(child))
    } else if (child.type === 'concatenation') {
      // `--flag="x"` / `a'b'c`: join the unquoted pieces, unless a piece is
      // a substitution whose value can't be known statically.
      if (child.children.some(c => SUBSTITUTION_TYPES.has(c.type))) break
      args.push(child.children.map(argumentValue).join(''))
    } else if (SUBSTITUTION_TYPES.has(child.type)) {
      break
    }
  }
  return args
}

/**
 * The shell value of an argument node: bare words drop backslash escapes
 * (`\-rf` is `-rf`), quoted strings drop their quotes.
 */
function argumentValue(node: Node): string {
  if (node.type === 'word') return node.text.replace(/\\(.)/g, '$1')
  return stripQuotes(node.text)
}

function stripQuotes(text: string): string {
  return text.length >= 2 &&
    ((text[0] === '"' && text.at(-1) === '"') ||
      (text[0] === "'" && text.at(-1) === "'"))
    ? text.slice(1, -1)
    : text
}
