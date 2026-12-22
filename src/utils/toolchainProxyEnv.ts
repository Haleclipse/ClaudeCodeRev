// Many build tools and the JVM take their proxy from variables or options of
// their own instead of HTTP(S)_PROXY. Derive those for subprocesses.

type ProxyEndpoint = {
  host: string
  port: string
  user: string
  pass: string
}

/** A value with whitespace or quotes cannot be passed in JAVA_TOOL_OPTIONS. */
const JAVA_OPTION_UNSAFE_PATTERN = /[ \t\n\v\f\r'"]/

/**
 * Returns the tool-specific proxy variables implied by the HTTP(S)_PROXY and
 * NO_PROXY settings in `env`. Variables already set in `env` are left alone.
 * Without an HTTPS proxy, the Java and gcloud settings for HTTPS use the HTTP
 * one.
 */
export function getToolchainProxyEnv(
  env: NodeJS.ProcessEnv,
): Record<string, string> {
  const httpProxy =
    env.HTTP_PROXY || env.http_proxy || env.CLAUDE_CODE_HTTP_PROXY
  const httpsProxy =
    env.HTTPS_PROXY || env.https_proxy || env.CLAUDE_CODE_HTTPS_PROXY
  const noProxy = env.NO_PROXY || env.no_proxy
  if (!httpProxy && !httpsProxy) return {}

  const httpEndpoint = parseProxyUrl(httpProxy)
  let httpsEndpoint = parseProxyUrl(httpsProxy)
  if (!httpsEndpoint.host) httpsEndpoint = httpEndpoint

  const derived: Record<string, string> = {}
  const setIfUnset = (key: string, value: string | undefined): void => {
    if (value && env[key] === undefined) derived[key] = value
  }
  setIfUnset('YARN_HTTP_PROXY', httpProxy)
  setIfUnset('YARN_HTTPS_PROXY', httpsProxy)
  setIfUnset('npm_config_proxy', httpProxy)
  setIfUnset('npm_config_https_proxy', httpsProxy)
  setIfUnset('npm_config_noproxy', noProxy)
  setIfUnset('GLOBAL_AGENT_HTTP_PROXY', httpProxy)
  setIfUnset('GLOBAL_AGENT_HTTPS_PROXY', httpsProxy)
  setIfUnset('GLOBAL_AGENT_NO_PROXY', noProxy)
  setIfUnset('ELECTRON_GET_USE_PROXY', '1')
  setIfUnset('DOCKER_HTTP_PROXY', httpProxy)
  setIfUnset('DOCKER_HTTPS_PROXY', httpsProxy)
  if (httpsEndpoint.host) {
    setIfUnset('CLOUDSDK_PROXY_TYPE', 'http')
    setIfUnset('CLOUDSDK_PROXY_ADDRESS', httpsEndpoint.host)
    setIfUnset('CLOUDSDK_PROXY_PORT', httpsEndpoint.port)
    setIfUnset('CLOUDSDK_PROXY_USERNAME', httpsEndpoint.user)
    setIfUnset('CLOUDSDK_PROXY_PASSWORD', httpsEndpoint.pass)
  }
  setIfUnset('FSSPEC_GCS', '{"session_kwargs": {"trust_env": true}}')
  if (httpsEndpoint.host) {
    const javaToolOptions = env.JAVA_TOOL_OPTIONS
    if (!javaToolOptions?.includes('-Dhttps.proxyHost=')) {
      const proxyOptions = buildJavaProxyOptions(
        httpEndpoint,
        httpsEndpoint,
        noProxy,
      )
      derived.JAVA_TOOL_OPTIONS = javaToolOptions
        ? `${javaToolOptions} ${proxyOptions}`
        : proxyOptions
    }
  }
  return derived
}

function parseProxyUrl(proxyUrl: string | undefined): ProxyEndpoint {
  if (!proxyUrl) return { host: '', port: '', user: '', pass: '' }
  try {
    const url = new URL(proxyUrl)
    if (!url.hostname) return { host: '', port: '', user: '', pass: '' }
    return {
      // IPv6 literals come back in brackets.
      host:
        url.hostname.startsWith('[') && url.hostname.endsWith(']')
          ? url.hostname.slice(1, -1)
          : url.hostname,
      port: url.port || (url.protocol === 'https:' ? '443' : '80'),
      user: decodeURIComponent(url.username),
      pass: decodeURIComponent(url.password),
    }
  } catch {
    return { host: '', port: '', user: '', pass: '' }
  }
}

function buildJavaProxyOptions(
  http: ProxyEndpoint,
  https: ProxyEndpoint,
  noProxy: string | undefined,
): string {
  const options: string[] = []
  const add = (property: string, value: string): void => {
    if (value && !JAVA_OPTION_UNSAFE_PATTERN.test(value)) {
      options.push(`-D${property}=${value}`)
    }
  }
  add('http.proxyHost', http.host)
  add('http.proxyPort', http.port)
  add('https.proxyHost', https.host)
  add('https.proxyPort', https.port)
  add('http.proxyUser', http.user)
  add('http.proxyPassword', http.pass)
  add('https.proxyUser', https.user)
  add('https.proxyPassword', https.pass)
  if (noProxy) add('http.nonProxyHosts', toJavaNonProxyHosts(noProxy))
  // The JDK refuses Basic proxy authentication unless these are emptied.
  options.push('-Djdk.http.auth.tunneling.disabledSchemes=')
  options.push('-Djdk.http.auth.proxying.disabledSchemes=')
  return options.join(' ')
}

/** NO_PROXY's comma list as http.nonProxyHosts: `.x` becomes `*.x`. */
function toJavaNonProxyHosts(noProxy: string): string {
  return noProxy
    .split(',')
    .map(host => host.trim())
    .filter(Boolean)
    .map(host => (host.startsWith('.') ? `*${host}` : host))
    .join('|')
}
