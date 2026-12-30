import { AsyncLocalStorage } from 'async_hooks'
import { mkdir, readdir, readFile, unlink, writeFile } from 'fs/promises'
import { atomicWriteFile } from './atomicWrite.js'
import { getErrnoCode } from './errors.js'

/**
 * Reads, writes, lists and deletes files and creates directories, parents
 * included, with `fs/promises`.
 */
export class ConfigFs {
  read(path: string): Promise<string> {
    return readFile(path, 'utf8')
  }

  readBytes(path: string): Promise<Buffer> {
    return readFile(path)
  }

  write(path: string, content: string): Promise<void> {
    return writeFile(path, content, 'utf8')
  }

  async mkdir(path: string): Promise<void> {
    try {
      await mkdir(path, { recursive: true })
    } catch (error) {
      if (getErrnoCode(error) !== 'EEXIST') throw error
    }
  }

  atomicWrite(path: string, content: string, mode?: number): Promise<void> {
    return atomicWriteFile(path, content, mode)
  }

  delete(path: string): Promise<void> {
    return unlink(path)
  }

  list(path: string): Promise<string[]> {
    return readdir(path)
  }
}

const configFsStorage = new AsyncLocalStorage<ConfigFs>()

/**
 * The file system behind the config state files: the one of the current async
 * context, a new ConfigFs without one.
 */
export function getConfigFs(): ConfigFs {
  return configFsStorage.getStore() ?? new ConfigFs()
}
