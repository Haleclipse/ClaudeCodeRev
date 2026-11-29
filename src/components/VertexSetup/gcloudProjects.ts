import { readdir, readFile } from 'fs/promises'
import { homedir } from 'os'
import { join } from 'path'
import { jsonParse } from '../../utils/slowOperations.js'

export async function readGcloudProjectIds(): Promise<string[]> {
  const projects = new Set<string>()
  const configDir = process.env.CLOUDSDK_CONFIG ?? getDefaultGcloudConfigDir()
  try {
    const configurationsDir = join(configDir, 'configurations')
    for (const name of await readdir(configurationsDir)) {
      if (!name.startsWith('config_')) continue
      try {
        const content = await readFile(join(configurationsDir, name), 'utf8')
        for (const match of content.matchAll(/^project\s*=\s*(\S+)/gm)) {
          const project = match[1]?.trim()
          if (project) projects.add(project)
        }
      } catch {}
    }
  } catch {}
  try {
    const credentials = jsonParse(
      await readFile(
        join(configDir, 'application_default_credentials.json'),
        'utf8',
      ),
    ) as { quota_project_id?: string }
    if (credentials.quota_project_id)
      projects.add(credentials.quota_project_id)
  } catch {}
  return [...projects].sort()
}

function getDefaultGcloudConfigDir(): string {
  if (process.platform === 'win32' && process.env.APPDATA)
    return join(process.env.APPDATA, 'gcloud')
  return join(homedir(), '.config', 'gcloud')
}
