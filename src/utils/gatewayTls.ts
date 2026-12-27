/**
 * TLS certificate fingerprint of a Cloud gateway, read through the configured
 * proxy when one applies.
 */

import { request as httpRequest } from 'http'
import { request as httpsRequest } from 'https'
import type { Socket } from 'net'
import type { Duplex } from 'stream'
import { connect as tlsConnect } from 'tls'
import { getCACertificates } from './caCerts.js'
import { errorMessage } from './errors.js'
import { getMTLSConfig } from './mtls.js'
import { getProxyUrl, shouldBypassProxy } from './proxy.js'
// Side-effect import; no visible usage.
import './secureStorage/index.js'

/**
 * SHA-256 fingerprint of the certificate the URL's server presents. A non-https
 * URL has none and gives 'http-loopback'.
 */
export async function fetchTlsFingerprint(
  url: string,
  timeoutMs = 10000,
): Promise<{ hostname: string; fingerprint: string }> {
  const parsed = new URL(url)
  const hostname = parsed.hostname
  if (parsed.protocol !== 'https:') {
    return { hostname, fingerprint: 'http-loopback' }
  }

  const port = parsed.port ? Number(parsed.port) : 443
  const ca = getCACertificates()
  const mtlsConfig = getMTLSConfig()
  const proxyUrl = getProxyUrl()
  const tunnel =
    proxyUrl && !shouldBypassProxy(url)
      ? await openProxyTunnel(proxyUrl, hostname, port, timeoutMs)
      : undefined

  return new Promise((resolve, reject) => {
    const connection = tlsConnect(
      {
        host: hostname,
        port,
        servername: hostname,
        socket: tunnel,
        timeout: timeoutMs,
        ...(ca && { ca }),
        ...mtlsConfig,
      },
      () => {
        try {
          const certificate = connection.getPeerCertificate()
          const fingerprint =
            typeof certificate?.fingerprint256 === 'string'
              ? certificate.fingerprint256.replaceAll(':', '').toLowerCase()
              : ''
          connection.destroy()
          if (!fingerprint) {
            reject(new Error('could not read TLS certificate fingerprint'))
          } else {
            resolve({ hostname, fingerprint })
          }
        } catch (error) {
          connection.destroy()
          reject(new Error(errorMessage(error)))
        }
      },
    )
    connection.setTimeout(timeoutMs)
    connection.once('error', error => reject(new Error(errorMessage(error))))
    connection.once('timeout', () => {
      connection.destroy()
      tunnel?.destroy()
      reject(new Error('TLS connection timed out'))
    })
  })
}

// CONNECT tunnel to hostname:port through an HTTP(S) proxy
function openProxyTunnel(
  proxyUrl: string,
  hostname: string,
  port: number,
  timeoutMs = 10000,
): Promise<Socket> {
  const proxy = new URL(proxyUrl)
  const isHttps = proxy.protocol === 'https:'
  const request = isHttps ? httpsRequest : httpRequest
  const headers: Record<string, string> = { Host: `${hostname}:${port}` }
  if (proxy.username) {
    const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`
    headers['Proxy-Authorization'] =
      'Basic ' + Buffer.from(credentials).toString('base64')
  }
  const ca = getCACertificates()

  return new Promise((resolve, reject) => {
    const connectRequest = request({
      host: proxy.hostname,
      port: proxy.port || (isHttps ? 443 : 80),
      method: 'CONNECT',
      path: `${hostname}:${port}`,
      timeout: timeoutMs,
      headers,
      ...(isHttps && { ...(ca && { ca }), ...getMTLSConfig() }),
    })
    connectRequest.once('connect', (response, socket: Duplex) => {
      if (response.statusCode !== 200) {
        socket.destroy()
        reject(new Error(`proxy CONNECT failed: ${response.statusCode}`))
      } else {
        resolve(socket as Socket)
      }
    })
    connectRequest.once('error', error =>
      reject(new Error(errorMessage(error))),
    )
    connectRequest.once('timeout', () => {
      connectRequest.destroy()
      reject(new Error('proxy CONNECT timed out'))
    })
    connectRequest.end()
  })
}
