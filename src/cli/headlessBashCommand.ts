/**
 * Runs a `bash_command` input message: the command goes straight to a one-shot
 * shell subprocess, without a model turn.
 */
import { randomUUID, type UUID } from 'crypto'
import {
  BASH_EXIT_CODE_TAG,
  BASH_STDERR_TAG,
  BASH_STDOUT_TAG,
} from '../constants/xml.js'
import {
  logFeatureBad,
  logFeatureOk,
} from '../services/analytics/featureHealth.js'
import { getCwd } from '../utils/cwd.js'
import { execFileNoThrowWithCwd } from '../utils/execFileNoThrow.js'
import { resolveDefaultShell } from '../utils/shell/resolveDefaultShell.js'
import { escapeXml } from '../utils/xml.js'

export async function runHeadlessBashCommand(options: {
  command: string
  cwd?: string
  abortSignal: AbortSignal
}): Promise<{ outputUuid: UUID; outputText: string; exitCode: number }> {
  const { command } = options
  const cwd = options.cwd ?? getCwd()
  const { file, args } =
    resolveDefaultShell() === 'powershell'
      ? { file: 'pwsh', args: ['-NoProfile', '-Command', command] }
      : { file: '/bin/sh', args: ['-c', command] }
  const { stdout, stderr, code, error } = await execFileNoThrowWithCwd(
    file,
    args,
    { abortSignal: options.abortSignal, cwd, preserveOutputOnError: true },
  )
  // The error string stands in for stderr unless it only restates the exit code
  const errorText =
    error && !error.startsWith(`Command failed with exit code ${code}`)
      ? error
      : ''
  if (errorText) logFeatureBad('input_remote_bash', 'spawn_failed')
  else logFeatureOk('input_remote_bash')
  return {
    outputUuid: randomUUID(),
    outputText: `<${BASH_STDOUT_TAG}>${escapeXml(stdout)}</${BASH_STDOUT_TAG}><${BASH_STDERR_TAG}>${escapeXml(stderr || errorText)}</${BASH_STDERR_TAG}><${BASH_EXIT_CODE_TAG}>${code}</${BASH_EXIT_CODE_TAG}>`,
    exitCode: code,
  }
}
