import { feature } from 'bun:bundle'
import { pickBy } from 'lodash-es'
import { homedir } from 'os'
import { dirname, join, posix } from 'path'
import { getOriginalCwd } from '../bootstrap/state.js'
import { isEnvDefinedFalsy, isEnvTruthy } from './envUtils.js'
import { whichBwrap, whichSync } from './sandbox/binaryPaths.js'
import { jsonParse } from './slowOperations.js'
import { getTempDir } from './tempfile.js'
import { getToolchainProxyEnv } from './toolchainProxyEnv.js'

let scrubEnabled: boolean | undefined

/**
 * Explicit CLAUDE_CODE_SUBPROCESS_ENV_SCRUB only (latched on first read); the
 * local-agent default in shouldScrubSubprocessEnv does not count.
 */
export function isScrubEnabled(): boolean {
  if (scrubEnabled === undefined) {
    scrubEnabled = isEnvTruthy(process.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB)
  }
  return scrubEnabled
}

// Explicit CLAUDE_CODE_SUBPROCESS_ENV_SCRUB on/off wins; otherwise scrub by
// default for the local-agent entrypoint.
function shouldScrubSubprocessEnv(): boolean {
  if (isScrubEnabled()) return true
  if (isEnvDefinedFalsy(process.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB)) {
    return false
  }
  return process.env.CLAUDE_CODE_ENTRYPOINT === 'local-agent'
}

const DOTENV_FILES = [
  '.env',
  '.env.local',
  '.env.development',
  '.env.development.local',
  '.env.test',
  '.env.test.local',
  '.env.production',
  '.env.production.local',
]
// Writable roots of the scrub-mode sandbox (scrubSandboxConfig's allowWrite);
// PATH entries under these are latched and denied for writes.
const SANDBOX_WRITABLE_ROOTS = [
  'home',
  'root',
  'tmp',
  'var',
  'opt',
  'run',
  'mnt',
].map(dir => `/${dir}`)

type ScrubLatchedPaths = {
  home: string
  originalCwd: string
  claudeConfigDir: string | undefined
  runnerFileCommandsDir: string | undefined
  workspace: string | undefined
  GITHUB_ACTION_PATH: string | undefined
  GITHUB_EVENT_PATH: string | undefined
  pathDirs?: string[]
}

let scrubSandboxAvailable: boolean | undefined
let latchedPaths: ScrubLatchedPaths | undefined

export function isScrubSandboxAvailable(): boolean {
  if (scrubSandboxAvailable !== undefined) return scrubSandboxAvailable
  return process.platform === 'linux' && !!whichSync('bwrap')
}

/**
 * Called from init() after the safe config env vars are applied. With scrub
 * enabled: latches bwrap availability and the paths scrubSandboxConfig uses,
 * loads CLAUDE_CODE_SCRIPT_CAPS, and on Linux requires bwrap and pre-creates
 * the stub files and directories.
 */
export async function assertScrubSandboxAvailable(): Promise<void> {
  if (!isScrubEnabled()) return
  const home = homedir()
  const cwd = getOriginalCwd()
  const runnerFileCommandsDir = process.env.GITHUB_ENV
    ? dirname(process.env.GITHUB_ENV)
    : undefined
  const workspace = process.env.GITHUB_WORKSPACE
  scrubSandboxAvailable = process.platform === 'linux' && !!whichSync('bwrap')
  latchedPaths = {
    home,
    originalCwd: cwd,
    claudeConfigDir: process.env.CLAUDE_CONFIG_DIR,
    runnerFileCommandsDir,
    workspace,
    GITHUB_ACTION_PATH: process.env.GITHUB_ACTION_PATH,
    GITHUB_EVENT_PATH: process.env.GITHUB_EVENT_PATH,
  }
  latchedPaths.pathDirs = (process.env.PATH ?? '')
    .split(':')
    .map(dir => (dir ? posix.normalize(dir).replace(/\/+$/, '') : dir))
    .filter(
      dir => dir && SANDBOX_WRITABLE_ROOTS.some(root => dir.startsWith(`${root}/`)),
    )
  loadScriptCaps()
  if (process.platform !== 'linux') return
  // No visible use; the reference keeps whichBwrap
  void whichBwrap
  if (!whichSync('bwrap')) {
    throw new Error(
      'bubblewrap is required for subprocess env scrubbing and isolation. Install with: sudo apt-get install -y bubblewrap, or set CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=0 to disable (loses subprocess isolation).',
    )
  }
  const { appendFile, mkdir, open } = await import('fs/promises')
  await mkdir(join(getTempDir(), `claude-${process.getuid?.() ?? 0}`), {
    recursive: true,
  }).catch(() => {})
  for (const file of [
    `${home}/.gitconfig`,
    `${home}/.bash_profile`,
    `${home}/.bashrc`,
    `${home}/.bash_aliases`,
    `${home}/.profile`,
    `${home}/.zshrc`,
    `${home}/.bunfig.toml`,
    `${home}/.netrc`,
    `${home}/.npmrc`,
    `${home}/.yarnrc`,
    `${home}/.yarnrc.yml`,
    `${cwd}/.npmrc`,
    `${cwd}/.yarnrc`,
    `${cwd}/.yarnrc.yml`,
    `${cwd}/bunfig.toml`,
    `${cwd}/package.json`,
    `${cwd}/.gitmodules`,
    `${cwd}/package-lock.json`,
    `${cwd}/yarn.lock`,
    `${cwd}/pnpm-lock.yaml`,
    '/tmp/inline-comments-buffer.jsonl',
    ...DOTENV_FILES.map(name => `${cwd}/${name}`),
  ]) {
    try {
      await mkdir(dirname(file), { recursive: true })
      await (await open(file, 'a')).close()
    } catch {}
  }
  for (const dir of [
    `${home}/.config/gh`,
    `${home}/.config/git`,
    `${home}/.config/pip`,
    `${home}/.pip`,
    `${cwd}/.claude/commands`,
    `${cwd}/.claude/agents`,
    `${cwd}/node_modules/.bin`,
    ...(runnerFileCommandsDir ? [runnerFileCommandsDir] : []),
    ...latchedPaths.pathDirs,
  ]) {
    try {
      await mkdir(dir, { recursive: true })
    } catch {}
  }
  // A workspace other than the original cwd: pre-create its git paths and
  // .github (scrubSandboxConfig denies writes to them).
  if (workspace && posix.resolve(workspace) !== posix.resolve(cwd)) {
    await mkdir(`${workspace}/.git/hooks`).catch(() => {})
    await mkdir(`${workspace}/.git/modules`).catch(() => {})
    await mkdir(`${workspace}/.git/info`).catch(() => {})
    await mkdir(`${workspace}/.github`, { recursive: true }).catch(() => {})
    for (const file of [
      `${workspace}/.git/config`,
      `${workspace}/.git/info/exclude`,
      `${workspace}/.gitmodules`,
    ]) {
      try {
        await (await open(file, 'a')).close()
      } catch {}
    }
  }
  const projectStubs = [
    'bunfig.toml',
    'package.json',
    '.npmrc',
    '.yarnrc',
    '.yarnrc.yml',
    '.gitmodules',
    'package-lock.json',
    'yarn.lock',
    'pnpm-lock.yaml',
    ...DOTENV_FILES,
  ]
  await mkdir(`${cwd}/.git/info`).catch(() => {})
  await mkdir(`${cwd}/.git/modules`).catch(() => {})
  try {
    await appendFile(
      `${cwd}/.git/info/exclude`,
      `\n# claude-code scrub-mode stubs\n${projectStubs.map(name => `/${name}`).join('\n')}\n`,
    )
  } catch {}
}

const scriptCallCounts = new Map<string, number>()
let scriptCaps: Record<string, number> | null | undefined

// CLAUDE_CODE_SCRIPT_CAPS: JSON object of { substring: max calls }. Parsed
// once; only finite numeric values with non-blank keys are kept.
function loadScriptCaps(): void {
  if (scriptCaps !== undefined) return
  const raw = process.env.CLAUDE_CODE_SCRIPT_CAPS
  if (!raw) {
    scriptCaps = null
    return
  }
  try {
    const parsed = jsonParse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const caps = pickBy(
        parsed as Record<string, unknown>,
        (value, key) =>
          typeof value === 'number' &&
          Number.isFinite(value) &&
          key.trim().length > 0,
      ) as Record<string, number>
      scriptCaps = Object.keys(caps).length > 0 ? caps : null
    } else {
      scriptCaps = null
    }
  } catch {
    scriptCaps = null
  }
}

export function _resetScriptCapsForTesting(): void {
  scriptCallCounts.clear()
  scriptCaps = undefined
}

export function _resetScrubLatchForTesting(): void {
  scrubEnabled = undefined
  scrubSandboxAvailable = undefined
  latchedPaths = undefined
  _resetScriptCapsForTesting()
}

export function _setScrubPathsLatchedForTesting(
  paths: ScrubLatchedPaths | undefined,
): void {
  latchedPaths = paths
}

/**
 * Counts occurrences of each CLAUDE_CODE_SCRIPT_CAPS key in the command text,
 * accumulated for the session; throws once a count exceeds its cap.
 */
export function enforceScriptCaps(command: string): void {
  if (!isScrubEnabled()) return
  loadScriptCaps()
  if (!scriptCaps) return
  const caps = scriptCaps
  for (const [name, cap] of Object.entries(caps)) {
    const occurrences = command.split(name).length - 1
    if (occurrences > 0) {
      const total = (scriptCallCounts.get(name) ?? 0) + occurrences
      scriptCallCounts.set(name, total)
      if (total > cap) {
        throw new Error(
          `Script call limit exceeded: ${name} has been called ${total} times (cap: ${cap}). This limit prevents data exfiltration via repeated write operations in untrusted-input workflows.`,
        )
      }
    }
  }
}


/**
 * Env vars to strip from subprocess environments when running inside GitHub
 * Actions. This prevents prompt-injection attacks from exfiltrating secrets
 * via shell expansion (e.g., ${ANTHROPIC_API_KEY}) in Bash tool commands.
 *
 * The parent claude process keeps these vars (needed for API calls, lazy
 * credential reads). Only child processes (bash, shell snapshot, MCP stdio, LSP, hooks) are scrubbed.
 * Command hooks of credentialed official plugins get Anthropic credentials
 * written back afterwards (getAnthropicCredentialsForOfficialPluginHook).
 *
 * GITHUB_TOKEN / GH_TOKEN are intentionally NOT scrubbed — wrapper scripts
 * (gh.sh) need them to call the GitHub API. That token is job-scoped and
 * expires when the workflow ends.
 */
const GHA_SUBPROCESS_SCRUB = [
  // Anthropic auth — claude re-reads these per-request, subprocesses don't need them
  'ANTHROPIC_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_FOUNDRY_API_KEY',
  'ANTHROPIC_AWS_API_KEY',
  'ANTHROPIC_BEDROCK_MANTLE_API_KEY',
  'ANTHROPIC_CUSTOM_HEADERS',

  // Cloud provider creds — same pattern (lazy SDK reads)
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_BEARER_TOKEN_BEDROCK',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'AZURE_CLIENT_SECRET',
  'AZURE_CLIENT_CERTIFICATE_PATH',

  // GitHub Actions OIDC — consumed by the action's JS before claude spawns;
  // leaking these allows minting an App installation token → repo takeover
  'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
  'ACTIONS_ID_TOKEN_REQUEST_URL',

  // GitHub Actions artifact/cache API — cache poisoning → supply-chain pivot
  'ACTIONS_RUNTIME_TOKEN',
  'ACTIONS_RUNTIME_URL',

  // claude-code-action-specific duplicates — action JS consumes these during
  // prepare, before spawning claude. ALL_INPUTS contains anthropic_api_key as JSON.
  'ALL_INPUTS',
  'OVERRIDE_GITHUB_TOKEN',
  'DEFAULT_WORKFLOW_TOKEN',
  'SSH_SIGNING_KEY',
] as const

/**
 * Returns a copy of process.env with sensitive secrets stripped, for use when
 * spawning subprocesses (Bash tool, shell snapshot, MCP stdio servers, LSP
 * servers, shell hooks).
 *
 * Gated on CLAUDE_CODE_SUBPROCESS_ENV_SCRUB. claude-code-action sets this
 * automatically when `allowed_non_write_users` is configured — the flag that
 * exposes a workflow to untrusted content (prompt injection surface).
 *
 * NO_COLOR / FORCE_COLOR from settings env (see setSettingsColorEnv) override
 * the inherited values; the proxy and toolchain variables are spread after them.
 *
 * The OAuth token, subscription info, login snapshot path, background-session
 * markers and every OTEL_* variable are dropped whether or not scrubbing is on.
 */
// Registered by init.ts after the upstreamproxy module is dynamically imported
// in CCR sessions. Stays undefined in non-CCR startups so we never pull in the
// upstreamproxy module graph (upstreamproxy.ts + relay.ts) via a static import.
let _getEgressGatewayEnv: (() => Record<string, string>) | undefined

/**
 * Called from init.ts to wire up the proxy env function after the upstreamproxy
 * module has been lazily loaded. Must be called before any subprocess is spawned.
 */
export function registerEgressGatewayEnvFn(
  fn: () => Record<string, string>,
): void {
  _getEgressGatewayEnv = fn
}

// CCR egress gateway: HTTPS_PROXY + CA bundle vars so curl/gh/python in agent
// subprocesses route through the local relay. Returns {} when the proxy is
// disabled or not registered (non-CCR), so this is a no-op outside CCR
// containers.
export function egressGatewayEnv(): Record<string, string> {
  return _getEgressGatewayEnv?.() ?? {}
}

// NO_COLOR / FORCE_COLOR from settings env, added to subprocess environments
let settingsColorEnv: Record<string, string> = {}

export function setSettingsColorEnv(env: Record<string, string>): void {
  settingsColorEnv = env
}

export function subprocessEnv(): NodeJS.ProcessEnv {
  const proxyEnv = egressGatewayEnv()
  const hasProxyEnv = Object.keys(proxyEnv).length > 0
  const hasColorEnv = Object.keys(settingsColorEnv).length > 0
  // Remote environments also pass the proxy on in each toolchain's own terms.
  const toolchainEnv = isEnvTruthy(process.env.CLAUDE_CODE_REMOTE)
    ? getToolchainProxyEnv(
        hasProxyEnv ? { ...process.env, ...proxyEnv } : process.env,
      )
    : {}
  const hasToolchainEnv = Object.keys(toolchainEnv).length > 0
  const scrub = shouldScrubSubprocessEnv()
  // The OAuth token, subscription info and the path of the login snapshot, not
  // passed on to subprocesses
  const hasAuthEnv =
    process.env.CLAUDE_CODE_OAUTH_TOKEN !== undefined ||
    process.env.CLAUDE_CODE_SUBSCRIPTION_TYPE !== undefined ||
    process.env.CLAUDE_CODE_RATE_LIMIT_TIER !== undefined ||
    process.env.CLAUDE_BG_AUTH_SNAPSHOT_PATH !== undefined
  // Variables that mark a background session, not passed on to subprocesses
  let hasSessionEnv = false
  if (feature('BG_SESSIONS')) {
    hasSessionEnv =
      process.env.CLAUDE_CODE_SESSION_KIND !== undefined ||
      process.env.CLAUDE_BG_SOURCE !== undefined ||
      process.env.CLAUDE_BG_ISOLATION !== undefined ||
      process.env.CLAUDE_BG_BACKEND !== undefined ||
      process.env.CLAUDE_CODE_SESSION_NAME !== undefined
  }
  const hasOtelEnv = Object.keys(process.env).some(k => k.startsWith('OTEL_'))

  if (
    !hasProxyEnv &&
    !hasToolchainEnv &&
    !scrub &&
    !hasSessionEnv &&
    !hasAuthEnv &&
    !hasOtelEnv &&
    !hasColorEnv
  ) {
    return process.env
  }
  const env = {
    ...process.env,
    ...settingsColorEnv,
    ...proxyEnv,
    ...toolchainEnv,
  }
  delete env.CLAUDE_CODE_OAUTH_TOKEN
  delete env.CLAUDE_CODE_SUBSCRIPTION_TYPE
  delete env.CLAUDE_CODE_RATE_LIMIT_TIER
  delete env.CLAUDE_BG_AUTH_SNAPSHOT_PATH
  if (feature('BG_SESSIONS')) {
    delete env.CLAUDE_CODE_SESSION_KIND
    delete env.CLAUDE_BG_SOURCE
    delete env.CLAUDE_BG_ISOLATION
    delete env.CLAUDE_BG_BACKEND
    delete env.CLAUDE_CODE_SESSION_NAME
    delete env.CLAUDE_CODE_RESUME_INTERRUPTED_TURN
  }
  for (const k of Object.keys(env)) {
    if (k.startsWith('OTEL_')) delete env[k]
  }
  if (!scrub) return env
  for (const k of GHA_SUBPROCESS_SCRUB) {
    delete env[k]
    // GitHub Actions auto-creates INPUT_<NAME> for `with:` inputs, duplicating
    // secrets like INPUT_ANTHROPIC_API_KEY. No-op for vars that aren't action inputs.
    delete env[`INPUT_${k}`]
  }
  return env
}

/**
 * Whether MCP stdio servers get only the SDK's allowlisted environment (plus
 * the upstream proxy vars) instead of the full subprocess environment. Same
 * resolution as shouldScrubSubprocessEnv, keyed on CLAUDE_CODE_MCP_ALLOWLIST_ENV.
 */
export function shouldUseMcpAllowlistEnv(): boolean {
  const value = process.env.CLAUDE_CODE_MCP_ALLOWLIST_ENV
  if (isEnvTruthy(value)) return true
  if (isEnvDefinedFalsy(value)) return false
  return process.env.CLAUDE_CODE_ENTRYPOINT === 'local-agent'
}

/**
 * Default filesystem restrictions for the scrub-mode sandbox, merged with the
 * user's sandbox settings by Shell.exec.
 */
export function scrubSandboxConfig(): {
  filesystem: { allowWrite: string[]; denyRead: string[]; denyWrite: string[] }
} {
  const home = latchedPaths?.home ?? homedir()
  const cwd = latchedPaths?.originalCwd ?? getOriginalCwd()
  const actionPath =
    latchedPaths?.GITHUB_ACTION_PATH ?? process.env.GITHUB_ACTION_PATH
  const runnerFileCommandsDir =
    latchedPaths?.runnerFileCommandsDir ??
    (process.env.GITHUB_ENV ? dirname(process.env.GITHUB_ENV) : undefined)
  const workspace = latchedPaths?.workspace ?? process.env.GITHUB_WORKSPACE
  const workspaceDenyWrite =
    workspace && posix.resolve(workspace) !== posix.resolve(cwd)
      ? [
          `${workspace}/.git/hooks`,
          `${workspace}/.git/config`,
          `${workspace}/.git/modules`,
          `${workspace}/.git/info/exclude`,
          `${workspace}/.gitmodules`,
          `${workspace}/.github`,
        ]
      : []
  return {
    filesystem: {
      allowWrite: SANDBOX_WRITABLE_ROOTS,
      denyRead: [
        '/run/docker.sock',
        '/run/containerd/containerd.sock',
        '/run/podman/podman.sock',
        '/run/buildkit/buildkitd.sock',
        '/run/dbus',
        '/run/user',
      ],
      denyWrite: [
        `${home}/.bash_profile`,
        `${home}/.bashrc`,
        `${home}/.bash_aliases`,
        `${home}/.bash_login`,
        `${home}/.bash_logout`,
        `${home}/.profile`,
        `${home}/.zshrc`,
        `${home}/.zprofile`,
        `${home}/.zshenv`,
        `${home}/.zlogin`,
        `${home}/.zlogout`,
        `${home}/.claude`,
        `${home}/.claude.json`,
        latchedPaths?.claudeConfigDir ?? process.env.CLAUDE_CONFIG_DIR,
        `${home}/.gitconfig`,
        `${home}/.config/git`,
        `${home}/.bunfig.toml`,
        `${cwd}/bunfig.toml`,
        `${cwd}/package.json`,
        ...DOTENV_FILES.map(name => `${cwd}/${name}`),
        `${home}/.npmrc`,
        `${cwd}/.npmrc`,
        `${home}/.yarnrc`,
        `${home}/.yarnrc.yml`,
        `${cwd}/.yarnrc`,
        `${cwd}/.yarnrc.yml`,
        `${home}/.config/pip`,
        `${home}/.pip`,
        `${cwd}/package-lock.json`,
        `${cwd}/yarn.lock`,
        `${cwd}/pnpm-lock.yaml`,
        `${cwd}/node_modules/.bin`,
        `${cwd}/.git/modules`,
        `${cwd}/scripts`,
        `${cwd}/.claude`,
        `${cwd}/.github`,
        `${home}/.local/bin`,
        `${home}/runners`,
        `${home}/actions-runner`,
        '/tmp/inline-comments-buffer.jsonl',
        ...(latchedPaths?.pathDirs ?? []),
        runnerFileCommandsDir,
        actionPath,
        actionPath && actionPath.includes('/_actions/')
          ? actionPath.slice(0, actionPath.indexOf('/_actions/') + 9)
          : undefined,
        latchedPaths?.GITHUB_EVENT_PATH ?? process.env.GITHUB_EVENT_PATH,
        `${home}/.config/gh`,
        `${home}/.netrc`,
        `${home}/.ssh`,
        `${cwd}/.git/hooks`,
        `${cwd}/.git/config`,
        `${cwd}/.gitmodules`,
        `${cwd}/.git/info/exclude`,
        ...workspaceDenyWrite,
      ].filter((path): path is string => !!path),
    },
  }
}
