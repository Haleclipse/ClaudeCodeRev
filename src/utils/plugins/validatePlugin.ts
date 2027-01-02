import type { Dirent, Stats } from 'fs'
import { readdir, readFile, stat } from 'fs/promises'
import * as path from 'path'
import { z } from 'zod/v4'
import { errorMessage, getErrnoCode, isENOENT } from '../errors.js'
import { editDistance } from '../findClosestCommand.js'
import { FRONTMATTER_REGEX } from '../frontmatterParser.js'
import { jsonParse } from '../slowOperations.js'
import { parseYaml } from '../yaml.js'
import {
  PluginHooksSchema,
  PluginManifestSchema,
  PluginMarketplaceEntrySchema,
  PluginMarketplaceSchema,
  PluginRelevanceSchema,
  PluginRelevanceSignalsSchema,
} from './schemas.js'
// Side-effect import; no visible usage.
import './unusedPluginSkillModule.js'

/**
 * Fields that belong in marketplace.json entries (PluginMarketplaceEntrySchema)
 * but not plugin.json (PluginManifestSchema). Plugin authors reasonably copy
 * one into the other. Surfaced as warnings by `claude plugin validate` since
 * they're a known confusion point — the load path silently strips all unknown
 * keys via zod's default behavior, so they're harmless at runtime but worth
 * flagging to authors.
 */
const MARKETPLACE_ONLY_MANIFEST_FIELDS = new Set([
  'category',
  'source',
  'tags',
  'strict',
  'id',
  'relevance',
])

// Keys of other manifest formats, with the format they come from
const OTHER_FORMAT_KEYS = new Map([
  ['publisher', 'a VS Code/Cursor extension manifest'],
  ['engines', 'a VS Code/Cursor extension manifest'],
  ['categories', 'a VS Code/Cursor extension manifest'],
  ['icon', 'a VS Code/Cursor extension manifest'],
  ['contributes', 'a VS Code/Cursor extension manifest'],
  ['activationEvents', 'a VS Code/Cursor extension manifest'],
  ['preview', 'a VS Code/Cursor extension manifest'],
  ['main', 'an npm package.json'],
  ['type', 'an npm package.json'],
  ['files', 'an npm package.json'],
  ['bin', 'an npm package.json'],
  ['scripts', 'an npm package.json'],
  ['private', 'an npm package.json'],
  ['bugs', 'an npm package.json'],
  ['contributors', 'an npm package.json'],
  ['dxt_version', 'an MCPB/DXT manifest'],
  ['mcpb_version', 'an MCPB/DXT manifest'],
  ['user_config', 'an MCPB/DXT manifest'],
  ['compatibility', 'an MCPB/DXT manifest'],
  ['server', 'an MCP server manifest'],
  ['tools', 'an MCP server manifest'],
  ['prompts', 'an MCP server manifest'],
  ['resources', 'an MCP server manifest'],
  ['logo', 'manifests across many tools'],
  ['readme', 'manifests across many tools'],
  ['changelog', 'manifests across many tools'],
  ['support', 'manifests across many tools'],
  ['privacy_policy', 'manifests across many tools'],
  ['privacy_policies', 'manifests across many tools'],
  ['terms_of_service', 'manifests across many tools'],
  ['_comment', 'manifests across many tools'],
  ['$id', 'a JSON Schema document'],
  ['$comment', 'a JSON Schema document'],
])

// Keys that other tools spell differently from Claude Code
const CROSS_TOOL_KEY_RENAMES = new Map([['user_config', 'userConfig']])

/** Components declared under `experimental` rather than at the top level. */
const EXPERIMENTAL_COMPONENT_KEYS = ['monitors', 'themes']

// The keys recognized under `experimental`
const KNOWN_EXPERIMENTAL_KEYS = new Set([
  'themes',
  'monitors',
  'outputStyles',
  'evals',
])

export type ValidationResult = {
  success: boolean
  errors: ValidationError[]
  warnings: ValidationWarning[]
  filePath: string
  fileType: 'plugin' | 'marketplace' | 'skill' | 'agent' | 'command' | 'hooks'
}

export type ValidationError = {
  path: string
  message: string
  code?: string
}

export type ValidationWarning = {
  path: string
  message: string
}

/**
 * The outcome of a set of validation results. With `strict`, warnings make
 * `allSuccess` false as well.
 */
export function summarizeValidationResults(
  results: ValidationResult[],
  options: { strict?: boolean },
): { noErrors: boolean; hasWarnings: boolean; allSuccess: boolean } {
  const noErrors = results.every(r => r.success)
  const hasWarnings = results.some(r => r.warnings.length > 0)
  return {
    noErrors,
    hasWarnings,
    allSuccess: options.strict ? noErrors && !hasWarnings : noErrors,
  }
}

function isValidRegExp(source: string): boolean {
  try {
    new RegExp(source)
    return true
  } catch {
    return false
  }
}

function describeValueType(value: unknown): string {
  return value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value
}

/**
 * Detect whether a file is a plugin manifest or marketplace manifest
 */
function detectManifestType(
  filePath: string,
): 'plugin' | 'marketplace' | 'unknown' {
  const fileName = path.basename(filePath)
  const dirName = path.basename(path.dirname(filePath))

  // Check filename patterns
  if (fileName === 'plugin.json') return 'plugin'
  if (fileName === 'marketplace.json') return 'marketplace'

  // Check if it's in .claude-plugin directory
  if (dirName === '.claude-plugin') {
    return 'plugin' // Most likely plugin.json
  }

  return 'unknown'
}

/**
 * Format Zod validation errors into a readable format
 */
function formatZodErrors(zodError: z.ZodError): ValidationError[] {
  return zodError.issues.map(error => ({
    path: error.path.join('.') || 'root',
    message: error.message,
    code: error.code,
  }))
}

/**
 * The known key closest to `key`, for a "did you mean" suggestion. Keys of
 * other manifest formats get none.
 */
function findSimilarKey(
  key: string,
  knownKeys: Set<string>,
): string | undefined {
  if (OTHER_FORMAT_KEYS.has(key)) return
  const maxDistance = key.length <= 3 ? 1 : 2
  const lowerKey = key.toLowerCase()
  let best: string | undefined
  let bestDistance = maxDistance + 1
  for (const candidate of knownKeys) {
    if (Math.abs(candidate.length - key.length) > maxDistance) continue
    if (candidate.toLowerCase() === lowerKey) return candidate
    const distance = editDistance(key, candidate)
    if (distance < bestDistance) {
      bestDistance = distance
      best = candidate
    }
  }
  return best
}

function unknownFieldMessage(
  key: string,
  knownKeys: Set<string>,
  marketplaceOnlyKeys?: Set<string>,
): string {
  if (marketplaceOnlyKeys?.has(key)) {
    return (
      `Field '${key}' belongs in the marketplace entry (marketplace.json), ` +
      `not plugin.json. It's harmless here but unused — Claude Code ` +
      `ignores it at load time.`
    )
  }
  const similarKey = findSimilarKey(key, knownKeys)
  if (similarKey) {
    return `Unknown field '${key}' — did you mean '${similarKey}'? Claude Code ignores unrecognized fields at load time, so this field has no effect.`
  }
  const renamedKey = CROSS_TOOL_KEY_RENAMES.get(key)
  if (renamedKey && knownKeys.has(renamedKey)) {
    return (
      `Field '${key}' is the cross-tool spelling of Claude Code's '${renamedKey}'. Rename it to '${renamedKey}' for Claude Code to read it (the option ` +
      'shapes differ slightly — re-run validate after renaming to check). ' +
      'As-is, Claude Code ignores it at load time.'
    )
  }
  const otherFormat = OTHER_FORMAT_KEYS.get(key)
  if (otherFormat) {
    return `Unknown field '${key}' (commonly seen in ${otherFormat}). Claude Code ignores unrecognized fields at load time, so it's safe to keep.`
  }
  return `Unknown field '${key}'. Claude Code ignores it at load time.`
}

/** Adds a warning for each key of `object` that is not a known one. */
function warnUnknownKeys(
  object: Record<string, unknown>,
  knownKeys: Set<string>,
  pathPrefix: string,
  warnings: ValidationWarning[],
  marketplaceOnlyKeys?: Set<string>,
): void {
  for (const key of Object.keys(object)) {
    if (knownKeys.has(key)) continue
    warnings.push({
      path: pathPrefix ? `${pathPrefix}.${key}` : key,
      message: unknownFieldMessage(key, knownKeys, marketplaceOnlyKeys),
    })
  }
}

/**
 * Check for parent-directory segments ('..') in a path string.
 *
 * For plugin.json component paths this is a security concern (escaping the plugin dir).
 * For marketplace.json source paths it's almost always a resolution-base misunderstanding:
 * paths resolve from the marketplace repo root, not from marketplace.json itself, so the
 * '..' a user added to "climb out of .claude-plugin/" is unnecessary. Callers pass `hint`
 * to attach the right explanation.
 */
function checkPathTraversal(
  p: string,
  field: string,
  errors: ValidationError[],
  hint?: string,
): void {
  if (p.includes('..')) {
    errors.push({
      path: field,
      message: hint
        ? `Path contains "..": ${p}. ${hint}`
        : `Path contains ".." which could be a path traversal attempt: ${p}`,
    })
  }
}

// Shown when a marketplace plugin source contains '..'. Most users hit this because
// they expect paths to resolve relative to marketplace.json (inside .claude-plugin/),
// but resolution actually starts at the marketplace repo root — see gh-29485.
// Computes a tailored "use X instead of Y" suggestion from the user's actual path
// rather than a hardcoded example (review feedback on #20895).
function marketplaceSourceHint(p: string): string {
  // Strip leading ../ segments: the '..' a user added to "climb out of
  // .claude-plugin/" is unnecessary since paths already start at the repo root.
  // If '..' appears mid-path (rare), fall back to a generic example.
  const stripped = p.replace(/^(\.\.\/)+/, '')
  const corrected = stripped !== p ? `./${stripped}` : './plugins/my-plugin'
  return (
    'Plugin source paths are resolved relative to the marketplace root (the directory ' +
    'containing .claude-plugin/), not relative to marketplace.json. ' +
    `Use "${corrected}" instead of "${p}".`
  )
}

/**
 * Validate a plugin manifest file (plugin.json)
 */
export async function validatePluginManifest(
  filePath: string,
): Promise<ValidationResult> {
  const errors: ValidationError[] = []
  const warnings: ValidationWarning[] = []
  const absolutePath = path.resolve(filePath)

  // Read file content — handle ENOENT / EISDIR / permission errors directly
  let content: string
  try {
    content = await readFile(absolutePath, { encoding: 'utf-8' })
  } catch (error: unknown) {
    const code = getErrnoCode(error)
    let message: string
    if (code === 'ENOENT') {
      message = `File not found: ${absolutePath}`
    } else if (code === 'EISDIR') {
      message = `Path is not a file: ${absolutePath}`
    } else {
      message = `Failed to read file: ${errorMessage(error)}`
    }
    return {
      success: false,
      errors: [{ path: 'file', message, code }],
      warnings: [],
      filePath: absolutePath,
      fileType: 'plugin',
    }
  }

  let parsed: unknown
  try {
    parsed = jsonParse(content)
  } catch (error) {
    return {
      success: false,
      errors: [
        {
          path: 'json',
          message: `Invalid JSON syntax: ${errorMessage(error)}`,
        },
      ],
      warnings: [],
      filePath: absolutePath,
      fileType: 'plugin',
    }
  }

  // Check for path traversal in the parsed JSON before schema validation
  // This ensures we catch security issues even if schema validation fails
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>

    // Check commands
    if (obj.commands) {
      const commands = Array.isArray(obj.commands)
        ? obj.commands
        : [obj.commands]
      commands.forEach((cmd, i) => {
        if (typeof cmd === 'string') {
          checkPathTraversal(cmd, `commands[${i}]`, errors)
        }
      })
    }

    // Check agents
    if (obj.agents) {
      const agents = Array.isArray(obj.agents) ? obj.agents : [obj.agents]
      agents.forEach((agent, i) => {
        if (typeof agent === 'string') {
          checkPathTraversal(agent, `agents[${i}]`, errors)
        }
      })
    }

    // Check skills: each entry names a directory, relative to the plugin root
    if (obj.skills) {
      const skills = Array.isArray(obj.skills) ? obj.skills : [obj.skills]
      const manifestDir = path.dirname(absolutePath)
      const pluginRoot =
        path.basename(manifestDir) === '.claude-plugin'
          ? path.dirname(manifestDir)
          : manifestDir
      for (const [i, skill] of skills.entries()) {
        if (typeof skill !== 'string') continue
        checkPathTraversal(skill, `skills[${i}]`, errors)
        if (skill.includes('..')) continue
        try {
          const stats = await stat(path.resolve(pluginRoot, skill))
          if (!stats.isDirectory()) {
            const parentDir = path.dirname(skill)
            const parentHint =
              path.basename(skill).toLowerCase() === 'skill.md' &&
              parentDir !== '.'
                ? ` — point to the parent directory '${parentDir}' instead`
                : ''
            errors.push({
              path: `skills[${i}]`,
              message: `Path is a file; skills entries must be directories containing SKILL.md${parentHint}: ${skill}`,
            })
          }
        } catch {}
      }
    }
  }

  // Validate against the schema. Unknown top-level keys are stripped, as on the
  // load path; they and unknown `experimental` keys are reported below as
  // warnings.
  const result = PluginManifestSchema().safeParse(parsed)

  if (!result.success) {
    errors.push(...formatZodErrors(result.error))
  }

  if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>
    warnUnknownKeys(
      obj,
      new Set(Object.keys(PluginManifestSchema().shape)),
      '',
      warnings,
      MARKETPLACE_ONLY_MANIFEST_FIELDS,
    )
    for (const key of EXPERIMENTAL_COMPONENT_KEYS) {
      if (key in obj) {
        warnings.push({
          path: key,
          message:
            `'${key}' is an experimental component; declare it under 'experimental.${key}' ` +
            `instead of at the top level. Top-level still loads for now but will be ` +
            `removed in a future release.`,
        })
      }
    }
    if ('experimental' in obj) {
      if (
        typeof obj.experimental === 'object' &&
        obj.experimental !== null &&
        !Array.isArray(obj.experimental)
      ) {
        warnUnknownKeys(
          obj.experimental as Record<string, unknown>,
          KNOWN_EXPERIMENTAL_KEYS,
          'experimental',
          warnings,
        )
      } else {
        warnings.push({
          path: 'experimental',
          message: `'experimental' must be an object containing component declarations; got ${describeValueType(obj.experimental)}. It will be ignored at load time.`,
        })
      }
    }
  }

  // Check for common issues and add warnings
  if (result.success) {
    const manifest = result.data

    // Warn if name isn't strict kebab-case. CC's schema only rejects spaces,
    // but the Claude.ai marketplace sync rejects non-kebab names. Surfacing
    // this here lets authors catch it in CI before the sync fails on them.
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(manifest.name)) {
      warnings.push({
        path: 'name',
        message:
          `Plugin name "${manifest.name}" is not kebab-case. Claude Code accepts ` +
          `it, but the Claude.ai marketplace sync requires kebab-case ` +
          `(lowercase letters, digits, and hyphens only, e.g., "my-plugin").`,
      })
    }

    // Warn if no version specified
    if (!manifest.version) {
      warnings.push({
        path: 'version',
        message:
          'No version specified. Consider adding a version following semver (e.g., "1.0.0")',
      })
    }

    // Warn if no description
    if (!manifest.description) {
      warnings.push({
        path: 'description',
        message:
          'No description provided. Adding a description helps users understand what your plugin does',
      })
    }

    // Warn if no author
    if (!manifest.author) {
      warnings.push({
        path: 'author',
        message:
          'No author information provided. Consider adding author details for plugin attribution',
      })
    }
  }

  return {
    success: errors.length === 0,
    errors,
    warnings,
    filePath: absolutePath,
    fileType: 'plugin',
  }
}

/**
 * Validate a marketplace manifest file (marketplace.json)
 */
export async function validateMarketplaceManifest(
  filePath: string,
): Promise<ValidationResult> {
  const errors: ValidationError[] = []
  const warnings: ValidationWarning[] = []
  const absolutePath = path.resolve(filePath)

  // Read file content — handle ENOENT / EISDIR / permission errors directly
  let content: string
  try {
    content = await readFile(absolutePath, { encoding: 'utf-8' })
  } catch (error: unknown) {
    const code = getErrnoCode(error)
    let message: string
    if (code === 'ENOENT') {
      message = `File not found: ${absolutePath}`
    } else if (code === 'EISDIR') {
      message = `Path is not a file: ${absolutePath}`
    } else {
      message = `Failed to read file: ${errorMessage(error)}`
    }
    return {
      success: false,
      errors: [{ path: 'file', message, code }],
      warnings: [],
      filePath: absolutePath,
      fileType: 'marketplace',
    }
  }

  let parsed: unknown
  try {
    parsed = jsonParse(content)
  } catch (error) {
    return {
      success: false,
      errors: [
        {
          path: 'json',
          message: `Invalid JSON syntax: ${errorMessage(error)}`,
        },
      ],
      warnings: [],
      filePath: absolutePath,
      fileType: 'marketplace',
    }
  }

  // Check for path traversal in plugin sources before schema validation
  // This ensures we catch security issues even if schema validation fails
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>

    if (Array.isArray(obj.plugins)) {
      obj.plugins.forEach((plugin: unknown, i: number) => {
        if (plugin && typeof plugin === 'object' && 'source' in plugin) {
          const source = (plugin as { source: unknown }).source
          // Check string sources (relative paths)
          if (typeof source === 'string') {
            checkPathTraversal(
              source,
              `plugins[${i}].source`,
              errors,
              marketplaceSourceHint(source),
            )
          }
          // Check object-source .path (git-subdir: subdirectory within the
          // remote repo, sparse-cloned). '..' here is a genuine traversal attempt
          // within the remote repo tree, not a marketplace-root misunderstanding —
          // keep the security framing (no marketplaceSourceHint). See #20895 review.
          if (
            source &&
            typeof source === 'object' &&
            'path' in source &&
            typeof (source as { path: unknown }).path === 'string'
          ) {
            checkPathTraversal(
              (source as { path: string }).path,
              `plugins[${i}].source.path`,
              errors,
            )
          }
        }
      })
    }
  }

  // Validate against the schema. Unknown keys are stripped, as on the load path;
  // those at the top level, in `metadata` and in plugin entries (with their
  // `experimental` and `relevance`) are reported below as warnings.
  // `relevance` is held to its limits here: at load time an invalid one turns
  // the whole entry into a placeholder.
  const relevanceSchema = PluginRelevanceSchema()
    .extend({
      topic: z.string().min(1).max(64).optional(),
      signals: PluginRelevanceSignalsSchema()
        .extend({
          cli: z.array(z.string().min(1).max(64)).max(10).optional(),
          filePath: z
            .string()
            .min(1)
            .max(256)
            .refine(isValidRegExp, 'must be a valid regular expression')
            .optional(),
          manifestDeps: z
            .array(
              z.object({
                file: z
                  .string()
                  .min(1)
                  .max(256)
                  .refine(isValidRegExp, 'must be a valid regular expression'),
                pattern: z
                  .string()
                  .min(1)
                  .max(256)
                  .refine(isValidRegExp, 'must be a valid regular expression'),
              }),
            )
            .min(1)
            .max(10)
            .optional(),
        })
        .refine(
          signals =>
            (signals.cli?.length ?? 0) > 0 ||
            !!signals.filePath ||
            (signals.manifestDeps?.length ?? 0) > 0,
          'must declare at least one signal (cli, filePath, or manifestDeps)',
        ),
    })
    .optional()
  const entrySchema = PluginMarketplaceEntrySchema()
    .extend({
      // A `relevance` that is not an object is treated as absent
      relevance: z.preprocess(
        value =>
          typeof value === 'object' && value !== null && !Array.isArray(value)
            ? value
            : undefined,
        relevanceSchema,
      ),
    })
    .refine(
      p => typeof p.source === 'string' || p.source.source !== 'unsupported',
      {
        message:
          "source.source: 'unsupported' is a parse-time placeholder and cannot be authored",
      },
    )
  const marketplaceSchema = PluginMarketplaceSchema().extend({
    plugins: z.array(entrySchema),
  })
  const result = marketplaceSchema.safeParse(parsed)

  if (!result.success) {
    errors.push(...formatZodErrors(result.error))
  }

  if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>
    warnUnknownKeys(
      obj,
      new Set(Object.keys(PluginMarketplaceSchema().shape)),
      '',
      warnings,
    )
    const metadata = obj.metadata
    if (
      typeof metadata === 'object' &&
      metadata !== null &&
      !Array.isArray(metadata)
    ) {
      warnUnknownKeys(
        metadata as Record<string, unknown>,
        new Set(
          Object.keys(
            PluginMarketplaceSchema().shape.metadata.unwrap().shape,
          ),
        ),
        'metadata',
        warnings,
      )
    }
    if (Array.isArray(obj.plugins)) {
      const entryKeys = new Set(
        Object.keys(PluginMarketplaceEntrySchema().shape),
      )
      const relevanceKeys = new Set(Object.keys(PluginRelevanceSchema().shape))
      const signalKeys = new Set(
        Object.keys(PluginRelevanceSignalsSchema().shape),
      )
      obj.plugins.forEach((plugin: unknown, i: number) => {
        if (
          typeof plugin !== 'object' ||
          plugin === null ||
          Array.isArray(plugin)
        ) {
          return
        }
        const entry = plugin as Record<string, unknown>
        warnUnknownKeys(entry, entryKeys, `plugins[${i}]`, warnings)
        const experimental = entry.experimental
        if (
          typeof experimental === 'object' &&
          experimental !== null &&
          !Array.isArray(experimental)
        ) {
          warnUnknownKeys(
            experimental as Record<string, unknown>,
            KNOWN_EXPERIMENTAL_KEYS,
            `plugins[${i}].experimental`,
            warnings,
          )
        } else if (experimental !== undefined) {
          warnings.push({
            path: `plugins[${i}].experimental`,
            message: `'experimental' must be an object containing component declarations; got ${describeValueType(experimental)}. It will be ignored at load time.`,
          })
        }
        const relevance = entry.relevance
        if (
          typeof relevance === 'object' &&
          relevance !== null &&
          !Array.isArray(relevance)
        ) {
          warnUnknownKeys(
            relevance as Record<string, unknown>,
            relevanceKeys,
            `plugins[${i}].relevance`,
            warnings,
          )
          const signals = (relevance as Record<string, unknown>).signals
          if (
            typeof signals === 'object' &&
            signals !== null &&
            !Array.isArray(signals)
          ) {
            warnUnknownKeys(
              signals as Record<string, unknown>,
              signalKeys,
              `plugins[${i}].relevance.signals`,
              warnings,
            )
          }
        } else if (relevance !== undefined) {
          warnings.push({
            path: `plugins[${i}].relevance`,
            message: `'relevance' must be an object containing topic and signals; got ${describeValueType(relevance)}. It will be ignored at load time.`,
          })
        }
      })
    }
  }

  // Check for common issues and add warnings
  if (result.success) {
    const marketplace = result.data

    // Warn if no plugins
    if (!marketplace.plugins || marketplace.plugins.length === 0) {
      warnings.push({
        path: 'plugins',
        message: 'Marketplace has no plugins defined',
      })
    }

    // Check each plugin entry
    if (marketplace.plugins) {
      marketplace.plugins.forEach((plugin, i) => {
        // Check for duplicate plugin names
        const duplicates = marketplace.plugins.filter(
          p => p.name === plugin.name,
        )
        if (duplicates.length > 1) {
          errors.push({
            path: `plugins[${i}].name`,
            message: `Duplicate plugin name "${plugin.name}" found in marketplace`,
          })
        }
      })

      // Version-mismatch check: for local-source entries that declare a
      // version, compare against the plugin's own plugin.json. At install
      // time, calculatePluginVersion (pluginVersioning.ts) prefers the
      // manifest version and silently ignores the entry version — so a
      // stale entry.version is invisible user confusion (marketplace UI
      // shows one version, /status shows another after install).
      // Only local sources: remote sources would need cloning to check.
      const manifestDir = path.dirname(absolutePath)
      const marketplaceRoot =
        path.basename(manifestDir) === '.claude-plugin'
          ? path.dirname(manifestDir)
          : manifestDir
      for (const [i, entry] of marketplace.plugins.entries()) {
        if (
          !entry.version ||
          typeof entry.source !== 'string' ||
          !entry.source.startsWith('./')
        ) {
          continue
        }
        const pluginDir = path.join(marketplaceRoot, entry.source)
        const pluginJsonPath = path.join(
          pluginDir,
          '.claude-plugin',
          'plugin.json',
        )
        let manifestVersion: string | undefined
        try {
          const raw = await readFile(pluginJsonPath, { encoding: 'utf-8' })
          try {
            const parsed = jsonParse(raw) as { version?: unknown }
            if (typeof parsed.version === 'string') {
              manifestVersion = parsed.version
            }
          } catch (e: unknown) {
            warnings.push({
              path: `plugins[${i}].source`,
              message: `Could not parse ${path.relative(marketplaceRoot, pluginJsonPath)} for version cross-check: ${errorMessage(e)}`,
            })
          }
        } catch (e: unknown) {
          // Missing plugin.json is someone else's error to report
          if (!isENOENT(e) && getErrnoCode(e) !== 'ENOTDIR') {
            warnings.push({
              path: `plugins[${i}].source`,
              message: `Could not read ${path.relative(marketplaceRoot, pluginJsonPath)} for version cross-check: ${errorMessage(e)}`,
            })
          }
        }
        if (manifestVersion && manifestVersion !== entry.version) {
          const relativeManifestPath = path.relative(
            marketplaceRoot,
            pluginJsonPath,
          )
          warnings.push({
            path: `plugins[${i}].version`,
            message:
              `Entry declares version "${entry.version}" but ${relativeManifestPath} says "${manifestVersion}". ` +
              `At install time, plugin.json wins (calculatePluginVersion precedence) — the entry version is silently ignored. ` +
              `Update this entry to "${manifestVersion}" to match.`,
          })
        }
      }
    }

    // Warn if neither description field is set
    if (!marketplace.description && !marketplace.metadata?.description) {
      warnings.push({
        path: 'description',
        message:
          'No marketplace description provided. Adding a description helps users understand what this marketplace offers',
      })
    }
  }

  return {
    success: errors.length === 0,
    errors,
    warnings,
    filePath: absolutePath,
    fileType: 'marketplace',
  }
}
/**
 * Validate the YAML frontmatter in a plugin component markdown file.
 *
 * The runtime loader (parseFrontmatter) silently drops unparseable YAML to a
 * debug log and returns an empty object. That's the right resilience choice
 * for the load path, but authors running `claude plugin validate` want a hard
 * signal. This re-parses the frontmatter block and surfaces what the loader
 * would silently swallow.
 */
function validateComponentFile(
  filePath: string,
  content: string,
  fileType: 'skill' | 'agent' | 'command',
): ValidationResult {
  const errors: ValidationError[] = []
  const warnings: ValidationWarning[] = []

  const match = content.match(FRONTMATTER_REGEX)
  if (!match) {
    warnings.push({
      path: 'frontmatter',
      message:
        'No frontmatter block found. Add YAML frontmatter between --- delimiters ' +
        'at the top of the file to set description and other metadata.',
    })
    return { success: true, errors, warnings, filePath, fileType }
  }

  const frontmatterText = match[1] || ''
  let parsed: unknown
  try {
    parsed = parseYaml(frontmatterText)
  } catch (e) {
    errors.push({
      path: 'frontmatter',
      message:
        `YAML frontmatter failed to parse: ${errorMessage(e)}. ` +
        `At runtime this ${fileType} loads with empty metadata (all frontmatter ` +
        `fields silently dropped).`,
    })
    return { success: false, errors, warnings, filePath, fileType }
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    errors.push({
      path: 'frontmatter',
      message:
        'Frontmatter must be a YAML mapping (key: value pairs), got ' +
        `${Array.isArray(parsed) ? 'an array' : parsed === null ? 'null' : typeof parsed}.`,
    })
    return { success: false, errors, warnings, filePath, fileType }
  }

  const fm = parsed as Record<string, unknown>

  // description: must be scalar. coerceDescriptionToString logs+drops arrays/objects at runtime.
  if (fm.description !== undefined) {
    const d = fm.description
    if (
      typeof d !== 'string' &&
      typeof d !== 'number' &&
      typeof d !== 'boolean' &&
      d !== null
    ) {
      errors.push({
        path: 'description',
        message:
          `description must be a string, got ${Array.isArray(d) ? 'array' : typeof d}. ` +
          `At runtime this value is dropped.`,
      })
    }
  } else {
    warnings.push({
      path: 'description',
      message:
        `No description in frontmatter. A description helps users and Claude ` +
        `understand when to use this ${fileType}.`,
    })
  }

  // name: if present, must be a string (skills/commands use it as displayName;
  // plugin agents use it as the agentType stem — non-strings would stringify to garbage)
  if (
    fm.name !== undefined &&
    fm.name !== null &&
    typeof fm.name !== 'string'
  ) {
    errors.push({
      path: 'name',
      message: `name must be a string, got ${typeof fm.name}.`,
    })
  }

  // allowed-tools: string or array of strings
  const at = fm['allowed-tools']
  if (at !== undefined && at !== null) {
    if (typeof at !== 'string' && !Array.isArray(at)) {
      errors.push({
        path: 'allowed-tools',
        message: `allowed-tools must be a string or array of strings, got ${typeof at}.`,
      })
    } else if (Array.isArray(at) && at.some(t => typeof t !== 'string')) {
      errors.push({
        path: 'allowed-tools',
        message: 'allowed-tools array must contain only strings.',
      })
    }
  }

  // shell: 'bash' | 'powershell' (controls !`cmd` block routing)
  const sh = fm.shell
  if (sh !== undefined && sh !== null) {
    if (typeof sh !== 'string') {
      errors.push({
        path: 'shell',
        message: `shell must be a string, got ${typeof sh}.`,
      })
    } else {
      // Normalize to match parseShellFrontmatter() runtime behavior —
      // `shell: PowerShell` should not fail validation but work at runtime.
      const normalized = sh.trim().toLowerCase()
      if (normalized !== 'bash' && normalized !== 'powershell') {
        errors.push({
          path: 'shell',
          message: `shell must be 'bash' or 'powershell', got '${sh}'.`,
        })
      }
    }
  }

  return { success: errors.length === 0, errors, warnings, filePath, fileType }
}

/**
 * Validate a plugin's hooks.json file. Unlike frontmatter, this one HARD-ERRORS
 * at runtime (pluginLoader uses .parse() not .safeParse()) — a bad hooks.json
 * breaks the whole plugin. Surfacing it here is essential.
 */
async function validateHooksJson(filePath: string): Promise<ValidationResult> {
  let content: string
  try {
    content = await readFile(filePath, { encoding: 'utf-8' })
  } catch (e: unknown) {
    const code = getErrnoCode(e)
    // ENOENT is fine — hooks are optional
    if (code === 'ENOENT') {
      return {
        success: true,
        errors: [],
        warnings: [],
        filePath,
        fileType: 'hooks',
      }
    }
    return {
      success: false,
      errors: [
        { path: 'file', message: `Failed to read file: ${errorMessage(e)}` },
      ],
      warnings: [],
      filePath,
      fileType: 'hooks',
    }
  }

  let parsed: unknown
  try {
    parsed = jsonParse(content)
  } catch (e) {
    return {
      success: false,
      errors: [
        {
          path: 'json',
          message:
            `Invalid JSON syntax: ${errorMessage(e)}. ` +
            `At runtime this breaks the entire plugin load.`,
        },
      ],
      warnings: [],
      filePath,
      fileType: 'hooks',
    }
  }

  const result = PluginHooksSchema().safeParse(parsed)
  if (!result.success) {
    return {
      success: false,
      errors: formatZodErrors(result.error),
      warnings: [],
      filePath,
      fileType: 'hooks',
    }
  }

  return {
    success: true,
    errors: [],
    warnings: [],
    filePath,
    fileType: 'hooks',
  }
}

/**
 * Recursively collect .md files under a directory. Uses withFileTypes to
 * avoid a stat per entry. Returns absolute paths so error messages stay
 * readable.
 */
async function collectMarkdown(
  dir: string,
  isSkillsDir: boolean,
): Promise<string[]> {
  let entries: Dirent[]
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (e: unknown) {
    const code = getErrnoCode(e)
    if (code === 'ENOENT' || code === 'ENOTDIR') return []
    throw e
  }

  // Skills use <name>/SKILL.md — only descend one level, only collect SKILL.md.
  // Matches the runtime loader: single .md files in skills/ are NOT loaded,
  // and subdirectories of a skill dir aren't scanned. Paths are speculative
  // (the subdir may lack SKILL.md); the caller handles ENOENT.
  if (isSkillsDir) {
    return entries
      .filter(e => e.isDirectory())
      .map(e => path.join(dir, e.name, 'SKILL.md'))
  }

  // Commands/agents: recurse and collect all .md files.
  const out: string[] = []
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...(await collectMarkdown(full, false)))
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      out.push(full)
    }
  }
  return out
}

/**
 * Validate the content files inside a plugin directory — skills, agents,
 * commands, and hooks.json. Scans the default component directories (the
 * manifest can declare custom paths but the default layout covers the vast
 * majority of plugins; this is a linter, not a loader).
 *
 * Returns one ValidationResult per file that has errors or warnings. A clean
 * plugin returns an empty array.
 */
export async function validatePluginContents(
  pluginDir: string,
): Promise<ValidationResult[]> {
  const results: ValidationResult[] = []

  // A CLAUDE.md at the plugin root is not loaded as project context
  const rootContextFileNames = new Set(['claude.md', 'claude.local.md'])
  let rootEntries: Dirent[] = []
  try {
    rootEntries = await readdir(pluginDir, { withFileTypes: true })
  } catch {}
  for (const entry of rootEntries) {
    if (
      !entry.isFile() ||
      !rootContextFileNames.has(entry.name.toLowerCase())
    ) {
      continue
    }
    const isLocal = entry.name.toLowerCase() === 'claude.local.md'
    const hint = isLocal
      ? 'Remove it from the plugin root.'
      : 'To ship context with your plugin, use a skill (skills/<name>/SKILL.md) instead.'
    results.push({
      success: true,
      errors: [],
      warnings: [
        {
          path: 'root',
          message: `${entry.name} at the plugin root is not loaded as project context. ${hint}`,
        },
      ],
      filePath: path.join(pluginDir, entry.name),
      fileType: 'plugin',
    })
  }

  const dirs: Array<['skill' | 'agent' | 'command', string]> = [
    ['skill', path.join(pluginDir, 'skills')],
    ['agent', path.join(pluginDir, 'agents')],
    ['command', path.join(pluginDir, 'commands')],
  ]

  for (const [fileType, dir] of dirs) {
    const files = await collectMarkdown(dir, fileType === 'skill')
    for (const filePath of files) {
      let content: string
      try {
        content = await readFile(filePath, { encoding: 'utf-8' })
      } catch (e: unknown) {
        // ENOENT is expected for speculative skill paths (subdirs without SKILL.md)
        if (isENOENT(e)) continue
        results.push({
          success: false,
          errors: [
            { path: 'file', message: `Failed to read: ${errorMessage(e)}` },
          ],
          warnings: [],
          filePath,
          fileType,
        })
        continue
      }
      const r = validateComponentFile(filePath, content, fileType)
      if (r.errors.length > 0 || r.warnings.length > 0) {
        results.push(r)
      }
    }
  }

  const hooksResult = await validateHooksJson(
    path.join(pluginDir, 'hooks', 'hooks.json'),
  )
  if (hooksResult.errors.length > 0 || hooksResult.warnings.length > 0) {
    results.push(hooksResult)
  }

  return results
}

/**
 * Validate a manifest file or directory (auto-detects type)
 */
export async function validateManifest(
  filePath: string,
): Promise<ValidationResult> {
  const absolutePath = path.resolve(filePath)

  // Stat path to check if it's a directory — handle ENOENT inline
  let stats: Stats | null = null
  try {
    stats = await stat(absolutePath)
  } catch (e: unknown) {
    if (!isENOENT(e)) {
      throw e
    }
  }

  if (stats?.isDirectory()) {
    // Look for manifest files in .claude-plugin directory
    // Prefer marketplace.json over plugin.json
    const marketplacePath = path.join(
      absolutePath,
      '.claude-plugin',
      'marketplace.json',
    )
    const marketplaceResult = await validateMarketplaceManifest(marketplacePath)
    // Only fall through if the marketplace file was not found (ENOENT / ENOTDIR)
    const marketplaceErrorCode = marketplaceResult.errors[0]?.code
    if (
      marketplaceErrorCode !== 'ENOENT' &&
      marketplaceErrorCode !== 'ENOTDIR'
    ) {
      return marketplaceResult
    }

    const pluginPath = path.join(absolutePath, '.claude-plugin', 'plugin.json')
    const pluginResult = await validatePluginManifest(pluginPath)
    const pluginErrorCode = pluginResult.errors[0]?.code
    if (pluginErrorCode !== 'ENOENT' && pluginErrorCode !== 'ENOTDIR') {
      return pluginResult
    }

    return {
      success: false,
      errors: [
        {
          path: 'directory',
          message: `No manifest found in directory. Expected .claude-plugin/marketplace.json or .claude-plugin/plugin.json`,
        },
      ],
      warnings: [],
      filePath: absolutePath,
      fileType: 'plugin',
    }
  }

  const manifestType = detectManifestType(filePath)

  switch (manifestType) {
    case 'plugin':
      return validatePluginManifest(filePath)
    case 'marketplace':
      return validateMarketplaceManifest(filePath)
    case 'unknown': {
      // Try to parse and guess based on content
      try {
        const content = await readFile(absolutePath, { encoding: 'utf-8' })
        const parsed = jsonParse(content) as Record<string, unknown>

        // Heuristic: if it has a "plugins" array, it's probably a marketplace
        if (Array.isArray(parsed.plugins)) {
          return validateMarketplaceManifest(filePath)
        }
      } catch (e: unknown) {
        const code = getErrnoCode(e)
        if (code === 'ENOENT') {
          return {
            success: false,
            errors: [
              {
                path: 'file',
                message: `File not found: ${absolutePath}`,
              },
            ],
            warnings: [],
            filePath: absolutePath,
            fileType: 'plugin', // Default to plugin for error reporting
          }
        }
        // Fall through to default validation for other errors (e.g., JSON parse)
      }

      // Default: validate as plugin manifest
      return validatePluginManifest(filePath)
    }
  }
}
