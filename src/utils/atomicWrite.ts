// Replaces a file through a temp file and rename, so an interrupted write does
// not leave a truncated file behind.
import { randomBytes } from 'crypto'
import { copyFileSync, renameSync, unlinkSync, writeFileSync } from 'fs'
import { getErrnoCode } from './errors.js'

export function atomicWriteFileSync(
  filePath: string,
  data: string,
  mode: number,
): void {
  const tempPath = `${filePath}.tmp.${randomBytes(4).toString('hex')}`
  try {
    writeFileSync(tempPath, data, { encoding: 'utf8', mode })
    try {
      renameSync(tempPath, filePath)
    } catch (error) {
      const code = getErrnoCode(error)
      // rename cannot replace the target here: copy over it instead
      if (code === 'EXDEV' || code === 'EPERM' || code === 'EEXIST') {
        copyFileSync(tempPath, filePath)
        try {
          unlinkSync(tempPath)
        } catch {}
      } else {
        throw error
      }
    }
  } catch (error) {
    try {
      unlinkSync(tempPath)
    } catch {}
    throw error
  }
}
