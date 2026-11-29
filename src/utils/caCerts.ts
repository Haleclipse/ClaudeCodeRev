import memoize from 'lodash-es/memoize.js'
import { uniq } from './array.js'
import { logForDebugging } from './debug.js'
import { hasNodeOption } from './envUtils.js'
import { getFsImplementation } from './fsOperations.js'

type CACertStore = 'bundled' | 'system'

const DEFAULT_CA_CERT_STORES: CACertStore[] = ['bundled', 'system']

/**
 * Resolve which certificate stores to load.
 *
 * - CLAUDE_CODE_CERT_STORE (comma-separated "bundled" / "system") wins;
 *   unrecognized entries are ignored with a warning, and an empty result
 *   falls back to the default.
 * - Otherwise --use-system-ca / --use-openssl-ca select ["system"].
 * - Otherwise the default ["bundled", "system"].
 */
function resolveCACertStores(): CACertStore[] {
  const configured = process.env.CLAUDE_CODE_CERT_STORE
  if (configured) {
    const stores: CACertStore[] = []
    for (const part of configured.split(',')) {
      const store = part.trim().toLowerCase()
      if (store === 'bundled' || store === 'system') {
        if (!stores.includes(store)) stores.push(store)
      } else if (store) {
        logForDebugging(
          `CA certs: unrecognized CLAUDE_CODE_CERT_STORE source '${store}', ignoring`,
          { level: 'warn' },
        )
      }
    }
    return stores.length > 0 ? stores : DEFAULT_CA_CERT_STORES
  }
  if (hasNodeOption('--use-system-ca') || hasNodeOption('--use-openssl-ca')) {
    return ['system']
  }
  return DEFAULT_CA_CERT_STORES
}

/**
 * Load CA certificates for TLS connections.
 *
 * Since setting `ca` on an HTTPS agent replaces the default certificate store,
 * we must always include base CAs (either system or bundled Mozilla) when returning.
 *
 * Returns undefined when no custom CA configuration is needed, allowing the
 * runtime's default certificate handling to apply.
 *
 * Behavior (stores come from resolveCACertStores):
 * - Node.js runtime with neither NODE_EXTRA_CA_CERTS nor CLAUDE_CODE_CERT_STORE set: undefined (runtime defaults)
 * - Only "system" selected and the system CA API is unavailable: undefined (deferred to runtime)
 * - "bundled": bundled Mozilla CAs
 * - "system": system CAs; when the system store is empty, unavailable or fails
 *   and "bundled" is not selected, bundled Mozilla CAs instead
 * - NODE_EXTRA_CA_CERTS: extra cert file contents appended; the result is deduplicated
 *
 * Memoized for performance. Call clearCACertsCache() to invalidate after
 * environment variable changes (e.g., after trust dialog applies settings.json).
 *
 * Reads ONLY environment variables (`NODE_EXTRA_CA_CERTS`,
 * `CLAUDE_CODE_CERT_STORE`). `caCertsConfig.ts` populates NODE_EXTRA_CA_CERTS
 * from settings.json at CLI init; this module stays config-free
 * so `proxy.ts`/`mtls.ts` don't transitively pull in the command registry.
 */
export const getCACertificates = memoize((): string[] | undefined => {
  const stores = resolveCACertStores()
  const extraCertsPath = process.env.NODE_EXTRA_CA_CERTS
  const useBundled = stores.includes('bundled')
  const useSystem = stores.includes('system')

  logForDebugging(
    `CA certs: stores=${stores.join(',')}, extraCertsPath=${extraCertsPath}`,
  )

  // Under Node.js with neither set, return undefined (use runtime defaults, no override)
  if (
    typeof Bun === 'undefined' &&
    !extraCertsPath &&
    !process.env.CLAUDE_CODE_CERT_STORE
  ) {
    return undefined
  }

  // Deferred load: Bun's node:tls module eagerly materializes ~150 Mozilla
  // root certificates (~750KB heap) on import, even if tls.rootCertificates
  // is never accessed.
  /* eslint-disable @typescript-eslint/no-require-imports */
  const tls = require('tls') as typeof import('tls')
  /* eslint-enable @typescript-eslint/no-require-imports */

  // System CA store (Bun API)
  const getCACerts = (
    tls as typeof tls & { getCACertificates?: (type: string) => string[] }
  ).getCACertificates

  if (!useBundled && useSystem && !getCACerts) {
    // Where getCACertificates doesn't exist, let the runtime handle the
    // system store natively.
    logForDebugging(
      'CA certs: stores=system but system CA API unavailable, deferring to runtime',
    )
    return undefined
  }

  const certs: string[] = []

  if (useBundled) {
    certs.push(...tls.rootCertificates)
    logForDebugging(
      `CA certs: Loaded ${tls.rootCertificates.length} bundled root certificates`,
    )
  }

  if (useSystem) {
    try {
      const systemCAs = getCACerts?.('system')
      if (systemCAs && systemCAs.length > 0) {
        certs.push(...systemCAs)
        logForDebugging(
          `CA certs: Loaded ${systemCAs.length} system CA certificates`,
        )
      } else {
        logForDebugging(
          `CA certs: system store ${getCACerts ? 'returned empty' : 'unavailable'}`,
        )
        // Fall back to bundled root certs
        if (!useBundled) certs.push(...tls.rootCertificates)
      }
    } catch (error) {
      logForDebugging(
        `CA certs: Failed to load system CA certificates: ${error}`,
        { level: 'error' },
      )
      if (!useBundled) certs.push(...tls.rootCertificates)
    }
  }

  // Append extra certs from file
  if (extraCertsPath) {
    try {
      const extraCert = getFsImplementation().readFileSync(extraCertsPath, {
        encoding: 'utf8',
      })
      certs.push(extraCert)
      logForDebugging(
        `CA certs: Appended extra certificates from NODE_EXTRA_CA_CERTS (${extraCertsPath})`,
      )
    } catch (error) {
      logForDebugging(
        `CA certs: Failed to read NODE_EXTRA_CA_CERTS file (${extraCertsPath}): ${error}`,
        { level: 'error' },
      )
    }
  }

  return certs.length > 0 ? uniq(certs) : undefined
})

/**
 * Clear the CA certificates cache.
 * Call this when environment variables that affect CA certs may have changed
 * (e.g., NODE_EXTRA_CA_CERTS, NODE_OPTIONS).
 */
export function clearCACertsCache(): void {
  getCACertificates.cache?.clear?.()
  logForDebugging('Cleared CA certificates cache')
}
