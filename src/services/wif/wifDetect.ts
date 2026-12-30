// Detects whether Workload Identity Federation authentication is configured.
import { readFileSync } from 'fs'
import memoize from 'lodash-es/memoize.js'
import { join } from 'path'
import { isFsInaccessible } from '../../utils/errors.js'

const FEDERATION_ENV_VARS = [
  'ANTHROPIC_FEDERATION_RULE_ID',
  'ANTHROPIC_ORGANIZATION_ID',
]

export type WIFSource = 'profile-explicit' | 'env-quad' | 'profile-implicit'

/**
 * The WIF source that applies, computed once per process: the profile named by
 * ANTHROPIC_PROFILE (without falling back to env vars), else both federation
 * env vars, else the active profile. A profile qualifies when its
 * authentication.type is oidc_federation or user_oauth; a user_oauth profile
 * also needs a readable credentials file.
 */
export const getWIFPrecedenceSource = memoize((): WIFSource | null => {
  const configDir = getConfigRoot()
  const envProfile = process.env.ANTHROPIC_PROFILE?.trim()
  if (envProfile) {
    if (configDir === null) return null
    const type = readAuthType(configDir, envProfile)
    return type === 'oidc_federation' || type === 'user_oauth'
      ? 'profile-explicit'
      : null
  }
  if (FEDERATION_ENV_VARS.every(name => process.env[name]?.trim())) {
    return 'env-quad'
  }
  if (configDir !== null) {
    const type = readAuthType(configDir, getProfileName(configDir))
    if (type === 'oidc_federation' || type === 'user_oauth') {
      return 'profile-implicit'
    }
  }
  return null
})

export function clearWIFPrecedenceSourceCache(): void {
  getWIFPrecedenceSource.cache.clear?.()
}

export function isWIFActive(): boolean {
  return getWIFPrecedenceSource() !== null
}

export function getWIFAuthType(): 'oidc_federation' | 'user_oauth' | null {
  const source = getWIFPrecedenceSource()
  if (source === null) return null
  if (source === 'env-quad') return 'oidc_federation'
  const configDir = getConfigRoot()
  if (configDir === null) return null
  const profile =
    source === 'profile-explicit'
      ? (process.env.ANTHROPIC_PROFILE?.trim() ?? 'default')
      : getProfileName(configDir)
  const type = readAuthType(configDir, profile)
  return type === 'oidc_federation' || type === 'user_oauth' ? type : null
}

export function getWIFStatusLine(): string {
  const source = getWIFPrecedenceSource()
  if (source === 'env-quad') {
    const workspaceId = process.env.ANTHROPIC_WORKSPACE_ID?.trim()
    return `env-quad · org ${shortenId(process.env.ANTHROPIC_ORGANIZATION_ID ?? '')} · rule ${shortenId(process.env.ANTHROPIC_FEDERATION_RULE_ID ?? '')}${workspaceId ? ` · ws ${workspaceId.startsWith('wrkspc_') ? shortenId(workspaceId) : workspaceId}` : ''}`
  }
  if (source === 'profile-explicit' || source === 'profile-implicit') {
    const configDir = getConfigRoot()
    const profile =
      configDir === null
        ? 'default'
        : source === 'profile-explicit'
          ? (process.env.ANTHROPIC_PROFILE?.trim() ?? 'default')
          : getProfileName(configDir)
    return `credentials-file · ${getWIFAuthType() ?? 'unknown'} · profile ${profile}`
  }
  return 'inactive'
}

function shortenId(id: string): string {
  return id.length <= 6 ? id : `…${id.slice(-6)}`
}

function getProfileName(configDir: string): string {
  return (
    readFileIfAccessible(join(configDir, 'active_config'))?.trim() || 'default'
  )
}

function readAuthType(configDir: string, profile: string): string | null {
  const content = readFileIfAccessible(
    join(configDir, 'configs', `${profile}.json`),
  )
  if (content === null) return null
  let config
  try {
    config = JSON.parse(content)
  } catch {
    return null
  }
  const type = config?.authentication?.type ?? null
  if (type === 'user_oauth') {
    const credentialsPath =
      config?.authentication?.credentials_path ??
      join(configDir, 'credentials', `${profile}.json`)
    if (readFileIfAccessible(credentialsPath) === null) return null
  }
  return type
}

function getConfigRoot(): string | null {
  const configDir = process.env.ANTHROPIC_CONFIG_DIR?.trim()
  if (configDir) return configDir
  const xdgConfigHome = process.env.XDG_CONFIG_HOME?.trim()
  if (xdgConfigHome) return join(xdgConfigHome, 'anthropic')
  const home = process.env.HOME?.trim()
  return home ? join(home, '.config', 'anthropic') : null
}

function readFileIfAccessible(filePath: string): string | null {
  try {
    return readFileSync(filePath, 'utf-8')
  } catch (error) {
    if (isFsInaccessible(error)) return null
    throw error
  }
}
