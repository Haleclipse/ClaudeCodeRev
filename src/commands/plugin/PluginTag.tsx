import figures from 'figures'
import * as React from 'react'
import { useEffect } from 'react'
import { Box, Text } from '../../ink.js'
import {
  executePluginTag,
  getPluginTagMessage,
  planPluginTag,
} from '../../utils/plugins/pluginTag.js'

const USAGE = `Usage: /plugin tag [path] [--push] [--dry-run] [-f|--force]

Create a {name}--v{version} git tag for the plugin at <path> (default: .).
Validates plugin.json and any enclosing marketplace entry agree on the version.

For -m/--message and --remote, use the CLI: claude plugin tag --help`

type Props = {
  onComplete: (result?: string) => void
  path?: string
  push: boolean
  dryRun: boolean
  force: boolean
  unknownFlag?: string
}

export function PluginTag({
  onComplete,
  path,
  push,
  dryRun,
  force,
  unknownFlag,
}: Props): React.ReactNode {
  useEffect(() => {
    void run()

    async function run(): Promise<void> {
      if (unknownFlag !== undefined) {
        onComplete(
          unknownFlag === '--help' || unknownFlag === '-h'
            ? USAGE
            : `${figures.cross} Unexpected argument "${unknownFlag}".\n\n${USAGE}`,
        )
        return
      }

      const result = await planPluginTag(path ?? '.', { force })
      const lines = result.warnings.map(formatWarning)
      if (!result.ok) {
        lines.push(`${figures.cross} ${result.error}`)
        onComplete(lines.join('\n'))
        return
      }
      const { plan } = result
      lines.push(
        `Plugin:  ${plan.pluginName}`,
        `Version: ${plan.version} (from ${plan.versionFrom})`,
      )
      if (plan.marketplace) {
        lines.push(
          `Marketplace entry: plugins[${plan.marketplace.entryIndex}] in ${plan.marketplace.path}` +
            (plan.marketplace.entryVersion
              ? ` (version: ${plan.marketplace.entryVersion})`
              : ''),
        )
      }
      lines.push(`Tag:     ${plan.tag}`, '')

      const pushCommand = `git -C ${plan.gitRoot} push ${force ? '--force ' : ''}origin refs/tags/${plan.tag}`
      if (dryRun) {
        lines.push(
          `${figures.tick} Dry run — would create tag ${plan.tag} at HEAD in ${plan.gitRoot}`,
          `  git -C ${plan.gitRoot} tag ${force ? '-f ' : ''}-a ${plan.tag} -m "${getPluginTagMessage(plan, undefined)}"`,
          `  ${pushCommand}`,
        )
        onComplete(lines.join('\n'))
        return
      }

      const tagResult = await executePluginTag(plan, {
        push,
        force,
        message: undefined,
        remote: 'origin',
      })
      if (!tagResult.ok) {
        lines.push(`${figures.cross} ${tagResult.error}`)
        onComplete(lines.join('\n'))
        return
      }
      lines.push(`${figures.tick} Created tag ${plan.tag}`)
      lines.push(
        tagResult.pushed
          ? `${figures.tick} Pushed to origin`
          : `  Push with: ${pushCommand}`,
      )
      lines.push(
        '',
        'For -m/--message and --remote, use: claude plugin tag --help',
      )
      onComplete(lines.join('\n'))
    }
  }, [onComplete, path, push, dryRun, force, unknownFlag])

  return (
    <Box flexDirection="column">
      <Text>Preparing tag…</Text>
    </Box>
  )
}

function formatWarning(warning: string): string {
  return `${figures.warning} ${warning}`
}
