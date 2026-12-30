/**
 * Trigger evaluations for a skill: each query in its evals/ folder states
 * whether the skill should be picked for it.
 */

import { readdir, readFile } from 'fs/promises'
import { homedir } from 'os'
import * as path from 'path'
import { z } from 'zod/v4'
import { count } from '../array.js'
import { logForDebugging } from '../debug.js'
import { errorMessage, isENOENT } from '../errors.js'
import { FRONTMATTER_REGEX } from '../frontmatterParser.js'
import { lazySchema } from '../lazySchema.js'
import { parseYaml } from '../yaml.js'

const RECOMMENDED_MIN_QUERIES = 5

const EvalQueryFrontmatterSchema = lazySchema(() =>
  z.object({
    query: z.string().min(1),
    should_trigger: z.boolean(),
  }),
)

export type EvalQuery = {
  file: string
  query: string
  shouldTrigger: boolean
  notes?: string
}

export type TriggerRunner = (input: {
  skillName: string
  description: string
  query: EvalQuery
  signal: AbortSignal
}) => Promise<{ wouldTrigger: boolean; reason: string } | null>

export type TriggerResult = {
  query: EvalQuery
  modelWouldTrigger: boolean | null
  reason: string
  verdict: 'pass' | 'fail' | 'skipped'
}

export type PluginEvalResult = {
  pluginName: string
  pluginPath: string
  evalsPath: string
  queries: EvalQuery[]
  warnings: string[]
  triggerResults: TriggerResult[]
  passCount: number
  failCount: number
  skippedCount: number
}

/** The runner used until queries are judged by a model: every one is skipped. */
export const skipTriggerRunner: TriggerRunner = async () => null

export async function runPluginEval(
  pluginPath: string,
  signal: AbortSignal,
  runner: TriggerRunner,
): Promise<PluginEvalResult> {
  const expanded =
    pluginPath === '~' || pluginPath.startsWith('~/')
      ? path.join(homedir(), pluginPath.slice(1))
      : pluginPath
  const resolvedPath = path.resolve(expanded)
  const pluginName = path.basename(resolvedPath)
  const description = await readSkillDescription(resolvedPath)
  const evalsPath = path.join(resolvedPath, 'evals')
  const { queries, warnings } = await loadEvalQueries(evalsPath)

  const triggerResults: TriggerResult[] = []
  for (const query of queries) {
    if (signal.aborted) break
    try {
      const outcome = await runner({
        skillName: pluginName,
        description,
        query,
        signal,
      })
      if (outcome === null) {
        triggerResults.push({
          query,
          modelWouldTrigger: null,
          reason:
            'Model evaluation not yet wired up — tracks the plugin evaluation framework.',
          verdict: 'skipped',
        })
        continue
      }
      triggerResults.push({
        query,
        modelWouldTrigger: outcome.wouldTrigger,
        reason: outcome.reason,
        verdict:
          outcome.wouldTrigger === query.shouldTrigger ? 'pass' : 'fail',
      })
    } catch (error) {
      logForDebugging(
        `plugin eval: trigger test for ${query.file} threw: ${errorMessage(error)}`,
        { level: 'error' },
      )
      triggerResults.push({
        query,
        modelWouldTrigger: null,
        reason: errorMessage(error),
        verdict: 'fail',
      })
    }
  }

  return {
    pluginName,
    pluginPath: resolvedPath,
    evalsPath,
    queries,
    warnings,
    triggerResults,
    passCount: count(triggerResults, r => r.verdict === 'pass'),
    failCount: count(triggerResults, r => r.verdict === 'fail'),
    skippedCount: count(triggerResults, r => r.verdict === 'skipped'),
  }
}

export function formatPluginEvalReport(result: PluginEvalResult): string {
  const lines: string[] = []
  lines.push(`Evaluating ${result.pluginName} (${result.evalsPath})`)
  lines.push('')
  for (const warning of result.warnings) lines.push(`! ${warning}`)
  if (result.warnings.length > 0) lines.push('')
  if (result.queries.length === 0) {
    lines.push('No eval queries to run.')
    return lines.join('\n')
  }
  lines.push('Level 1 — trigger tests:')
  for (const entry of result.triggerResults) {
    const verdict = entry.verdict.toUpperCase().padEnd(7)
    const expected = entry.query.shouldTrigger ? 'trigger' : 'skip'
    if (entry.verdict === 'skipped') {
      lines.push(`  [${verdict}] ${entry.query.file} — expected ${expected}`)
    } else {
      const got = entry.modelWouldTrigger ? 'trigger' : 'skip'
      lines.push(
        `  [${verdict}] ${entry.query.file} — expected ${expected}, got ${got}`,
      )
      if (entry.verdict === 'fail') lines.push(`            ${entry.reason}`)
    }
  }
  lines.push('')
  if (result.skippedCount === result.triggerResults.length) {
    lines.push('All trigger tests skipped — model evaluation not yet wired up.')
  } else {
    lines.push(
      `${result.passCount}/${result.passCount + result.failCount} trigger tests passed${result.skippedCount > 0 ? ` (${result.skippedCount} skipped)` : ''}.`,
    )
  }
  lines.push('')
  lines.push(
    'Level 2 — interplay tests: not yet implemented. Tracks the plugin evaluation framework.',
  )
  return lines.join('\n')
}

/** The `description` in the frontmatter of the plugin's SKILL.md, or ''. */
async function readSkillDescription(pluginPath: string): Promise<string> {
  try {
    const content = await readFile(path.join(pluginPath, 'SKILL.md'), 'utf8')
    const match = content.match(FRONTMATTER_REGEX)
    if (!match) return ''
    const frontmatter = parseYaml(match[1] ?? '')
    if (
      frontmatter &&
      typeof frontmatter === 'object' &&
      'description' in frontmatter &&
      typeof frontmatter.description === 'string'
    ) {
      return frontmatter.description
    }
  } catch {}
  return ''
}

async function loadEvalQueries(
  evalsPath: string,
): Promise<{ queries: EvalQuery[]; warnings: string[] }> {
  const queries: EvalQuery[] = []
  const warnings: string[] = []
  let entries: string[]
  try {
    entries = await readdir(evalsPath)
  } catch (error) {
    if (isENOENT(error)) {
      return {
        queries: [],
        warnings: [
          `No evals/ folder found at ${evalsPath}. Create one with at least ${RECOMMENDED_MIN_QUERIES} <name>.md files (frontmatter: query, should_trigger).`,
        ],
      }
    }
    throw error
  }
  for (const file of entries.filter(name => name.endsWith('.md')).sort()) {
    const filePath = path.join(evalsPath, file)
    let raw: string
    try {
      raw = await readFile(filePath, 'utf8')
    } catch (error) {
      warnings.push(`Could not read ${file}: ${errorMessage(error)}`)
      continue
    }
    const match = raw.match(FRONTMATTER_REGEX)
    if (!match) {
      warnings.push(
        `${file}: missing YAML frontmatter (expected ---\\nquery: …\\nshould_trigger: …\\n---).`,
      )
      continue
    }
    let frontmatter: unknown
    try {
      frontmatter = parseYaml(match[1] ?? '')
    } catch (error) {
      warnings.push(`${file}: invalid YAML — ${errorMessage(error)}`)
      continue
    }
    const parsed = EvalQueryFrontmatterSchema().safeParse(frontmatter)
    if (!parsed.success) {
      const issues = parsed.error.issues
        .map(issue => `${issue.path.join('.')}: ${issue.message}`)
        .join('; ')
      warnings.push(`${file}: ${issues}`)
      continue
    }
    const notes = raw.slice(match[0].length).trim()
    queries.push({
      file,
      query: parsed.data.query,
      shouldTrigger: parsed.data.should_trigger,
      ...(notes && { notes }),
    })
  }
  if (queries.length > 0 && queries.length < RECOMMENDED_MIN_QUERIES) {
    warnings.push(
      `Only ${queries.length} eval ${queries.length === 1 ? 'query' : 'queries'} found; the spec recommends at least ${RECOMMENDED_MIN_QUERIES} for meaningful coverage.`,
    )
  }
  return { queries, warnings }
}
