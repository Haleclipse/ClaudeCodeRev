/**
 * macOS: re-execute the current process with posix_spawn as its own TCC
 * responsible process (responsibility_spawnattrs_setdisclaim).
 */
import { isInBundledMode } from '../utils/bundledMode.js'
import { getPlatform } from '../utils/platform.js'

/**
 * Replaces the process image (POSIX_SPAWN_SETEXEC) with this same program,
 * disclaiming responsibility. CLAUDE_BG_TCC_DISCLAIMED marks the new image,
 * which drops the variable and carries on. Any failure is ignored.
 */
export function disclaimTccResponsibility(): void {
  if (getPlatform() !== 'macos') return
  if (process.env.CLAUDE_BG_TCC_DISCLAIMED) {
    delete process.env.CLAUDE_BG_TCC_DISCLAIMED
    return
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const ffi = require('bun:ffi') as typeof import('bun:ffi')
    const { symbols } = ffi.dlopen('/usr/lib/libSystem.B.dylib', {
      posix_spawnattr_init: { args: ['ptr'], returns: 'int' },
      posix_spawnattr_setflags: { args: ['ptr', 'i16'], returns: 'int' },
      posix_spawnattr_destroy: { args: ['ptr'], returns: 'int' },
      responsibility_spawnattrs_setdisclaim: {
        args: ['ptr', 'int'],
        returns: 'int',
      },
      posix_spawn: {
        args: ['ptr', 'ptr', 'ptr', 'ptr', 'ptr', 'ptr'],
        returns: 'int',
      },
    })
    const attr = new BigUint64Array(1)
    if (symbols.posix_spawnattr_init(attr) !== 0) return
    try {
      const POSIX_SPAWN_SETEXEC = 64
      if (
        symbols.posix_spawnattr_setflags(attr, POSIX_SPAWN_SETEXEC) !== 0 ||
        symbols.responsibility_spawnattrs_setdisclaim(attr, 1) !== 0
      ) {
        return
      }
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
      const execPath = process.execPath
      const command = isInBundledMode()
        ? [execPath]
        : [execPath, process.argv[1]!]
      const path = Buffer.from(execPath + '\0', 'utf8')
      const argv = cStringArray([...command, ...process.argv.slice(2)])
      const envp = cStringArray(
        Object.entries({
          ...process.env,
          CLAUDE_BG_TCC_DISCLAIMED: '1',
        }).flatMap(([name, value]) =>
          value === undefined ? [] : [`${name}=${value}`],
        ),
      )
      symbols.posix_spawn(null, path, null, attr, argv, envp)
    } finally {
      symbols.posix_spawnattr_destroy(attr)
    }
  } catch {}
}
