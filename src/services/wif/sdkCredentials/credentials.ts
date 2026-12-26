// Vendored from the Anthropic TypeScript SDK: profile configuration and
// credentials files.
import { getPlatformHeaders, readEnv } from './runtime.js'
import type { CredentialsConfig, CredentialsFile } from './types.js'

function validateProfileName(name: string): void {
  if (!name) throw Error('profile name is empty')
  if (name === '.' || name === '..') {
    throw Error(`profile name "${name}" is not allowed`)
  }
  if (name.includes('/') || name.includes('\\')) {
    throw Error(`profile name "${name}" must not contain path separators`)
  }
  if (!PROFILE_NAME_PATTERN.test(name)) {
    throw Error(
      `profile name "${name}" contains disallowed characters (allowed: letters, digits, '_', '.', '-')`,
    )
  }
}

export const CREDENTIALS_VERSION = '1.0'

const PROFILE_NAME_PATTERN = /^[A-Za-z0-9_.-]+$/

export const loadConfig = async (): Promise<CredentialsConfig | null> => {
  const configDir = await getConfigDir()
  if (configDir === null) return null
  const profile = await getActiveProfile()
  if (profile === null) return null
  validateProfileName(profile)
  const fs = await import('fs')
  const path = await import('path')
  const configPath = path.join(configDir, 'configs', `${profile}.json`)
  let content: string | null
  try {
    content = await fs.promises.readFile(configPath, 'utf-8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw Error(`failed to read config file ${configPath}: ${error}`)
    }
    content = null
  }
  if (content === null) {
    const organizationId = readEnv('ANTHROPIC_ORGANIZATION_ID')
    const identityTokenFile = readEnv('ANTHROPIC_IDENTITY_TOKEN_FILE')
    const federationRuleId = readEnv('ANTHROPIC_FEDERATION_RULE_ID')
    if (federationRuleId && organizationId) {
      return {
        organization_id: organizationId,
        base_url: readEnv('ANTHROPIC_BASE_URL'),
        authentication: {
          type: 'oidc_federation',
          federation_rule_id: federationRuleId,
          service_account_id: readEnv('ANTHROPIC_SERVICE_ACCOUNT_ID'),
          identity_token: identityTokenFile
            ? { source: 'file', path: identityTokenFile }
            : undefined,
          scope: readEnv('ANTHROPIC_SCOPE'),
        },
      }
    }
    return null
  }
  let config
  try {
    config = JSON.parse(content)
  } catch (error) {
    throw Error(`failed to parse config file ${configPath}: ${error}`)
  }
  if (!config.authentication) {
    throw Error(`config file ${configPath} is missing "authentication"`)
  }
  const type = config.authentication.type
  if (type !== 'oidc_federation' && type !== 'user_oauth') {
    throw Error(
      `authentication.type "${type}" is not a known authentication type`,
    )
  }
  config.organization_id ??= readEnv('ANTHROPIC_ORGANIZATION_ID')
  config.base_url ??= readEnv('ANTHROPIC_BASE_URL')
  config.authentication.scope ??= readEnv('ANTHROPIC_SCOPE')
  if (config.authentication.type === 'oidc_federation') {
    if (!config.authentication.identity_token) {
      const identityTokenFile = readEnv('ANTHROPIC_IDENTITY_TOKEN_FILE')
      if (identityTokenFile) {
        config.authentication.identity_token = {
          source: 'file',
          path: identityTokenFile,
        }
      }
    }
    if (!config.authentication.federation_rule_id) {
      config.authentication.federation_rule_id =
        readEnv('ANTHROPIC_FEDERATION_RULE_ID') ?? ''
    }
    config.authentication.service_account_id ??= readEnv(
      'ANTHROPIC_SERVICE_ACCOUNT_ID',
    )
  }
  return config
}

export const loadCredentials = async (): Promise<CredentialsFile | null> => {
  const config = await loadConfig()
  const credentialsPath = await getCredentialsPath(config)
  if (!credentialsPath) return null
  const fs = await import('fs')
  let content: string
  try {
    content = await fs.promises.readFile(credentialsPath, 'utf-8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw Error(
        `failed to read credentials file ${credentialsPath}: ${error}`,
      )
    }
    return null
  }
  let credentials
  try {
    credentials = JSON.parse(content)
  } catch (error) {
    throw Error(`failed to parse credentials file ${credentialsPath}: ${error}`)
  }
  if (credentials.type && credentials.type !== 'oauth_token') {
    throw Error(
      `credentials file ${credentialsPath} has unsupported type "${credentials.type}" (want "oauth_token")`,
    )
  }
  return credentials
}

export const getCredentialsPath = async (
  config: CredentialsConfig | null,
): Promise<string | null> => {
  if (config?.authentication.credentials_path) {
    return config.authentication.credentials_path
  }
  const configDir = await getConfigDir()
  if (!configDir) return null
  const profile = await getActiveProfile()
  if (!profile) return null
  const path = await import('path')
  return path.join(configDir, 'credentials', `${profile}.json`)
}

const getConfigDir = async (): Promise<string | null> => {
  if (!isNodeLike()) return null
  const path = await import('path')
  const configDir = readEnv('ANTHROPIC_CONFIG_DIR')
  if (configDir) return configDir
  const platformOS = getPlatformHeaders()['X-Stainless-OS']
  if (platformOS === 'Windows') {
    const appData = readEnv('APPDATA')
    if (appData) return path.join(appData, 'Anthropic')
    const userProfile = readEnv('USERPROFILE')
    if (userProfile) {
      return path.join(userProfile, 'AppData', 'Roaming', 'Anthropic')
    }
    return null
  }
  const xdgConfigHome = readEnv('XDG_CONFIG_HOME')
  if (xdgConfigHome) return path.join(xdgConfigHome, 'anthropic')
  const home = readEnv('HOME')
  if (home) return path.join(home, '.config', 'anthropic')
  return null
}

const isNodeLike = (): boolean => {
  const runtime = getPlatformHeaders()['X-Stainless-Runtime']
  return runtime === 'node' || runtime === 'deno'
}

const getActiveProfile = async (): Promise<string | null> => {
  const configDir = await getConfigDir()
  if (!configDir) return null
  const envProfile = readEnv('ANTHROPIC_PROFILE')
  if (envProfile) return envProfile
  const fs = await import('fs')
  const path = await import('path')
  const activeConfigPath = path.join(configDir, 'active_config')
  try {
    return (
      (await fs.promises.readFile(activeConfigPath, 'utf-8')).trim() ||
      'default'
    )
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw Error(`failed to read ${activeConfigPath}: ${error}`)
    }
    return 'default'
  }
}
