/**
 * The frontmatter of a memory file: `name`, `description` and `metadata`.
 * Reading normalizes into that shape; writing regenerates the block from it.
 */

import { parseFrontmatter } from '../utils/frontmatterParser.js'
import { stringifyYaml } from '../utils/yaml.js'

export type MemoryFrontmatter = {
  name: string | null
  description: string | null
  metadata: Readonly<Record<string, unknown>>
}

// Top-level keys with a place of their own; the others go into metadata
const RESERVED_KEYS = ['name', 'description', 'metadata']
const SLUG_REGEX = /^[a-z0-9_-]+$/
const MEMORY_NODE_TYPE = 'memory'

const nonEmptyString = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 ? value : null

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

// Other top-level keys (a flat `type:`, `created:`…) are read as metadata,
// where the metadata block itself takes precedence
const normalizeFrontmatter = (
  raw: Record<string, unknown>,
): MemoryFrontmatter => {
  const metadata = isPlainObject(raw.metadata) ? raw.metadata : {}
  const extra = Object.entries(raw).reduce<Record<string, unknown>>(
    (entries, [key, value]) => {
      if (RESERVED_KEYS.includes(key) || value == null) return entries
      entries[key] = value
      return entries
    },
    {},
  )
  return {
    name: nonEmptyString(raw.name),
    description: nonEmptyString(raw.description),
    metadata: Object.freeze({ ...extra, ...metadata }),
  }
}

/** The normalized frontmatter of a memory file, and the body after it. */
export function parseMemoryFile(content: string, sourcePath?: string) {
  const { frontmatter, content: body } = parseFrontmatter(content, sourcePath)
  return {
    frontmatter: normalizeFrontmatter(frontmatter as Record<string, unknown>),
    body,
  }
}

/** A metadata value that is a non-empty string, else null. */
export const getMetadataString = (
  frontmatter: MemoryFrontmatter,
  key: string,
): string | null => nonEmptyString(frontmatter.metadata[key])

export const mergeMetadata = (
  frontmatter: MemoryFrontmatter,
  patch: Record<string, unknown>,
): MemoryFrontmatter => ({
  ...frontmatter,
  metadata: Object.freeze({ ...frontmatter.metadata, ...patch }),
})

// A name that is not already a slug is reduced to one
const toSlug = (name: string): string =>
  SLUG_REGEX.test(name)
    ? name
    : name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')

/**
 * The whole file for `frontmatter` and `body`: `metadata.node_type` first,
 * null values dropped, the name slugified and the description left out when
 * there is none.
 */
export function serializeMemoryFile(
  frontmatter: MemoryFrontmatter,
  body: string,
): string {
  const metadata = Object.fromEntries(
    [
      ['node_type', MEMORY_NODE_TYPE],
      ...Object.entries(frontmatter.metadata).filter(
        ([key]) => key !== 'node_type',
      ),
    ].filter(([, value]) => value != null),
  )
  const header = {
    name: toSlug(frontmatter.name ?? ''),
    ...(frontmatter.description !== null
      ? { description: frontmatter.description }
      : {}),
    metadata,
  }
  const trimmed = body.replace(/^\n+/, '')
  return `---\n${stringifyYaml(header)}---\n\n${trimmed}`
}

/** How memory bodies link to each other. */
export const MEMORY_LINK_GUIDANCE = [
  "In the body, link to related memories with `[[name]]`, where `name` is the other memory's `name:` slug. Link liberally — a `[[name]]` that doesn't match an existing memory yet is fine; it marks something worth writing later, not an error.",
]

/** The frontmatter example of a memory prompt, for the types it saves. */
export function buildFrontmatterExample(types: readonly string[]): string[] {
  return [
    '```markdown',
    '---',
    'name: {{short-kebab-case-slug}}',
    'description: {{one-line summary — used to decide relevance in future conversations, so be specific}}',
    'metadata:',
    `  type: {{${types.join(', ')}}}`,
    '---',
    '',
    '{{memory content — for feedback/project types, structure as: rule/fact, then **Why:** and **How to apply:** lines. Link related memories with [[their-name]].}}',
    '```',
    '',
    ...MEMORY_LINK_GUIDANCE,
  ]
}
