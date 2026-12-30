import figures from 'figures'
import * as React from 'react'
import { useEffect, useRef } from 'react'
import { Box, Text } from '../../ink.js'
import { logForDebugging } from '../../utils/debug.js'
import { errorMessage } from '../../utils/errors.js'
import {
  formatPluginEvalReport,
  runPluginEval,
  skipTriggerRunner,
} from '../../utils/plugins/pluginEval.js'

type Props = {
  onComplete: (result?: string) => void
  target?: string
}

/** `/plugin eval`: runs the trigger evaluations and reports them. */
export function EvalPlugin({ onComplete, target }: Props): React.ReactNode {
  const abortRef = useRef(new AbortController())

  useEffect(() => {
    const controller = abortRef.current
    async function runEval() {
      // If no path provided, show usage
      if (!target) {
        onComplete(
          'Usage: /plugin eval [path]\n\n' +
            'Run trigger evaluations for a skill against the queries in its evals/ folder.\n\n' +
            'Examples:\n' +
            '  /plugin eval ./my-skill\n' +
            '  /plugin eval ~/.claude/skills/pdf-tools\n\n' +
            'Each evals/*.md file needs frontmatter with `query` (string)\n' +
            'and `should_trigger` (boolean). The spec recommends at least five.\n\n' +
            'Or from the command line:\n' +
            '  claude plugin eval [path]',
        )
        return
      }

      try {
        const result = await runPluginEval(
          target,
          controller.signal,
          skipTriggerRunner,
        )
        process.exitCode = result.failCount > 0 ? 1 : 0
        const summary =
          result.queries.length === 0
            ? ''
            : result.failCount > 0
              ? `\n\n${figures.cross} Evaluation failed`
              : result.skippedCount === result.queries.length
                ? `\n\n${figures.info} Eval queries validated; trigger tests pending model integration`
                : `\n\n${figures.tick} Evaluation passed`
        onComplete(formatPluginEvalReport(result) + summary)
      } catch (error) {
        process.exitCode = 2
        logForDebugging(
          `Plugin eval failed for ${target}: ${errorMessage(error)}`,
          { level: 'error' },
        )
        onComplete(`${figures.cross} ${errorMessage(error)}`)
      }
    }

    void runEval()
    return () => controller.abort()
  }, [onComplete, target])

  return (
    <Box flexDirection="column">
      <Text>Running evaluation…</Text>
    </Box>
  )
}
