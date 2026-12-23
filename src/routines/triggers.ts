// Parses the `schedule` / `on` keys of a routine's frontmatter into triggers.
import { parseCronExpression } from '../utils/cron.js'

export type RoutineFilter = {
  field: string
  op: string
  values: string[]
}

export type RoutineTrigger =
  | { type: 'cron'; expression: string }
  | {
      type: 'event'
      provider: string
      event: string
      filter: RoutineFilter[]
    }

type ParsedEntry = { trigger: RoutineTrigger | null; warnings: string[] }

const EVENT_NAME_RE = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/

/**
 * Parse all triggers declared in `frontmatter`. Entries that cannot be
 * understood are dropped and described in `warnings`.
 */
export function parseRoutineTriggers(frontmatter: Record<string, unknown>): {
  triggers: RoutineTrigger[]
  warnings: string[]
} {
  const warnings: string[] = []
  const triggers: RoutineTrigger[] = []
  for (const expression of toStringList(frontmatter.schedule)) {
    if (parseCronExpression(expression)) {
      triggers.push({ type: 'cron', expression })
    } else {
      warnings.push(`invalid cron expression "${expression}" in schedule`)
    }
  }
  for (const entry of toArray(frontmatter.on)) {
    const { trigger, warnings: entryWarnings } = parseOnEntry(entry)
    warnings.push(...entryWarnings)
    if (trigger) triggers.push(trigger)
  }
  return { triggers, warnings }
}

/** One `on:` item: an event name, a legacy string, or an `{event, ...}` map. */
function parseOnEntry(entry: unknown): ParsedEntry {
  if (typeof entry === 'string') {
    const value = entry.trim()
    if (EVENT_NAME_RE.test(value)) {
      return { trigger: eventTrigger(value, []), warnings: [] }
    }
    return parseLegacyTrigger(value)
  }
  if (isPlainObject(entry)) {
    const warnings: string[] = []
    const event = typeof entry.event === 'string' ? entry.event.trim() : ''
    if (!EVENT_NAME_RE.test(event)) {
      return {
        trigger: null,
        warnings: [`invalid event "${event || '<missing>'}" in on: entry`],
      }
    }
    const filter: RoutineFilter[] = []
    const branches = toStringList(entry.branches)
    if (branches.length > 0) {
      filter.push({ field: 'ref', op: 'in', values: branches })
    }
    const paths = toStringList(entry.paths)
    if (paths.length > 0) {
      filter.push({ field: 'paths', op: 'glob_any', values: paths })
    }
    const labels = toStringList(entry.labels)
    if (labels.length > 0) {
      filter.push({ field: 'labels', op: 'in', values: labels })
    }
    if (typeof entry.channel === 'string' && entry.channel.trim() !== '') {
      filter.push({
        field: 'channel',
        op: 'eq',
        values: [stripChannelHash(entry.channel)],
      })
    }
    filter.push(...parseWhere(entry.where, warnings))
    for (const item of toArray(entry.filter)) {
      const parsed = parseFilterItem(item)
      if (parsed) filter.push(parsed)
    }
    return { trigger: eventTrigger(event, filter), warnings }
  }
  return {
    trigger: null,
    warnings: ['on: entry must be a string or {event: ...} mapping'],
  }
}

/** `where:` is one field→predicate map, or a list of single-field maps. */
function parseWhere(where: unknown, warnings: string[]): RoutineFilter[] {
  if (where === undefined) return []
  if (Array.isArray(where)) {
    const filters: RoutineFilter[] = []
    for (const item of where) {
      if (!isPlainObject(item) || Object.keys(item).length !== 1) {
        warnings.push(
          'where: list element must be a single-field map {field: predicate}',
        )
        continue
      }
      filters.push(...parsePredicates(item, warnings))
    }
    return filters
  }
  if (isPlainObject(where)) return parsePredicates(where, warnings)
  warnings.push(
    'where: must be a map of field→predicate, or a list of single-field maps',
  )
  return []
}

/**
 * A predicate is a scalar (equality), a list of scalars (membership), or a map
 * of operator name to operand.
 */
function parsePredicates(
  predicates: Record<string, unknown>,
  warnings: string[],
): RoutineFilter[] {
  const filters: RoutineFilter[] = []
  for (const [field, predicate] of Object.entries(predicates)) {
    if (predicate === null || predicate === undefined) {
      warnings.push(`where: missing predicate for "${field}"`)
    } else if (isScalar(predicate)) {
      filters.push({ field, op: 'eq', values: [scalarToString(predicate)] })
    } else if (Array.isArray(predicate)) {
      if (predicate.length === 0) {
        warnings.push(`where: empty list for "${field}"`)
      } else if (predicate.every(isScalar)) {
        filters.push({ field, op: 'in', values: predicate.map(scalarToString) })
      } else {
        warnings.push(
          `where: list for "${field}" mixes scalars and objects; use {one_of: [...]} or an op object`,
        )
      }
    } else if (isPlainObject(predicate)) {
      const ops = Object.keys(predicate)
      if (ops.length === 0) {
        warnings.push(`where: empty predicate for "${field}"`)
      }
      for (const op of ops) {
        const filter = parseOperator(field, op, predicate[op], warnings)
        if (filter) filters.push(filter)
      }
    } else {
      warnings.push(`where: unsupported predicate for "${field}"`)
    }
  }
  return filters
}

const OPERATORS: Record<string, { op: string; list: boolean }> = {
  is: { op: 'eq', list: false },
  is_not: { op: 'not_in', list: false },
  one_of: { op: 'in', list: true },
  none_of: { op: 'not_in', list: true },
  starts_with: { op: 'starts_with', list: false },
  contains: { op: 'contains', list: false },
  matches: { op: 'matches', list: false },
  glob: { op: 'glob', list: false },
  eq: { op: 'eq', list: false },
  in: { op: 'in', list: true },
  not_in: { op: 'not_in', list: true },
}

const OPERATOR_NAMES = Object.keys(OPERATORS)

function parseOperator(
  field: string,
  op: string,
  value: unknown,
  warnings: string[],
): RoutineFilter | null {
  const name = op.toLowerCase()
  const operator = OPERATORS[name]
  if (!operator) {
    const suggestion = suggestOperator(name)
    warnings.push(
      `where: unknown op "${op}" on "${field}"${suggestion ? ` (did you mean "${suggestion}"?)` : ''}; valid ops: ${OPERATOR_NAMES.join(', ')}`,
    )
    return null
  }
  if (operator.list) {
    if (!Array.isArray(value)) {
      warnings.push(
        `where: "${op}" on "${field}" takes a list; use is/is_not for a single value`,
      )
      return null
    }
    if (value.length === 0) {
      warnings.push(`where: "${op}" on "${field}" needs at least one value`)
      return null
    }
    if (!value.every(isScalar)) {
      warnings.push(`where: "${op}" on "${field}" list must contain scalars`)
      return null
    }
    return { field, op: operator.op, values: value.map(scalarToString) }
  }
  if (Array.isArray(value)) {
    warnings.push(
      `where: "${op}" on "${field}" takes a single value; use one_of/none_of for a list`,
    )
    return null
  }
  if (!isScalar(value)) {
    warnings.push(`where: "${op}" on "${field}" needs a scalar value`)
    return null
  }
  return { field, op: operator.op, values: [scalarToString(value)] }
}

function isScalar(value: unknown): value is string | number | boolean {
  return (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  )
}

function scalarToString(value: unknown): string {
  return typeof value === 'string' ? value : String(value)
}

/** The operator name closest to `name`, if one is within two edits. */
function suggestOperator(name: string): string | undefined {
  let best: string | undefined
  let bestDistance = 3
  for (const candidate of OPERATOR_NAMES) {
    const distance = editDistance(name, candidate)
    if (distance < bestDistance) {
      bestDistance = distance
      best = candidate
    }
  }
  return best
}

/** Levenshtein distance using a single rolling row. */
function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    let diagonal = row[0]!
    row[0] = i
    for (let j = 1; j <= b.length; j++) {
      const above = row[j]!
      row[j] = Math.min(
        row[j]! + 1,
        row[j - 1]! + 1,
        diagonal + (a[i - 1] === b[j - 1] ? 0 : 1),
      )
      diagonal = above
    }
  }
  return row[b.length]!
}

/** Older `on:` spellings, rewritten to the current trigger shapes. */
function parseLegacyTrigger(value: string): ParsedEntry {
  const cronMatch = value.match(/^cron\(\s*(.+?)\s*\)$/)
  if (cronMatch) {
    const expression = cronMatch[1]!
    if (!parseCronExpression(expression)) {
      return {
        trigger: null,
        warnings: [`invalid cron expression in "${value}"`],
      }
    }
    return {
      trigger: { type: 'cron', expression },
      warnings: [
        `deprecated 'on: ${value}'; use top-level 'schedule: "${expression}"'`,
      ],
    }
  }
  if (value === 'github:pull-request-opened') {
    return {
      trigger: eventTrigger('github.pull_request.opened', []),
      warnings: [
        `deprecated 'on: ${value}'; use 'on: github.pull_request.opened'`,
      ],
    }
  }
  if (value === 'github:pull-request-merged') {
    return {
      trigger: eventTrigger('github.pull_request.merged', []),
      warnings: [
        `deprecated 'on: ${value}'; use 'on: github.pull_request.merged'`,
      ],
    }
  }
  const slackMatch = value.match(
    /^slack:new-message\(\s*channel\s*:\s*#?([^\s)]+)\s*\)$/,
  )
  if (slackMatch) {
    const channel = slackMatch[1]!
    return {
      trigger: eventTrigger('slack.message', [
        { field: 'channel', op: 'eq', values: [channel] },
      ]),
      warnings: [
        `deprecated 'on: ${value}'; use 'on: {event: slack.message, channel: ${channel}}'`,
      ],
    }
  }
  return { trigger: null, warnings: [`invalid trigger "${value}"`] }
}

/** The provider is the part of the event name before the first dot. */
function eventTrigger(event: string, filter: RoutineFilter[]): RoutineTrigger {
  const dot = event.indexOf('.')
  return { type: 'event', provider: event.slice(0, dot), event, filter }
}

/** A raw `filter:` item. The operator is passed through unchecked. */
function parseFilterItem(item: unknown): RoutineFilter | null {
  if (!isPlainObject(item)) return null
  const field = typeof item.field === 'string' ? item.field : ''
  const op = typeof item.op === 'string' ? item.op : ''
  if (!field || !op) return null
  return { field, op, values: toStringList(item.values) }
}

function stripChannelHash(channel: string): string {
  const trimmed = channel.trim()
  return trimmed.startsWith('#') ? trimmed.slice(1) : trimmed
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toArray(value: unknown): unknown[] {
  if (value === undefined || value === null) return []
  return Array.isArray(value) ? value : [value]
}

/** `value` as a list of trimmed, non-empty strings; other items are dropped. */
function toStringList(value: unknown): string[] {
  return toArray(value)
    .map(item => (typeof item === 'string' ? item.trim() : ''))
    .filter(item => item !== '')
}

/** `cron(<expression>)`, or the event name with `#<channel>` when filtered. */
function formatTrigger(trigger: RoutineTrigger): string {
  switch (trigger.type) {
    case 'cron':
      return `cron(${trigger.expression})`
    case 'event': {
      const channel = trigger.filter.find(f => f.field === 'channel')?.values[0]
      return channel ? `${trigger.event}#${channel}` : trigger.event
    }
  }
}

export function formatTriggers(triggers: RoutineTrigger[]): string {
  return triggers.map(formatTrigger).join(', ')
}
