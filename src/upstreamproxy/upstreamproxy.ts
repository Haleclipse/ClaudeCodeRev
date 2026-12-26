/**
 * CCR egress gateway — container-side wiring.
 *
 * When running inside a CCR session container with the egress gateway
 * configured, this module:
 *   1. Reads the session token from /run/ccr/session_token.
 *      AGENT_PROXY_URL / AGENT_PROXY_AUTH_TOKEN override the gateway base URL
 *      and token; both are removed from the environment once read
 *   2. Sets prctl(PR_SET_DUMPABLE, 0) to block same-UID ptrace of the heap
 *   3. Downloads the CA cert from the first gateway path prefix that serves it
 *      and concatenates it with the system bundle so curl/gh/python trust the
 *      MITM proxy
 *   4. Starts a local CONNECT→WebSocket relay (see relay.ts)
 *   5. Unlinks the token file (token stays heap-only; file is gone before
 *      the agent loop can see it, but only after the relay is confirmed up
 *      so a supervisor restart can retry)
 *   6. Exposes HTTPS_PROXY / SSL_CERT_FILE env vars for all agent subprocesses
 *
 * Every step fails open: any error logs a warning and disables the proxy.
 * A broken proxy setup must never break an otherwise-working session.
 *
 * Design doc: api-go/ccr/docs/plans/CCR_AUTH_DESIGN.md § "Week-1 pilot scope".
 */

import { mkdir, readFile, unlink, writeFile } from 'fs/promises'
import { homedir } from 'os'
import { join } from 'path'
import {
  logFeatureBad,
  logFeatureOk,
} from '../services/analytics/featureHealth.js'
import { registerCleanup } from '../utils/cleanupRegistry.js'
import { logForDebugging } from '../utils/debug.js'
import { isEnvTruthy } from '../utils/envUtils.js'
import { getErrnoCode, isENOENT } from '../utils/errors.js'
import { getSessionIngressAuthToken } from '../utils/sessionIngressAuth.js'
import { startUpstreamProxyRelay } from './relay.js'

export const SESSION_TOKEN_PATH = '/run/ccr/session_token'
const SYSTEM_CA_BUNDLE = '/etc/ssl/certs/ca-certificates.crt'

// Hosts the proxy must NOT intercept: loopback, the IMDS range, and the
// package registries that CCR containers already reach directly. GitHub goes
// through the proxy, which injects the real credentials. Mirrors
// airlock/scripts/sandbox-shell-ccr.sh.
const NO_PROXY_HOSTS = [
  'localhost',
  '127.0.0.1',
  '::1',
  '169.254.0.0/16',
  // Anthropic API: no upstream route will ever match, and the MITM breaks
  // non-Bun runtimes (Python httpx/certifi doesn't trust the forged CA).
  // Three forms because NO_PROXY parsing differs across runtimes:
  //   *.anthropic.com  — Bun, curl, Go (glob match)
  //   .anthropic.com   — Python urllib/httpx (suffix match, strips leading dot)
  //   anthropic.com    — apex domain fallback
  'anthropic.com',
  '.anthropic.com',
  '*.anthropic.com',
  'registry.npmjs.org',
  'jsr.io',
  'npm.jsr.io',
  'pypi.org',
  'files.pythonhosted.org',
  'index.crates.io',
  'proxy.golang.org',
]
// The RFC1918 ranges are bypassed as well, except behind an AGENT_PROXY_URL
// gateway
const NO_PROXY_LIST = [
  ...NO_PROXY_HOSTS,
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
].join(',')
const NO_PROXY_LIST_WITHOUT_PRIVATE = NO_PROXY_HOSTS.join(',')

type UpstreamProxyState = {
  enabled: boolean
  port?: number
  caBundlePath?: string
  noProxy: string
}

let state: UpstreamProxyState = { enabled: false, noProxy: NO_PROXY_LIST }

/**
 * Initialize the egress gateway. Called once from init.ts. Safe to call when the
 * feature is off or the token file is absent — returns {enabled: false}.
 *
 * Overridable paths are for tests; production uses the defaults.
 */
export async function initEgressGateway(opts?: {
  tokenPath?: string
  systemCaPath?: string
  caBundlePath?: string
  ccrBaseUrl?: string
  awsConfigPath?: string
}): Promise<UpstreamProxyState> {
  // Taken out of the environment first, so subprocesses never inherit them
  const agentProxyUrl = process.env.AGENT_PROXY_URL
  const agentProxyToken = process.env.AGENT_PROXY_AUTH_TOKEN
  delete process.env.AGENT_PROXY_URL
  delete process.env.AGENT_PROXY_AUTH_TOKEN
  if (!isEnvTruthy(process.env.CLAUDE_CODE_REMOTE)) {
    return state
  }
  // CCR evaluates ccr_upstream_proxy_enabled server-side (where GrowthBook is
  // warm) and injects this env var via StartupContext.EnvironmentVariables.
  // Every CCR session is a fresh container with no GB cache, so a client-side
  // GB check here always returned the default (false).
  // CCR_EGRESS_GATEWAY_ENABLED turns it on as well.
  if (
    !isEnvTruthy(process.env.CCR_EGRESS_GATEWAY_ENABLED) &&
    !isEnvTruthy(process.env.CCR_UPSTREAM_PROXY_ENABLED)
  ) {
    return state
  }

  const sessionId = process.env.CLAUDE_CODE_REMOTE_SESSION_ID
  if (!sessionId) {
    logForDebugging(
      '[egress-gateway] CLAUDE_CODE_REMOTE_SESSION_ID unset; proxy disabled',
      { level: 'warn' },
    )
    logFeatureBad('egress_gateway_init', 'egress_gateway_init_no_session_id')
    return state
  }

  const tokenPath = opts?.tokenPath ?? SESSION_TOKEN_PATH
  const tokenRead = await readToken(tokenPath)
  const tokenFileExisted = tokenRead.existed
  let token = tokenRead.token
  // No token file: fall back to the session ingress auth token
  if (!token) token = getSessionIngressAuthToken()
  if (!token && !agentProxyToken) {
    logForDebugging('[egress-gateway] no session token; proxy disabled')
    logFeatureBad('egress_gateway_init', 'egress_gateway_init_no_token')
    return state
  }
  logForDebugging(
    `[egress-gateway] token via ${tokenFileExisted ? tokenPath : 'sessionIngressAuth'}`,
  )

  setNonDumpable()

  // CCR injects ANTHROPIC_BASE_URL via StartupContext (sessionExecutor.ts /
  // sessionHandler.ts). getOauthConfig() is wrong here: it keys off
  // USER_TYPE + USE_{LOCAL,STAGING}_OAUTH, none of which the container sets,
  // so it always returned the prod URL and the CA fetch 404'd.
  const baseUrl =
    agentProxyUrl ??
    opts?.ccrBaseUrl ??
    process.env.ANTHROPIC_BASE_URL ??
    'https://api.anthropic.com'
  const caBundlePath =
    opts?.caBundlePath ?? join(homedir(), '.ccr', 'ca-bundle.crt')

  const ca = await downloadCaBundle(
    baseUrl,
    opts?.systemCaPath ?? SYSTEM_CA_BUNDLE,
    caBundlePath,
  )
  if (!ca.ok) return state

  await ensureAwsConfigForProxy(
    opts?.awsConfigPath ?? join(homedir(), '.aws', 'config'),
  )

  try {
    const wsUrl = baseUrl.replace(/^http/, 'ws') + ca.gatewayBase + '/ws'
    const relay = await startUpstreamProxyRelay({
      wsUrl,
      sessionId,
      token: agentProxyToken ?? token ?? '',
    })
    registerCleanup(async () => relay.stop())
    state = {
      enabled: true,
      port: relay.port,
      caBundlePath,
      noProxy: agentProxyUrl ? NO_PROXY_LIST_WITHOUT_PRIVATE : NO_PROXY_LIST,
    }
    logForDebugging(`[egress-gateway] enabled on 127.0.0.1:${relay.port}`)
    logFeatureOk('egress_gateway_init')
    // Only unlink after the listener is up: if CA download or listen()
    // fails, a supervisor restart can retry with the token still on disk.
    // Only the token file is removed; an ingress-auth token is left alone.
    if (tokenFileExisted) {
      await unlink(tokenPath).catch(() => {
        logForDebugging('[egress-gateway] token file unlink failed', {
          level: 'warn',
        })
      })
    }
  } catch (err) {
    logForDebugging(
      `[egress-gateway] relay start failed: ${err instanceof Error ? err.message : String(err)}; proxy disabled`,
      { level: 'warn' },
    )
    logFeatureBad(
      'egress_gateway_init',
      'egress_gateway_init_relay_start_failed',
    )
  }

  return state
}

/**
 * Env vars to merge into every agent subprocess. Empty when the proxy is
 * disabled. Called from subprocessEnv() so Bash/MCP/LSP/hooks all inherit
 * the same recipe.
 */
export function getEgressGatewayEnv(): Record<string, string> {
  if (!state.enabled || !state.port || !state.caBundlePath) {
    // Child CLI processes can't re-initialize the relay (token file was
    // unlinked by the parent), but the parent's relay is still running and
    // reachable at 127.0.0.1:<port>. If we inherited proxy vars from the
    // parent (HTTPS_PROXY + SSL_CERT_FILE both set), pass them through so
    // our subprocesses also route through the parent's relay.
    if (process.env.HTTPS_PROXY && process.env.SSL_CERT_FILE) {
      const inherited: Record<string, string> = {}
      for (const key of [
        'HTTPS_PROXY',
        'https_proxy',
        'NO_PROXY',
        'no_proxy',
        'SSL_CERT_FILE',
        'NODE_EXTRA_CA_CERTS',
        'REQUESTS_CA_BUNDLE',
        'CURL_CA_BUNDLE',
        'AWS_ACCESS_KEY_ID',
        'AWS_SECRET_ACCESS_KEY',
        'GH_TOKEN',
        'GITHUB_TOKEN',
        'CLOUDSDK_AUTH_ACCESS_TOKEN',
        'CLOUDSDK_CORE_CUSTOM_CA_CERTS_FILE',
        'HTTPLIB2_CA_CERTS',
      ]) {
        if (process.env[key]) inherited[key] = process.env[key]
      }
      return inherited
    }
    return {}
  }
  const proxyUrl = `http://127.0.0.1:${state.port}`
  // HTTPS only: the relay handles CONNECT and nothing else. Plain HTTP has
  // no credentials to inject, so routing it through the relay would just
  // break the request with a 405.
  return {
    HTTPS_PROXY: proxyUrl,
    https_proxy: proxyUrl,
    NO_PROXY: state.noProxy,
    no_proxy: state.noProxy,
    SSL_CERT_FILE: state.caBundlePath,
    NODE_EXTRA_CA_CERTS: state.caBundlePath,
    REQUESTS_CA_BUNDLE: state.caBundlePath,
    CURL_CA_BUNDLE: state.caBundlePath,
    // Placeholder credentials so AWS SDKs/CLIs (and gh / GitHub tooling, and
    // gcloud) sign and send requests at all; the upstream proxy swaps in the
    // real credentials.
    AWS_ACCESS_KEY_ID: 'proxy-injected',
    AWS_SECRET_ACCESS_KEY: 'proxy-injected',
    GH_TOKEN: 'proxy-injected',
    GITHUB_TOKEN: 'proxy-injected',
    CLOUDSDK_AUTH_ACCESS_TOKEN: 'proxy-injected',
    CLOUDSDK_CORE_CUSTOM_CA_CERTS_FILE: state.caBundlePath,
    HTTPLIB2_CA_CERTS: state.caBundlePath,
  }
}

/** Test-only: reset module state between test cases. */
export function resetEgressGatewayForTests(): void {
  state = { enabled: false, noProxy: NO_PROXY_LIST }
}

async function readToken(
  path: string,
): Promise<{ existed: boolean; token: string | null }> {
  try {
    const raw = await readFile(path, 'utf8')
    return { existed: true, token: raw.trim() || null }
  } catch (err) {
    if (isENOENT(err)) return { existed: false, token: null }
    logForDebugging(
      `[egress-gateway] token read failed: ${err instanceof Error ? err.message : String(err)}`,
      { level: 'warn' },
    )
    return { existed: false, token: null }
  }
}

/**
 * prctl(PR_SET_DUMPABLE, 0) via libc FFI. Blocks same-UID ptrace of this
 * process, so a prompt-injected `gdb -p $PPID` can't scrape the token from
 * the heap. Linux-only; silently no-ops elsewhere.
 */
function setNonDumpable(): void {
  if (process.platform !== 'linux' || typeof Bun === 'undefined') return
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const ffi = require('bun:ffi') as typeof import('bun:ffi')
    const lib = ffi.dlopen('libc.so.6', {
      prctl: {
        args: ['int', 'u64', 'u64', 'u64', 'u64'],
        returns: 'int',
      },
    } as const)
    const PR_SET_DUMPABLE = 4
    const rc = lib.symbols.prctl(PR_SET_DUMPABLE, 0n, 0n, 0n, 0n)
    if (rc !== 0) {
      logForDebugging(
        '[upstreamproxy] prctl(PR_SET_DUMPABLE,0) returned nonzero',
        {
          level: 'warn',
        },
      )
    }
  } catch (err) {
    logForDebugging(
      `[upstreamproxy] prctl unavailable: ${err instanceof Error ? err.message : String(err)}`,
      { level: 'warn' },
    )
  }
}

// Gateway path prefixes on the CCR base URL, tried in order. The one that
// serves the CA certificate also carries the relay's WebSocket.
const GATEWAY_PATH_PREFIXES = [
  '/v1/code/egress/gateway',
  '/v1/code/upstreamproxy',
]

async function downloadCaBundle(
  baseUrl: string,
  systemCaPath: string,
  outPath: string,
): Promise<{ ok: true; gatewayBase: string } | { ok: false }> {
  // Bun has no default fetch timeout — a hung endpoint would block CLI
  // startup forever. 5s is generous for a small PEM; the prefixes share it.
  const signal = AbortSignal.timeout(5000)
  for (const gatewayBase of GATEWAY_PATH_PREFIXES) {
    try {
      // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
      const resp = await fetch(`${baseUrl}${gatewayBase}/ca-cert`, { signal })
      if (resp.status === 404 || resp.status >= 500) continue
      if (!resp.ok) {
        logForDebugging(
          `[egress-gateway] ca-cert fetch ${resp.status}; proxy disabled`,
          { level: 'warn' },
        )
        logFeatureBad(
          'egress_gateway_init',
          'egress_gateway_init_ca_http_error',
        )
        return { ok: false }
      }
      const ccrCa = await resp.text()
      const systemCa = await readFile(systemCaPath, 'utf8').catch(() => '')
      await mkdir(join(outPath, '..'), { recursive: true })
      await writeFile(outPath, systemCa + '\n' + ccrCa, 'utf8')
      return { ok: true, gatewayBase }
    } catch (err) {
      logForDebugging(
        `[egress-gateway] ca-cert ${gatewayBase} failed: ${err instanceof Error ? err.message : String(err)}`,
        { level: 'warn' },
      )
    }
  }
  logForDebugging('[egress-gateway] ca-cert fetch exhausted; proxy disabled', {
    level: 'warn',
  })
  logFeatureBad('egress_gateway_init', 'egress_gateway_init_ca_exhausted')
  return { ok: false }
}

/**
 * Write a minimal ~/.aws/config on first use. The proxy re-signs S3
 * requests, so the payload must not be signed with the placeholder key
 * (payload_signing_enabled = false). Never overwrites an existing config.
 */
async function ensureAwsConfigForProxy(configPath: string): Promise<void> {
  try {
    await mkdir(join(configPath, '..'), { recursive: true, mode: 0o700 })
    await writeFile(
      configPath,
      '[default]\ns3 =\n  payload_signing_enabled = false\n',
      { flag: 'wx', mode: 0o600 },
    )
  } catch (err) {
    if (getErrnoCode(err) === 'EEXIST') return
    logForDebugging(
      `[egress-gateway] aws config write failed: ${err instanceof Error ? err.message : String(err)}`,
      { level: 'warn' },
    )
  }
}
