// Detects whether Workload Identity Federation authentication is configured.
import { readFileSync } from 'fs'
import { join } from 'path'
import { isFsInaccessible } from '../../utils/errors.js'

const FEDERATION_ENV_VARS = [
  'ANTHROPIC_FEDERATION_RULE_ID',
  'ANTHROPIC_ORGANIZATION_ID',
  'ANTHROPIC_IDENTITY_TOKEN',
  'ANTHROPIC_IDENTITY_TOKEN_FILE',
]

export type WIFSource = 'credentials-file' | 'env-quad'

export function getWIFPrecedenceSource(): WIFSource | null {
  const configPath = getProfileConfigPath()
  const content =
    configPath !== null ? readFileIfAccessible(configPath) : null
  if (content !== null) {
    let config
    try {
      config = JSON.parse(content)
    } catch {}
    const type = config?.authentication?.type
    if (type === 'oidc_federation') return 'credentials-file'
    if (type !== undefined) return null
  }
  if (FEDERATION_ENV_VARS.some(name => process.env[name]?.trim())) {
    return 'env-quad'
  }
  return null
}

export function isWIFActive(): boolean {
  return getWIFPrecedenceSource() !== null
}

export function getWIFStatusLine(): string {
  const source = getWIFPrecedenceSource()
  if (source === 'env-quad') {
    const organizationId = process.env.ANTHROPIC_ORGANIZATION_ID
    const federationRuleId = process.env.ANTHROPIC_FEDERATION_RULE_ID
    if (!organizationId || !federationRuleId) {
      return 'incomplete config (need FEDERATION_RULE_ID + ORGANIZATION_ID)'
    }
    return `env-quad · org ${shortenId(organizationId)} · rule ${shortenId(federationRuleId)}`
  }
  if (source === 'credentials-file') {
    const configDir = getConfigRoot()
    return `credentials-file · profile ${configDir ? getProfileName(configDir) : 'default'}`
  }
  return 'inactive'
}

function shortenId(id: string): string {
  return id.length <= 6 ? id : `…${id.slice(-6)}`
}

function getProfileConfigPath(): string | null {
  const configDir = getConfigRoot()
  if (configDir === null) return null
  return join(configDir, 'configs', `${getProfileName(configDir)}.json`)
}

function getProfileName(configDir: string): string {
  return (
    process.env.ANTHROPIC_PROFILE?.trim() ||
    readFileIfAccessible(join(configDir, 'active_config'))?.trim() ||
    'default'
  )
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
