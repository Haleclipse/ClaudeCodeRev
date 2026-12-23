/**
 * Linux native (bundled) builds embed the apply-seccomp helper in the
 * executable itself. /proc/self/exe is opened for each sandboxed command and
 * handed to the child on a fixed fd, and sandbox-runtime invokes the helper
 * through it.
 */

import { openSync } from 'fs'
import { isInBundledMode } from '../bundledMode.js'
import { logError } from '../log.js'

/** fd the sandboxed child receives the executable on. */
export const APPLY_SECCOMP_FD = 3

function isEmbeddedSeccompEnabled(): boolean {
  return process.platform === 'linux' && isInBundledMode()
}

export async function openSelfExecutable(): Promise<number | undefined> {
  if (!isEmbeddedSeccompEnabled()) return
  try {
    return openSync('/proc/self/exe', 'r')
  } catch (error) {
    logError(new Error(`seccomp: failed to open /proc/self/exe: ${error}`))
    return
  }
}

export function getEmbeddedSeccompConfig():
  | { applyPath: string; argv0: string }
  | undefined {
  if (!isEmbeddedSeccompEnabled()) return
  return {
    applyPath: `/proc/self/fd/${APPLY_SECCOMP_FD}`,
    argv0: 'apply-seccomp',
  }
}
