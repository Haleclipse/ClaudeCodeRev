import { textBefore } from '../../utils/stringUtils.js'
import type { ServerResourceTemplate } from './types.js'

/**
 * Helpers for @-mention completion of MCP resource templates (RFC 6570 URI
 * templates).
 */

type UriTemplateToken =
  | { type: 'literal'; value: string }
  | { type: 'variable'; name: string }

export type UriTemplateMatch = {
  template: ServerResourceTemplate
  /** Variable currently being typed */
  argName: string
  /** Partial value typed for argName so far */
  argValue: string
  /** Values of the variables before argName */
  resolvedArgs: Record<string, string>
  /** Offset in the input where argValue starts */
  valueStartIndex: number
}

/**
 * The replacement carried by a template suggestion's metadata: the text to put
 * in the input, and whether more of the template remains to fill in. Null for
 * other suggestions.
 */
export function getTemplateReplacement(
  metadata: unknown,
): { replacement: string; partial: boolean } | null {
  if (
    typeof metadata === 'object' &&
    metadata !== null &&
    'replacement' in metadata &&
    typeof metadata.replacement === 'string' &&
    'partial' in metadata &&
    typeof metadata.partial === 'boolean'
  ) {
    return {
      replacement: metadata.replacement,
      partial: metadata.partial,
    }
  }
  return null
}

/**
 * The literal part of a URI template before its first variable.
 */
export function getUriTemplateLiteralPrefix(uriTemplate: string): string {
  const braceIndex = uriTemplate.indexOf('{')
  return braceIndex === -1 ? uriTemplate : uriTemplate.slice(0, braceIndex)
}

/**
 * Whether the variable being completed is followed by a literal and another
 * variable, i.e. completing it still leaves more of the template to fill in.
 */
export function hasMoreTemplateVariables(match: UriTemplateMatch): boolean {
  const tokens = parseUriTemplate(match.template.uriTemplate)
  const resolvedCount = Object.keys(match.resolvedArgs).length
  let variableIndex = 0
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i]!.type !== 'variable') continue
    if (variableIndex === resolvedCount) {
      return (
        tokens[i + 1]?.type === 'literal' && tokens[i + 2]?.type === 'variable'
      )
    }
    variableIndex++
  }
  return false
}

/**
 * Splits a URI template into literal and variable tokens.
 */
function parseUriTemplate(uriTemplate: string): UriTemplateToken[] {
  const tokens: UriTemplateToken[] = []
  let i = 0
  let literalStart = 0
  while (i < uriTemplate.length) {
    if (uriTemplate[i] === '{') {
      if (i > literalStart) {
        tokens.push({
          type: 'literal',
          value: uriTemplate.slice(literalStart, i),
        })
      }
      const closeIndex = uriTemplate.indexOf('}', i)
      if (closeIndex === -1) {
        tokens.push({ type: 'literal', value: uriTemplate.slice(i) })
        return tokens
      }
      let name = uriTemplate.slice(i + 1, closeIndex)
      // Drop the RFC 6570 operator prefix and the explode / prefix-length
      // modifiers; for a variable list keep the first name.
      name = name.replace(/^[+#./;?&]/, '').replace(/\*$|:\d+$/, '')
      name = textBefore(name, ',')
      tokens.push({ type: 'variable', name })
      i = closeIndex + 1
      literalStart = i
    } else {
      i++
    }
  }
  if (literalStart < uriTemplate.length) {
    tokens.push({ type: 'literal', value: uriTemplate.slice(literalStart) })
  }
  return tokens
}

/**
 * Matches the typed input against a template. Returns the variable being
 * typed, or null when a literal doesn't match or the input already covers
 * the whole template.
 */
function matchUriTemplate(
  template: ServerResourceTemplate,
  input: string,
): UriTemplateMatch | null {
  const tokens = parseUriTemplate(template.uriTemplate)
  const resolvedArgs: Record<string, string> = {}
  let position = 0
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!
    if (token.type === 'literal') {
      const rest = input.slice(position)
      if (rest.length < token.value.length) return null
      if (!rest.startsWith(token.value)) return null
      position += token.value.length
    } else {
      const next = tokens[i + 1]
      const nextLiteral = next?.type === 'literal' ? next.value : null
      const rest = input.slice(position)
      if (nextLiteral) {
        const end = rest.indexOf(nextLiteral)
        if (end === -1) {
          return {
            template,
            argName: token.name,
            argValue: rest,
            resolvedArgs,
            valueStartIndex: position,
          }
        }
        resolvedArgs[token.name] = rest.slice(0, end)
        position += end
      } else {
        return {
          template,
          argName: token.name,
          argValue: rest,
          resolvedArgs,
          valueStartIndex: position,
        }
      }
    }
  }
  return null
}

/**
 * Picks the best-matching template of a server: most resolved variables,
 * then the latest value start, then the most variables.
 */
export function findBestTemplateMatch(
  input: string,
  templates: ServerResourceTemplate[],
): UriTemplateMatch | null {
  let best: UriTemplateMatch | null = null
  let bestRank: [number, number, number] = [-1, -1, -1]
  for (const template of templates) {
    const match = matchUriTemplate(template, input)
    if (!match) continue
    const rank: [number, number, number] = [
      Object.keys(match.resolvedArgs).length,
      match.valueStartIndex,
      (template.uriTemplate.match(/\{/g) ?? []).length,
    ]
    if (
      !best ||
      rank[0] > bestRank[0] ||
      (rank[0] === bestRank[0] && rank[1] > bestRank[1]) ||
      (rank[0] === bestRank[0] &&
        rank[1] === bestRank[1] &&
        rank[2] > bestRank[2])
    ) {
      best = match
      bestRank = rank
    }
  }
  return best
}

/**
 * Builds the input text after completing the current variable with `value`:
 * the input up to the value start, the value, and the literal that follows
 * the variable (and any variables directly after it) in the template.
 */
export function buildTemplateCompletionText(
  input: string,
  match: UriTemplateMatch,
  value: string,
): string {
  const prefix = input.slice(0, match.valueStartIndex)
  const tokens = parseUriTemplate(match.template.uriTemplate)
  let currentIndex = -1
  let variableIndex = 0
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i]!.type === 'variable') {
      if (variableIndex === Object.keys(match.resolvedArgs).length) {
        currentIndex = i
        break
      }
      variableIndex++
    }
  }
  let nextIndex = currentIndex + 1
  while (tokens[nextIndex]?.type === 'variable') nextIndex++
  const next = currentIndex >= 0 ? tokens[nextIndex] : undefined
  const suffix = next?.type === 'literal' ? next.value : ''
  return prefix + value + suffix
}
