import type { GoogleAuth } from 'google-auth-library'
import { getProxyUrl, shouldBypassProxy } from '../proxy.js'

export type VertexAuthConfig =
  | { kind: 'skip' }
  | { kind: 'default' }
  | { kind: 'keyFile'; path: string }

const VERTEX_AUTH_SCOPES = ['https://www.googleapis.com/auth/cloud-platform']

export async function buildVertexGoogleAuth(
  auth: VertexAuthConfig,
  projectId?: string,
): Promise<GoogleAuth> {
  if (auth.kind === 'skip')
    // Mock GoogleAuth for testing/proxy scenarios
    return {
      getClient: () => ({
        getRequestHeaders: async () => new Headers(),
      }),
    } as unknown as GoogleAuth
  const { GoogleAuth } = await import('google-auth-library')
  return new GoogleAuth({
    scopes: VERTEX_AUTH_SCOPES,
    ...(auth.kind === 'keyFile' && { keyFilename: auth.path }),
    ...(projectId && { projectId }),
    clientOptions: {
      transporterOptions: { fetchImplementation: vertexAuthFetch },
    },
  })
}

/** The request init gaxios passes, with the https agent it was given */
type AgentRequestInit = RequestInit & {
  agent?: {
    options?: {
      cert?: string | Buffer
      key?: string | Buffer
      ca?: string | Buffer
    }
  }
}

/**
 * fetch for google-auth-library's transport. `fetch` takes no https agent, so
 * the client certificate and key of an agent (X.509 workload identity
 * federation) are passed on as TLS options.
 */
export async function vertexAuthFetch(
  url: string | URL | Request,
  init?: AgentRequestInit,
): Promise<Response> {
  const agentOptions = init?.agent?.options
  if (!agentOptions?.cert && !agentOptions?.key) return fetch(url, init)
  const tls = {
    cert: agentOptions.cert,
    key: agentOptions.key,
    ...(agentOptions.ca && { ca: agentOptions.ca }),
  }
  if (typeof Bun !== 'undefined') {
    return fetch(url, { ...init, tls } as RequestInit)
  }
  const undici = await import('undici')
  const proxyUrl = getProxyUrl()
  const dispatcher =
    proxyUrl && !shouldBypassProxy(String(url))
      ? new undici.ProxyAgent({ uri: proxyUrl, requestTls: tls })
      : new undici.Agent({ connect: tls })
  return fetch(url, { ...init, dispatcher } as RequestInit)
}
