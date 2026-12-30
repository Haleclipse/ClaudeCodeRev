/**
 * Replace the current process with another program through execve(2), so that
 * a relaunch keeps the pid and leaves no parent waiting on a child.
 */
import { isAbsolute } from 'path'
import { logForDebugging } from './debug.js'
import { errorMessage } from './errors.js'
import { getPlatform } from './platform.js'

/**
 * Call execve(2) from libc. Returns only on failure (or without trying on
 * Windows and for a command that is not an absolute path): the caller falls
 * back to spawning.
 */
export function execReplaceProcess(
  cmd: string,
  argv: string[],
  env: NodeJS.ProcessEnv,
  cwd: string | undefined,
): void {
  const platform = getPlatform()
  if (platform === 'windows' || !isAbsolute(cmd)) return
  let previousCwd: string | undefined
  try {
    if (cwd) {
      previousCwd = process.cwd()
      process.chdir(cwd)
    }
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const ffi = require('bun:ffi') as typeof import('bun:ffi')
    const { symbols } = ffi.dlopen(
      platform === 'macos' ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6',
      {
        execve: { args: ['ptr', 'ptr', 'ptr'], returns: 'int' },
      },
    )
    // The buffers stay referenced while the pointers to them are in use
    const buffers: Buffer[] = []
    const cString = (value: string): bigint => {
      const buffer = Buffer.from(value + '\0', 'utf8')
      buffers.push(buffer)
      return BigInt(ffi.ptr(buffer))
    }
    // A NULL-terminated array of C strings (argv, envp)
    const cStringArray = (values: string[]): BigUint64Array => {
      const array = new BigUint64Array(values.length + 1)
      values.forEach((value, i) => (array[i] = cString(value)))
      return array
    }
    const envEntries = Object.entries(env).flatMap(([name, value]) =>
      value === undefined ? [] : [`${name}=${value}`],
    )
    const path = Buffer.from(cmd + '\0', 'utf8')
    symbols.execve(path, cStringArray(argv), cStringArray(envEntries))
    logForDebugging(`execve(${cmd}) failed — falling back to spawn`, {
      level: 'warn',
    })
  } catch (err) {
    logForDebugging(
      `execReplaceProcess: ${errorMessage(err)} — falling back to spawn`,
      { level: 'warn' },
    )
  } finally {
    if (previousCwd !== undefined) {
      try {
        process.chdir(previousCwd)
      } catch {}
    }
  }
}
