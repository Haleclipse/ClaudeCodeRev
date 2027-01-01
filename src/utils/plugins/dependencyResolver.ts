/**
 * Plugin dependency resolution — pure functions, no I/O.
 *
 * Semantics are `apt`-style: a dependency is a *presence guarantee*, not a
 * module graph. Plugin A depending on Plugin B means "B's namespaced
 * components (MCP servers, commands, agents) must be available when A runs."
 *
 * Two entry points:
 *  - `resolveDependencyClosure` — install-time DFS walk, cycle detection
 *  - `verifyAndDemote` — load-time fixed-point check, demotes plugins with
 *    unsatisfied deps (session-local, does NOT write settings)
 */

import { coerce, minVersion, satisfies, valid, validRange } from 'semver'
import { stripAnsi } from '../../ink/stripAnsi.js'
import type {
  LoadedPlugin,
  PluginDependencyConstraint,
  PluginError,
} from '../../types/plugin.js'
import { logForDebugging } from '../debug.js'
import type { EditableSettingSource } from '../settings/constants.js'
import { getSettingsForSource } from '../settings/settings.js'
import { plural } from '../stringUtils.js'
import {
  isDirectoryMarketplaceName,
  parsePluginIdentifier,
} from './pluginIdentifier.js'
import type {
  PluginId,
  PluginInstallationEntry,
  PluginScope,
} from './schemas.js'

/**
 * Upper bound on the number of conjuncts intersectVersionRanges builds from
 * the Cartesian product of `||` alternatives.
 */
const MAX_CONJUNCTS = 1024

/**
 * Upper bound on the combined length of all range strings handed to
 * intersectVersionRanges; longer inputs are reported as too complex.
 */
const MAX_TOTAL_RANGE_LENGTH = 4096

/**
 * Read version / sha constraints from the raw manifest's object-form
 * dependency entries ({name, version?, sha?, marketplace?}). Keyed by "name"
 * or "name@marketplace"; entries without version or sha are skipped.
 * Returns undefined when there are none.
 */
export function parseDependencyConstraints(
  rawManifest: unknown,
): Map<string, PluginDependencyConstraint> | undefined {
  if (rawManifest === null || typeof rawManifest !== 'object') return undefined
  const deps =
    'dependencies' in rawManifest ? rawManifest.dependencies : undefined
  if (!Array.isArray(deps)) return undefined
  const constraints = new Map<string, PluginDependencyConstraint>()
  for (const dep of deps) {
    if (dep === null || typeof dep !== 'object') continue
    const name = 'name' in dep ? dep.name : undefined
    if (typeof name !== 'string' || name.length === 0) continue
    const version =
      'version' in dep && typeof dep.version === 'string'
        ? dep.version
        : undefined
    const sha = 'sha' in dep && typeof dep.sha === 'string' ? dep.sha : undefined
    if (version === undefined && sha === undefined) continue
    const marketplace =
      'marketplace' in dep && typeof dep.marketplace === 'string'
        ? dep.marketplace
        : undefined
    const key = marketplace ? `${name}@${marketplace}` : name
    constraints.set(key, { version, sha })
  }
  return constraints.size > 0 ? constraints : undefined
}

/**
 * Normalize a dependency reference to fully-qualified "name@marketplace" form.
 * Bare names (no @) inherit the marketplace of the plugin declaring them —
 * cross-marketplace deps are blocked anyway, so the @-suffix is boilerplate
 * in the common case.
 *
 * EXCEPTION: if the declaring plugin is loaded straight from a directory
 * (@inline via --plugin-dir, @skills-dir), bare deps are returned unchanged.
 * These are synthetic sentinels, not real marketplaces — fabricating
 * "dep@inline" would never match anything.
 * verifyAndDemote handles bare deps via name-only matching.
 */
export function qualifyDependency(
  dep: string,
  declaringPluginId: string,
): string {
  if (parsePluginIdentifier(dep).marketplace) return dep
  const mkt = parsePluginIdentifier(declaringPluginId).marketplace
  if (!mkt || isDirectoryMarketplaceName(mkt)) return dep
  return `${dep}@${mkt}`
}

type RangeConflictReason =
  | 'disjoint'
  | 'too-complex'
  | 'invalid'
  | 'installed-unsatisfied'

function tooComplex(detail: string): { ok: false; reason: 'too-complex' } {
  logForDebugging(
    `intersectConstraints: ${detail} — treating as too complex`,
    { level: 'warn' },
  )
  return { ok: false, reason: 'too-complex' }
}

/**
 * Intersect several version ranges. Each range may be a `||` union; the
 * result is the union of all pairwise intersections, joined with ` || `.
 * Returns `{ok: true, range: "*"}` for no ranges. Otherwise `{ok: false}`
 * with the reason: `invalid` when a range does not parse, `too-complex`
 * when the inputs are longer than MAX_TOTAL_RANGE_LENGTH or the product of
 * alternatives exceeds MAX_CONJUNCTS, `disjoint` when nothing satisfies all
 * of them.
 */
export function intersectVersionRanges(
  ranges: string[],
):
  | { ok: true; range: string }
  | { ok: false; reason: RangeConflictReason } {
  if (ranges.length === 0) return { ok: true, range: '*' }
  let totalLength = 0
  for (const range of ranges) totalLength += range.length
  if (totalLength > MAX_TOTAL_RANGE_LENGTH) {
    return tooComplex(
      `total input ${totalLength} chars > ${MAX_TOTAL_RANGE_LENGTH}`,
    )
  }
  const alternatives: string[][] = []
  for (const range of ranges) {
    const normalized = validRange(range)
    if (normalized === null) return { ok: false, reason: 'invalid' }
    alternatives.push(
      normalized
        .split('||')
        .map(alt => alt.trim())
        .filter(Boolean),
    )
  }
  let acc = alternatives[0] ?? []
  if (acc.length > MAX_CONJUNCTS) {
    return tooComplex(
      `${acc.length} conjuncts after 1/${ranges.length} inputs > ${MAX_CONJUNCTS}`,
    )
  }
  for (let i = 1; i < alternatives.length; i++) {
    const alts = alternatives[i] ?? []
    const size = acc.length * alts.length
    if (size > MAX_CONJUNCTS) {
      return tooComplex(
        `${size} conjuncts after ${i + 1}/${ranges.length} inputs > ${MAX_CONJUNCTS}`,
      )
    }
    const combined: string[] = []
    for (const a of acc) for (const b of alts) combined.push(`${a} ${b}`)
    acc = combined
  }
  const intersections = acc.filter(range => {
    const normalized = validRange(range)
    return normalized !== null && minVersion(normalized) !== null
  })
  if (intersections.length === 0) return { ok: false, reason: 'disjoint' }
  const result = validRange(intersections.join(' || '))
  return result === null
    ? { ok: false, reason: 'disjoint' }
    : { ok: true, range: result }
}

/**
 * Width at which a version string is cut off when it is put into an error
 * message.
 */
const MAX_MESSAGE_VERSION_LENGTH = 200

const CONTROL_CHARS = /[\x00-\x08\x0b-\x1f\x7f]/g

function sanitizeForMessage(text: string): string {
  return stripAnsi(text).replace(CONTROL_CHARS, '')
}

function truncateForMessage(text: string): string {
  if (text.length <= MAX_MESSAGE_VERSION_LENGTH) return text
  return `${text.slice(0, MAX_MESSAGE_VERSION_LENGTH)}… (+${text.length - MAX_MESSAGE_VERSION_LENGTH} chars)`
}

/**
 * Error message for a dependency whose version requirements cannot be
 * intersected, or whose installed version does not satisfy them. `prefix` is
 * "Plugin" or "Dependency"; `installed` is used by 'installed-unsatisfied'.
 */
export function formatRangeConflict(
  prefix: string,
  dep: string,
  ranges: string[],
  reason: RangeConflictReason,
  installed?: string,
): string {
  const rangeText = truncateForMessage(sanitizeForMessage(ranges.join(', ')))
  const depText = sanitizeForMessage(dep)
  switch (reason) {
    case 'disjoint':
      return `${prefix} "${depText}" has conflicting version requirements (no version satisfies all of: ${rangeText})`
    case 'too-complex':
      return `${prefix} "${depText}" has version requirements too complex to intersect — simplify the ranges: ${rangeText}`
    case 'invalid':
      return `${prefix} "${depText}" has an invalid version requirement among: ${rangeText}`
    case 'installed-unsatisfied':
      return `${prefix} "${depText}" is installed at ${truncateForMessage(sanitizeForMessage(installed ?? 'an unknown version'))}, which does not satisfy: ${rangeText}`
  }
}

/**
 * Error message for a dependency whose version range matches no git tag.
 */
export function formatNoMatchingTag(
  prefix: string,
  dep: string,
  range: string,
): string {
  const rangeText = truncateForMessage(sanitizeForMessage(range))
  return `${prefix} "${sanitizeForMessage(dep)}" has no git tag satisfying ${rangeText}`
}

/**
 * Whether `version` satisfies `range`. A version that is not valid semver is
 * coerced first; a missing one satisfies nothing.
 */
export function versionSatisfies(
  version: string | undefined,
  range: string,
): boolean {
  const normalized = valid(version) ?? coerce(version)?.version
  return normalized !== undefined && satisfies(normalized, range)
}

/**
 * Find plugins whose dependency constraints point at `pluginId`.
 * Used before updating a plugin to check dependents' version ranges.
 *
 * @returns One {plugin, constraint} per dependent (first matching constraint)
 */
export function findDependentsWithConstraints(
  pluginId: PluginId,
  plugins: readonly LoadedPlugin[],
): { plugin: LoadedPlugin; constraint: PluginDependencyConstraint }[] {
  const dependents: {
    plugin: LoadedPlugin
    constraint: PluginDependencyConstraint
  }[] = []
  for (const p of plugins) {
    if (!p.depConstraints) continue
    for (const [dep, constraint] of p.depConstraints) {
      if (qualifyDependency(dep, p.source) === pluginId) {
        dependents.push({ plugin: p, constraint })
        break
      }
    }
  }
  return dependents
}

/**
 * Minimal shape the resolver needs from a marketplace lookup. Keeping this
 * narrow means the resolver stays testable without constructing full
 * PluginMarketplaceEntry objects.
 */
export type DependencyLookupResult = {
  // Entries may be bare names; qualifyDependency normalizes them.
  dependencies?: string[]
}

export type ResolutionResult =
  | { ok: true; closure: PluginId[] }
  | { ok: false; reason: 'cycle'; chain: PluginId[] }
  | { ok: false; reason: 'not-found'; missing: PluginId; requiredBy: PluginId }
  | {
      ok: false
      reason: 'cross-marketplace'
      dependency: PluginId
      requiredBy: PluginId
    }

/**
 * Walk the transitive dependency closure of `rootId` via DFS.
 *
 * The returned `closure` ALWAYS contains `rootId`, plus every transitive
 * dependency that is NOT in `alreadyEnabled`. Already-enabled deps are
 * skipped (not recursed into) — this avoids surprise settings writes when a
 * dep is already installed at a different scope. The root is never skipped,
 * even if already enabled, so re-installing a plugin always re-caches it.
 * Already-enabled deps listed in `forceInclude` are walked like new ones; one
 * that `lookup` cannot find is dropped from the closure instead of failing it.
 *
 * Cross-marketplace dependencies are BLOCKED by default: a plugin in
 * marketplace A cannot auto-install a plugin from marketplace B. This is
 * a security boundary — installing from a trusted marketplace shouldn't
 * silently pull from an untrusted one. Two escapes: (1) install the
 * cross-mkt dep yourself first (already-enabled deps are skipped, so the
 * closure won't touch it), or (2) the ROOT marketplace's
 * `allowCrossMarketplaceDependenciesOn` allowlist — only the root's list
 * applies for the whole walk (no transitive trust: if A allows B, B's
 * plugin depending on C is still blocked unless A also allows C).
 *
 * @param rootId Root plugin to resolve from (format: "name@marketplace")
 * @param lookup Async lookup returning `{dependencies}` or `null` if not found
 * @param alreadyEnabled Plugin IDs to skip (deps only, root is never skipped)
 * @param allowedCrossMarketplaces Marketplace names the root trusts for
 *   auto-install (from the root marketplace's manifest)
 * @param forceInclude Already-enabled dependency IDs to resolve anyway
 * @returns Closure to install, or a cycle/not-found/cross-marketplace error
 */
export async function resolveDependencyClosure(
  rootId: PluginId,
  lookup: (id: PluginId) => Promise<DependencyLookupResult | null>,
  alreadyEnabled: ReadonlySet<PluginId>,
  allowedCrossMarketplaces: ReadonlySet<string> = new Set(),
  forceInclude?: ReadonlySet<PluginId>,
): Promise<ResolutionResult> {
  const rootMarketplace = parsePluginIdentifier(rootId).marketplace
  const closure: PluginId[] = []
  const visited = new Set<PluginId>()
  const stack: PluginId[] = []

  async function walk(
    id: PluginId,
    requiredBy: PluginId,
  ): Promise<ResolutionResult | null> {
    // Skip already-enabled DEPENDENCIES (avoids surprise settings writes),
    // but NEVER skip the root: installing an already-enabled plugin must
    // still cache/register it. Without this guard, re-installing a plugin
    // that's in settings but missing from disk (e.g., cache cleared,
    // installed_plugins.json stale) would return an empty closure and
    // `cacheAndRegisterPlugin` would never fire — user sees
    // "✔ Successfully installed" but nothing materializes.
    if (id !== rootId && alreadyEnabled.has(id) && !forceInclude?.has(id)) {
      return null
    }
    // Security: block auto-install across marketplace boundaries. Already-enabled
    // deps are exempt — the user has installed a cross-mkt dep that is in
    // alreadyEnabled.
    const idMarketplace = parsePluginIdentifier(id).marketplace
    if (
      !alreadyEnabled.has(id) &&
      idMarketplace !== rootMarketplace &&
      !(idMarketplace && allowedCrossMarketplaces.has(idMarketplace))
    ) {
      return {
        ok: false,
        reason: 'cross-marketplace',
        dependency: id,
        requiredBy,
      }
    }
    if (stack.includes(id)) {
      return { ok: false, reason: 'cycle', chain: [...stack, id] }
    }
    if (visited.has(id)) return null
    visited.add(id)

    const entry = await lookup(id)
    if (!entry) {
      if (id !== rootId && alreadyEnabled.has(id)) {
        logForDebugging(
          `resolveDependencyClosure: force-included ${id} has no catalog entry; skipping (pinner stays demoted)`,
        )
        return null
      }
      return { ok: false, reason: 'not-found', missing: id, requiredBy }
    }

    stack.push(id)
    for (const rawDep of entry.dependencies ?? []) {
      const dep = qualifyDependency(rawDep, id)
      const err = await walk(dep, id)
      if (err) return err
    }
    stack.pop()

    closure.push(id)
    return null
  }

  const err = await walk(rootId, rootId)
  if (err) return err
  return { ok: true, closure }
}

/**
 * Load-time safety net: for each enabled plugin, verify all manifest
 * dependencies are also in the enabled set, and that a dependency with a
 * version constraint (depConstraints) has a version satisfying it (the
 * install's resolvedVersion when present, otherwise the manifest version).
 * Demote any that fail.
 *
 * Fixed-point loop: demoting plugin A may break plugin B that depends on A,
 * so we iterate until nothing changes.
 *
 * The `reason` field distinguishes:
 *  - `'not-enabled'` — dep exists in the loaded set but is disabled
 *  - `'not-found'` — dep is entirely absent (not in any marketplace)
 * Version mismatches (or unknown versions) are reported as
 * `dependency-version-unsatisfied` errors.
 *
 * Does NOT mutate input. Returns the set of plugin IDs (sources) to demote.
 *
 * @param plugins All loaded plugins (enabled + disabled)
 * @returns Set of pluginIds to demote, plus errors for `/doctor`
 */
export function verifyAndDemote(plugins: readonly LoadedPlugin[]): {
  demoted: Set<string>
  errors: PluginError[]
} {
  const known = new Set(plugins.map(p => p.source))
  const enabled = new Set(plugins.filter(p => p.enabled).map(p => p.source))
  const bySource = new Map(plugins.map(p => [p.source, p]))
  // Name-only indexes for bare deps from directory-loaded (@inline, @skills-dir) plugins:
  // the real marketplace is unknown, so match "B" against any enabled "B@*".
  // enabledByName is a multiset: if B@epic AND B@other are both enabled,
  // demoting one mustn't make "B" disappear from the index.
  const knownByName = new Set(
    plugins.map(p => parsePluginIdentifier(p.source).name),
  )
  const enabledByName = new Map<string, number>()
  for (const id of enabled) {
    const n = parsePluginIdentifier(id).name
    enabledByName.set(n, (enabledByName.get(n) ?? 0) + 1)
  }
  const errors: PluginError[] = []

  let changed = true
  while (changed) {
    changed = false
    for (const p of plugins) {
      if (!enabled.has(p.source)) continue
      for (const rawDep of p.manifest.dependencies ?? []) {
        const dep = qualifyDependency(rawDep, p.source)
        // Bare deps from directory-loaded (@inline, @skills-dir) plugins:
        // match by name only (see enabledByName)
        const isBare = !parsePluginIdentifier(dep).marketplace
        const satisfied = isBare
          ? (enabledByName.get(dep) ?? 0) > 0
          : enabled.has(dep)
        let error: PluginError | undefined
        if (!satisfied) {
          error = {
            type: 'dependency-unsatisfied',
            source: p.source,
            plugin: p.name,
            dependency: dep,
            reason: (isBare ? knownByName.has(dep) : known.has(dep))
              ? 'not-enabled'
              : 'not-found',
          }
        } else if (!isBare) {
          // Enabled dep with a version range: check the dep's manifest version
          const required = p.depConstraints?.get(rawDep)?.version
          if (required !== undefined) {
            const installedPlugin = bySource.get(dep)
            const installed =
              installedPlugin?.resolvedVersion ??
              installedPlugin?.manifest.version
            if (!versionSatisfies(installed, required)) {
              error = {
                type: 'dependency-version-unsatisfied',
                source: p.source,
                plugin: p.name,
                dependency: dep,
                required,
                installed,
              }
            }
          }
        }
        if (error) {
          enabled.delete(p.source)
          // Keyed by the name in the source id, as the counts were built
          const name = parsePluginIdentifier(p.source).name
          const count = enabledByName.get(name) ?? 0
          if (count <= 1) enabledByName.delete(name)
          else enabledByName.set(name, count - 1)
          errors.push(error)
          changed = true
          break
        }
      }
    }
  }

  const demoted = new Set(
    plugins.filter(p => p.enabled && !enabled.has(p.source)).map(p => p.source),
  )
  return { demoted, errors }
}

/**
 * Find all enabled plugins that declare `pluginId` as a dependency.
 * Used to warn on uninstall/disable ("required by: X, Y").
 *
 * @param pluginId The plugin being removed/disabled
 * @param plugins All loaded plugins (only enabled ones are checked)
 * @returns Names of plugins that will break if `pluginId` goes away
 */
export function findReverseDependents(
  pluginId: PluginId,
  plugins: readonly LoadedPlugin[],
): string[] {
  const { name: targetName } = parsePluginIdentifier(pluginId)
  return plugins
    .filter(
      p =>
        p.enabled &&
        p.source !== pluginId &&
        (p.manifest.dependencies ?? []).some(d => {
          const qualified = qualifyDependency(d, p.source)
          // Bare deps from directory-loaded (@inline, @skills-dir) plugins:
          // match by name only
          return parsePluginIdentifier(qualified).marketplace
            ? qualified === pluginId
            : qualified === targetName
        }),
    )
    .map(p => p.name)
}

/**
 * The enabled plugins that depend on `pluginId`, directly or through another of
 * them. A dependent is listed after the plugins that depend on it.
 */
export function findTransitiveDependents(
  pluginId: PluginId,
  plugins: readonly LoadedPlugin[],
): PluginId[] {
  const visited = new Set([pluginId])
  const ordered: PluginId[] = []
  const sourcesByName = new Map<string, PluginId[]>()
  for (const plugin of plugins) {
    const sources = sourcesByName.get(plugin.name) ?? []
    sources.push(plugin.source)
    sourcesByName.set(plugin.name, sources)
  }
  const visit = (id: PluginId): void => {
    for (const name of findReverseDependents(id, plugins)) {
      for (const source of sourcesByName.get(name) ?? [name]) {
        if (visited.has(source)) continue
        visited.add(source)
        visit(source)
        ordered.push(source)
      }
    }
  }
  visit(pluginId)
  return ordered
}

/**
 * Build the set of plugin IDs currently enabled at a given settings scope.
 * Used by install-time resolution to skip already-enabled deps and avoid
 * surprise settings writes.
 *
 * Matches `true` (plain enable) AND array values (version constraints per
 * settings/types.ts:455-463 — a plugin at `"foo@bar": ["^1.0.0"]` IS enabled).
 * Without the array check, a version-pinned dep would be re-added to the
 * closure and the settings write would clobber the constraint with `true`.
 */
export function getEnabledPluginIdsForScope(
  settingSource: EditableSettingSource,
): Set<PluginId> {
  return new Set(
    Object.entries(getSettingsForSource(settingSource)?.enabledPlugins ?? {})
      .filter(([, v]) => v === true || Array.isArray(v))
      .map(([k]) => k),
  )
}

/**
 * The auto-installed plugins of a scope that no manually installed one reaches
 * through `manifest.dependencies`. When a plugin installed at this scope did
 * not load, its dependencies are unknown: no orphan is reported and those
 * plugins are listed in `unloadable`.
 */
export function findOrphanedDependencies(
  installations: Record<string, PluginInstallationEntry[]>,
  plugins: readonly LoadedPlugin[],
  scope: PluginScope,
  projectPath: string | undefined,
): { orphans: Set<PluginId>; unloadable: PluginId[]; autoCount: number } {
  const manual = new Set<PluginId>()
  const auto = new Set<PluginId>()
  for (const [pluginId, entries] of Object.entries(installations)) {
    const entry = entries.find(
      e => e.scope === scope && e.projectPath === projectPath,
    )
    if (!entry) continue
    if (entry.auto === true) auto.add(pluginId)
    else manual.add(pluginId)
  }
  if (auto.size === 0) {
    return { orphans: new Set(), unloadable: [], autoCount: 0 }
  }

  const bySource = new Map(plugins.map(p => [p.source, p]))
  const unloadable: PluginId[] = []
  for (const pluginId of [...manual, ...auto]) {
    if (!bySource.has(pluginId)) unloadable.push(pluginId)
  }
  if (unloadable.length > 0) {
    return { orphans: new Set(), unloadable, autoCount: auto.size }
  }

  const reached = new Set<PluginId>()
  function visit(pluginId: PluginId): void {
    if (reached.has(pluginId)) return
    reached.add(pluginId)
    const plugin = bySource.get(pluginId)
    if (!plugin) return
    for (const dependency of plugin.manifest.dependencies ?? []) {
      visit(qualifyDependency(dependency, plugin.source))
    }
  }
  for (const pluginId of manual) visit(pluginId)
  const orphans = new Set<PluginId>()
  for (const pluginId of auto) {
    if (!reached.has(pluginId)) orphans.add(pluginId)
  }
  return { orphans, unloadable: [], autoCount: auto.size }
}

/**
 * Format the hint that follows an uninstall which left orphaned dependencies,
 * listing at most 5 of them. Returns empty string when there are none.
 */
export function formatOrphanedDependenciesSuffix(
  orphans: ReadonlySet<PluginId>,
  scope: PluginScope,
): string {
  if (orphans.size === 0) return ''
  const names = [...orphans].map(id => parsePluginIdentifier(id).name)
  const maxListed = 5
  const listed =
    names.length <= maxListed
      ? names.join(', ')
      : `${names.slice(0, maxListed).join(', ')}, …`
  const scopeFlag = scope === 'user' ? '' : ` --scope ${scope}`
  return `\n${orphans.size} auto-installed ${plural(orphans.size, 'dependency', 'dependencies')} no longer needed: ${listed}. Run \`claude plugin prune${scopeFlag}\` to remove.`
}

/**
 * Format the "(+ N dependencies: a, b, …)" suffix for install success
 * messages, listing at most 5 dependency names.
 * Returns empty string when `installedDeps` is empty.
 */
export function formatDependencyCountSuffix(installedDeps: string[]): string {
  if (installedDeps.length === 0) return ''
  const n = installedDeps.length
  const maxListed = 5
  const names = installedDeps.map(id => parsePluginIdentifier(id).name)
  const listed =
    names.length <= maxListed
      ? names.join(', ')
      : `${names.slice(0, maxListed).join(', ')}, …`
  return ` (+ ${n} ${plural(n, 'dependency', 'dependencies')}: ${listed})`
}

/**
 * Format the " — N dependencies still unresolved: …" suffix for installs that
 * left some dependencies out. `marketplaceMissing` are the ids whose
 * marketplace is not added; they choose the hint that follows. Returns empty
 * string when nothing is unresolved.
 */
export function formatUnresolvedDependencySuffix(
  unresolved: string[],
  marketplaceMissing: string[],
): string {
  if (unresolved.length === 0) return ''
  const n = unresolved.length
  const marketplace = marketplaceMissing
    .map(id => parsePluginIdentifier(id).marketplace)
    .find(name => name !== undefined)
  const hint =
    marketplace !== undefined
      ? ` Is the "${marketplace}" marketplace added?`
      : marketplaceMissing.length > 0
        ? " Add the dependency's marketplace, then re-run install."
        : ''
  return ` — ${n} ${plural(n, 'dependency', 'dependencies')} still unresolved: ${unresolved.join(', ')}.${hint}`
}

/**
 * Format the "warning: required by X, Y" suffix for uninstall/disable
 * results. Em-dash style for CLI result messages (not the middot style
 * used in the notification UI). Returns empty string when no dependents.
 */
export function formatReverseDependentsSuffix(
  rdeps: string[] | undefined,
): string {
  if (!rdeps || rdeps.length === 0) return ''
  return ` — warning: required by ${rdeps.join(', ')}`
}

/**
 * The plugins `pluginId` needs, directly or through its dependencies
 * (`closure`, breadth first), and the dependency ids no loaded plugin matches
 * (`missing`). A dependency matches a plugin by source; one without a
 * marketplace also matches by name.
 */
export function findDependencyClosure(
  pluginId: PluginId,
  plugins: readonly LoadedPlugin[],
): { closure: PluginId[]; missing: PluginId[] } {
  const bySource = new Map(plugins.map(p => [p.source, p]))
  const byName = new Map(plugins.map(p => [p.name, p]))
  const lookup = (id: string): LoadedPlugin | undefined => {
    const plugin = bySource.get(id)
    if (plugin) return plugin
    return id.includes('@') ? undefined : byName.get(id)
  }
  const closure: PluginId[] = []
  const missing: PluginId[] = []
  const seen = new Set([pluginId])
  const queue = (lookup(pluginId)?.manifest.dependencies ?? []).map(id => ({
    id,
    declaringId: pluginId,
  }))
  while (queue.length > 0) {
    const next = queue.shift()
    if (!next) break
    const qualified = qualifyDependency(next.id, next.declaringId)
    const plugin = lookup(qualified)
    if (!plugin) {
      if (!seen.has(qualified)) {
        seen.add(qualified)
        missing.push(qualified)
      }
      continue
    }
    if (seen.has(plugin.source)) continue
    seen.add(plugin.source)
    closure.push(plugin.source)
    for (const id of plugin.manifest.dependencies ?? []) {
      queue.push({ id, declaringId: plugin.source })
    }
  }
  return { closure, missing }
}
