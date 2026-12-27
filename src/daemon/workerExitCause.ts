/**
 * Why a process exited on a failure path, left as a small file in its job
 * directory. The supervisor reads it, and removes it, after a background
 * worker exits with a non-zero code.
 */
import { readFileSync, unlinkSync, writeFileSync } from 'fs'
import { join } from 'path'

const EXIT_CAUSE_FILE = 'exit-cause'

/** `jobDir` defaults to `CLAUDE_JOB_DIR`; without one nothing is written. */
export function setBgExitCause(cause: string, jobDir?: string): void {
  const dir = jobDir ?? process.env.CLAUDE_JOB_DIR
  if (!dir) return
  try {
    writeFileSync(join(dir, EXIT_CAUSE_FILE), cause)
  } catch {}
}

export function readAndClearBgExitCause(jobDir: string): string | undefined {
  const file = join(jobDir, EXIT_CAUSE_FILE)
  try {
    const cause = readFileSync(file, 'utf8')
    unlinkSync(file)
    return cause
  } catch {
    return undefined
  }
}
