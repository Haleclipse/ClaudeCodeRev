import { mkdir, readFile, writeFile } from 'fs/promises'

/**
 * Reads and writes UTF-8 files and creates directories, parents included, with
 * `fs/promises`.
 */
export class ConfigFs {
  read(path: string): Promise<string> {
    return readFile(path, 'utf8')
  }

  write(path: string, content: string): Promise<void> {
    return writeFile(path, content, 'utf8')
  }

  async mkdir(path: string): Promise<void> {
    await mkdir(path, { recursive: true })
  }
}

export const configFs = new ConfigFs()
