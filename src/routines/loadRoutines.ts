import memoize from 'lodash-es/memoize.js'
import { basename } from 'path'
import {
  logFeatureOk,
  logFeatureSad,
} from '../services/analytics/featureHealth.js'
import { logForDebugging } from '../utils/debug.js'
import { coerceDescriptionToString } from '../utils/frontmatterParser.js'
import {
  loadMarkdownFilesForSubdir,
  type MarkdownFile,
} from '../utils/markdownConfigLoader.js'
import { parseRoutineTriggers, type RoutineTrigger } from './triggers.js'

export type Routine = {
  name: string
  description: string | undefined
  triggers: RoutineTrigger[]
  body: string
  source: MarkdownFile['source']
  filePath: string
}

/**
 * The routines defined in the `.claude/routines` directories that apply to
 * `cwd`. Files without a usable trigger are skipped; a later file with the same
 * name replaces an earlier one.
 */
export const getRoutines = memoize(async function (
  cwd: string,
): Promise<Routine[]> {
  const files = await loadMarkdownFilesForSubdir('routines', cwd)
  const routines = new Map<string, Routine>()
  let skippedRoutine = false
  for (const file of files) {
    const parsed = parseRoutineTriggers(file.frontmatter)
    for (const warning of parsed.warnings) {
      logForDebugging(`[Routines] ${file.filePath}: ${warning}`, {
        level: 'warn',
      })
    }
    if (parsed.triggers.length === 0) {
      logForDebugging(
        `[Routines] skipping ${file.filePath}: no usable trigger (need at least one of: schedule, on)`,
        { level: 'warn' },
      )
      skippedRoutine = true
      continue
    }
    const fileName = basename(file.filePath, '.md')
    const declaredName = file.frontmatter.name
    const name =
      typeof declaredName === 'string' && declaredName.trim() !== ''
        ? declaredName.trim()
        : fileName
    routines.set(name, {
      name,
      description:
        coerceDescriptionToString(file.frontmatter.description, name) ??
        undefined,
      triggers: parsed.triggers,
      body: file.content.trim(),
      source: file.source,
      filePath: file.filePath,
    })
  }
  if (skippedRoutine) {
    logFeatureSad('routine_load', 'routine_load_no_trigger')
  } else {
    logFeatureOk('routine_load')
  }
  return Array.from(routines.values())
})
