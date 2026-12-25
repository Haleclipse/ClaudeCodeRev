/**
 * Release tags for plugins (`claude plugin tag`, `/plugin tag`).
 *
 * Tags are named `<name>--v<version>`, the format dependency version
 * resolution reads. Planning validates the plugin and any enclosing
 * marketplace entry; executing creates (and optionally pushes) the tag.
 */

import { readFile, stat } from 'fs/promises'
import { dirname, join, relative, resolve, sep } from 'path'
import { valid } from 'semver'
import { isSafeRefName } from 'src/utils/primitives/index.js'
import { getCwd } from '../cwd.js'
import { errorMessage, isENOENT } from '../errors.js'
import { execFileNoThrow } from '../execFileNoThrow.js'
import { findGitRoot } from '../git.js'
import { jsonParse } from '../slowOperations.js'
import { getPluginVersionTag } from './pluginVersioning.js'
import {
  type PluginMarketplace,
  type PluginMarketplaceEntry,
  PluginMarketplaceSchema,
} from './schemas.js'
import {
  validatePluginContents,
  validatePluginManifest,
  type ValidationResult,
} from './validatePlugin.js'

export type PluginTagPlan = {
  pluginName: string
  version: string
  versionFrom: 'plugin.json' | 'marketplace entry'
  tag: string
  pluginRoot: string
  gitRoot: string
  marketplace:
    | { path: string; entryIndex: number; entryVersion: string | undefined }
    | undefined
  validation: ValidationResult[]
}

export type PluginTagPlanResult =
  | { ok: true; warnings: string[]; plan: PluginTagPlan; error?: never }
  | { ok: false; error: string; warnings: string[]; plan?: never }

export type PluginTagOptions = {
  push: boolean
  force: boolean
  message?: string
  remote: string
}

export type PluginTagResult =
  | { ok: true; pushed: boolean; error?: never }
  | { ok: false; error: string; pushed?: never }

type MarketplaceEntryMatch = {
  path: string
  entryIndex: number
  entry: PluginMarketplaceEntry
}

/**
 * Check the plugin and work out the tag to create for it.
 */
export async function planPluginTag(
  inputPath: string,
  options: { force?: boolean } = {},
): Promise<PluginTagPlanResult> {
  const warnings: string[] = []
  const target = await resolvePluginForTag(inputPath)
  if (!target.ok) {
    return { ok: false, error: target.error, warnings }
  }
  const { pluginRoot, manifestPath, manifest } = target

  const manifestValidation = await validatePluginManifest(manifestPath)
  const validation = [manifestValidation]
  if (manifestValidation.success) {
    validation.push(...(await validatePluginContents(pluginRoot)))
  }
  for (const result of validation) {
    for (const warning of result.warnings) {
      warnings.push(
        `${relative(getCwd(), result.filePath)}: ${warning.message}`,
      )
    }
  }
  const failed = validation.find(result => !result.success)
  if (failed) {
    const details = failed.errors
      .map(error => `  ${error.path}: ${error.message}`)
      .join('\n')
    return {
      ok: false,
      error: `Plugin validation failed for ${failed.filePath}:\n${details}`,
      warnings,
    }
  }

  const pluginName = manifest.name
  if (typeof pluginName !== 'string' || pluginName.length === 0) {
    return {
      ok: false,
      error: `plugin.json at ${manifestPath} has no "name" field`,
      warnings,
    }
  }

  const marketplaceEntry = await findEnclosingMarketplaceEntry(
    pluginRoot,
    pluginName,
  )
  const manifestVersion =
    typeof manifest.version === 'string' && manifest.version.length > 0
      ? manifest.version
      : undefined
  let version: string
  let versionFrom: PluginTagPlan['versionFrom']
  if (manifestVersion !== undefined) {
    version = manifestVersion
    versionFrom = 'plugin.json'
  } else if (marketplaceEntry?.entry.version) {
    version = marketplaceEntry.entry.version
    versionFrom = 'marketplace entry'
  } else {
    return {
      ok: false,
      error:
        `No version to tag. Set "version" in ${relative(getCwd(), manifestPath)}` +
        (marketplaceEntry
          ? ` or in the marketplace entry at ${relative(getCwd(), marketplaceEntry.path)} plugins[${marketplaceEntry.entryIndex}].`
          : '.') +
        ' Tags are only used for dependency version constraints, which require an explicit semver — the git-SHA fallback does not need a tag.',
      warnings,
    }
  }
  if (
    marketplaceEntry?.entry.version &&
    manifestVersion !== undefined &&
    marketplaceEntry.entry.version !== manifestVersion
  ) {
    return {
      ok: false,
      error: `Version mismatch: plugin.json says "${manifestVersion}" but ${relative(getCwd(), marketplaceEntry.path)} plugins[${marketplaceEntry.entryIndex}].version says "${marketplaceEntry.entry.version}". plugin.json wins at install time, so update the marketplace entry to "${manifestVersion}" (or remove it) before tagging.`,
      warnings,
    }
  }
  if (valid(version) === null) {
    return {
      ok: false,
      error: `Version "${version}" is not valid semver. Dependency resolution (resolveVersionRange) ignores tags whose suffix doesn't parse as semver, so this tag would never be selected.`,
      warnings,
    }
  }

  const tag = getPluginVersionTag(pluginName, version)
  if (!isSafeRefName(tag)) {
    return {
      ok: false,
      error: `Computed tag name "${tag}" is not a valid git ref. Check the plugin name for characters git rejects (spaces, ~, ^, :, ?, *, [, \\, or sequences like .., @{, //).`,
      warnings,
    }
  }
  const gitRoot = findGitRoot(pluginRoot)
  if (gitRoot === null) {
    return {
      ok: false,
      error: `${pluginRoot} is not inside a git repository. Dependency tags are resolved via git ls-remote, so the plugin must live in a git repo.`,
      warnings,
    }
  }

  if (!options.force) {
    const dirty = await getUncommittedFiles(
      gitRoot,
      marketplaceEntry ? [pluginRoot, marketplaceEntry.path] : [pluginRoot],
    )
    if (dirty.length > 0) {
      const listed = dirty.slice(0, 5).join('\n  ')
      const more = dirty.length > 5 ? `\n  …and ${dirty.length - 5} more` : ''
      return {
        ok: false,
        error: `Uncommitted changes affecting this release — commit them first so the tag points at the version you intend to release (or use --force):\n  ${listed}${more}`,
        warnings,
      }
    }
  }
  if (!options.force) {
    if (await tagExists(gitRoot, tag)) {
      return {
        ok: false,
        error: `Tag "${tag}" already exists locally. Bump the version in ${versionFrom}, or re-run with --force to move the tag.`,
        warnings,
      }
    }
  }

  return {
    ok: true,
    warnings,
    plan: {
      pluginName,
      version,
      versionFrom,
      tag,
      pluginRoot,
      gitRoot,
      marketplace: marketplaceEntry
        ? {
            path: marketplaceEntry.path,
            entryIndex: marketplaceEntry.entryIndex,
            entryVersion: marketplaceEntry.entry.version,
          }
        : undefined,
      validation,
    },
  }
}

/**
 * Create the annotated tag described by `plan` at HEAD, then push it when
 * asked.
 */
export async function executePluginTag(
  plan: PluginTagPlan,
  options: PluginTagOptions,
): Promise<PluginTagResult> {
  const tagArgs = ['-C', plan.gitRoot, 'tag']
  if (options.force) tagArgs.push('-f')
  tagArgs.push(
    '-a',
    plan.tag,
    '-m',
    getPluginTagMessage(plan, options.message),
    'HEAD',
  )
  const tagResult = await execFileNoThrow('git', tagArgs)
  if (tagResult.code !== 0) {
    return {
      ok: false,
      error: `git tag failed (exit ${tagResult.code}): ${tagResult.stderr.trim() || tagResult.stdout.trim()}`,
    }
  }
  if (!options.push) {
    return { ok: true, pushed: false }
  }

  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(options.remote)) {
    return {
      ok: false,
      error: `Tag created locally but not pushed: "${options.remote}" is not a valid remote name.`,
    }
  }
  const pushArgs = ['-C', plan.gitRoot, 'push']
  if (options.force) pushArgs.push('--force')
  pushArgs.push(options.remote, `refs/tags/${plan.tag}`)
  const pushResult = await execFileNoThrow('git', pushArgs)
  if (pushResult.code !== 0) {
    return {
      ok: false,
      error: `Tag created locally but push failed (exit ${pushResult.code}): ${pushResult.stderr.trim() || pushResult.stdout.trim()}`,
    }
  }
  return { ok: true, pushed: true }
}

/**
 * Tag annotation: `<name> <version>`, or `message` with `%s` replaced by the
 * version.
 */
export function getPluginTagMessage(
  plan: PluginTagPlan,
  message: string | undefined,
): string {
  return message === undefined
    ? `${plan.pluginName} ${plan.version}`
    : message.replaceAll('%s', plan.version)
}

/**
 * Locate the plugin root and read its manifest. `inputPath` is the plugin
 * directory, its `.claude-plugin` directory, or the manifest file.
 */
async function resolvePluginForTag(inputPath: string): Promise<
  | {
      ok: true
      pluginRoot: string
      manifestPath: string
      manifest: Record<string, unknown>
      error?: never
    }
  | {
      ok: false
      error: string
      pluginRoot?: never
      manifestPath?: never
      manifest?: never
    }
> {
  const absolutePath = resolve(inputPath)
  let stats
  try {
    stats = await stat(absolutePath)
  } catch (e) {
    return {
      ok: false,
      error: isENOENT(e)
        ? `Path not found: ${absolutePath}`
        : `Cannot stat ${absolutePath}: ${errorMessage(e)}`,
    }
  }

  const candidates = stats.isFile()
    ? [[dirname(dirname(absolutePath)), absolutePath]]
    : [
        [absolutePath, join(absolutePath, '.claude-plugin', 'plugin.json')],
        [dirname(absolutePath), join(absolutePath, 'plugin.json')],
      ]
  for (const [pluginRoot, manifestPath] of candidates) {
    let content
    try {
      content = await readFile(manifestPath!, { encoding: 'utf-8' })
    } catch (e) {
      if (isENOENT(e)) continue
      return {
        ok: false,
        error: `Cannot read ${manifestPath}: ${errorMessage(e)}`,
      }
    }
    let manifest: unknown
    try {
      manifest = jsonParse(content)
    } catch (e) {
      return {
        ok: false,
        error: `Invalid JSON in ${manifestPath}: ${errorMessage(e)}`,
      }
    }
    return {
      ok: true,
      pluginRoot: pluginRoot!,
      manifestPath: manifestPath!,
      manifest:
        typeof manifest === 'object' && manifest !== null
          ? (manifest as Record<string, unknown>)
          : {},
    }
  }
  return {
    ok: false,
    error: `No plugin manifest found. Expected ${join(absolutePath, '.claude-plugin', 'plugin.json')}.`,
  }
}

/**
 * Walk up from the plugin root (to the git root) looking for a marketplace
 * entry that refers to this plugin.
 */
async function findEnclosingMarketplaceEntry(
  pluginRoot: string,
  pluginName: string,
): Promise<MarketplaceEntryMatch | undefined> {
  const gitRoot = findGitRoot(pluginRoot) ?? undefined
  let dir = pluginRoot
  for (;;) {
    const marketplacePath = join(dir, '.claude-plugin', 'marketplace.json')
    const marketplace = await readMarketplace(marketplacePath)
    if (marketplace) {
      for (const [entryIndex, entry] of marketplace.plugins.entries()) {
        if (entryMatchesPlugin(entry, dir, pluginRoot, pluginName)) {
          return { path: marketplacePath, entryIndex, entry }
        }
      }
    }
    if (dir === gitRoot) return undefined
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

/** A missing, unreadable or invalid marketplace.json counts as absent */
async function readMarketplace(
  marketplacePath: string,
): Promise<PluginMarketplace | undefined> {
  let content
  try {
    content = await readFile(marketplacePath, { encoding: 'utf-8' })
  } catch (e) {
    if (isENOENT(e)) return undefined
    return undefined
  }
  let json: unknown
  try {
    json = jsonParse(content)
  } catch {
    return undefined
  }
  const parsed = PluginMarketplaceSchema().safeParse(json)
  return parsed.success ? parsed.data : undefined
}

function entryMatchesPlugin(
  entry: PluginMarketplaceEntry,
  marketplaceRoot: string,
  pluginRoot: string,
  pluginName: string,
): boolean {
  if (typeof entry.source === 'string') {
    const sourcePath = resolve(marketplaceRoot, entry.source)
    return isSamePath(sourcePath, pluginRoot)
  }
  return entry.name === pluginName
}

function isSamePath(a: string, b: string): boolean {
  const normalize = (p: string) => {
    const resolved = resolve(p)
    return resolved.endsWith(sep) ? resolved.slice(0, -sep.length) : resolved
  }
  return normalize(a) === normalize(b)
}

async function getUncommittedFiles(
  gitRoot: string,
  paths: string[],
): Promise<string[]> {
  const relativePaths = paths.map(p => relative(gitRoot, p) || '.')
  const result = await execFileNoThrow('git', [
    '-C',
    gitRoot,
    'status',
    '--porcelain',
    '--',
    ...relativePaths,
  ])
  if (result.code !== 0) return []
  return result.stdout
    .split('\n')
    .map(line => line.slice(3).trim())
    .filter(line => line.length > 0)
}

async function tagExists(gitRoot: string, tag: string): Promise<boolean> {
  const result = await execFileNoThrow('git', [
    '-C',
    gitRoot,
    'tag',
    '-l',
    '--',
    tag,
  ])
  return result.code === 0 && result.stdout.trim() === tag
}
