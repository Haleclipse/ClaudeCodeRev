// Replaces a file through a temp file and rename, so an interrupted write does
// not leave a truncated file behind.
import { randomBytes } from 'crypto'
import { copyFileSync, renameSync, unlinkSync, writeFileSync } from 'fs'
import { copyFile, rename, unlink, writeFile } from 'fs/promises'
import { getErrnoCode } from './errors.js'

// rename error codes after which the temp file is copied over the target instead
const COPY_FALLBACK_CODES = new Set(['EXDEV', 'EPERM', 'EEXIST', 'EBUSY'])

export async function atomicWriteFile(
  filePath: string,
  data: string,
  mode?: number,
): Promise<void> {
  const tempPath = `${filePath}.tmp.${randomBytes(4).toString('hex')}`
  try {
    await writeFile(tempPath, data, { encoding: 'utf8', mode })
    try {
      await rename(tempPath, filePath)
    } catch (error) {
      const code = getErrnoCode(error)
      // rename cannot replace the target here: copy over it instead
      if (code !== undefined && COPY_FALLBACK_CODES.has(code)) {
        await copyFile(tempPath, filePath)
        await unlink(tempPath).catch(() => {})
      } else {
        throw error
      }
    }
  } catch (error) {
    await unlink(tempPath).catch(() => {})
    throw error
  }
}

export function atomicWriteFileSync(
  filePath: string,
  data: string,
  mode?: number,
): void {
  const tempPath = `${filePath}.tmp.${randomBytes(4).toString('hex')}`
  try {
    writeFileSync(tempPath, data, { encoding: 'utf8', mode })
    try {
      renameSync(tempPath, filePath)
    } catch (error) {
      const code = getErrnoCode(error)
      // rename cannot replace the target here: copy over it instead
      if (code !== undefined && COPY_FALLBACK_CODES.has(code)) {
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
