/**
 * axios for servers Anthropic does not operate. A URL or base URL on a domain
 * Anthropic operates throws; those requests go through firstPartyApi.
 */

import axios, { type AxiosRequestConfig } from 'axios'
import { isAnthropicOperatedUrl } from './anthropicHosts.js'

export { isAxiosError } from 'axios'

function assertExternalUrl(
  url: string,
  config: AxiosRequestConfig | undefined,
): void {
  for (const target of [url, config?.baseURL]) {
    if (target && isAnthropicOperatedUrl(target)) {
      throw new Error(
        `externalHttp: ${target} is Anthropic-operated. Use firstPartyApi from ` +
          'src/services/http/firstParty — it enforces the 3P data-residency gate.',
      )
    }
  }
}

export const externalHttp = {
  get<T = unknown>(url: string, config?: AxiosRequestConfig) {
    assertExternalUrl(url, config)
    return axios.get<T>(url, config)
  },
  post<T = unknown>(
    url: string,
    data?: unknown,
    config?: AxiosRequestConfig,
  ) {
    assertExternalUrl(url, config)
    return axios.post<T>(url, data, config)
  },
  put<T = unknown>(url: string, data?: unknown, config?: AxiosRequestConfig) {
    assertExternalUrl(url, config)
    return axios.put<T>(url, data, config)
  },
  patch<T = unknown>(
    url: string,
    data?: unknown,
    config?: AxiosRequestConfig,
  ) {
    assertExternalUrl(url, config)
    return axios.patch<T>(url, data, config)
  },
  delete<T = unknown>(url: string, config?: AxiosRequestConfig) {
    assertExternalUrl(url, config)
    return axios.delete<T>(url, config)
  },
}
