/**
 * Usage credit and prepaid credit endpoints of the claude.ai organization,
 * used by the /usage-credits dialog. Each request has a mock branch.
 */

import { logForDebugging } from '../../utils/debug.js'
import { errorMessage, isExpectedNetworkError } from '../../utils/errors.js'
import { logError } from '../../utils/log.js'
import { sleep } from '../../utils/sleep.js'
import {
  logFeatureBad,
  logFeatureOk,
  logFeatureSad,
  withFeatureHealth,
} from '../analytics/featureHealth.js'
import { isAxiosError } from '../http/externalHttp.js'
import { firstPartyApi } from '../http/firstParty.js'
import { getMockExtraUsage } from '../mockRateLimits.js'

export type PaymentMethod = {
  type: string
  brand?: string | null
  last4?: string | null
}

export type AutoReloadSettings = {
  enabled: boolean
  threshold_in_minor_units?: number | null
  reload_to_in_minor_units?: number | null
}

export type PrepaidBalance = {
  amount: number
  currency?: string
  auto_reload_settings?: AutoReloadSettings | null
}

export type PrepaidBundle = {
  id: string
  credit_minor_units: number
  price_minor_units: number
  discount_minor_units: number
  local_credit_minor_units: number
  local_price_minor_units: number
}

export type PrepaidBundles = {
  bundles?: PrepaidBundle[]
  bundle_paid_this_month_minor_units: number
  bundle_monthly_cap_minor_units: number | null
  purchases_reset_at: string
  currency?: string
  stripe_product_id?: string
}

export type PurchaseInput =
  | { kind: 'bundle'; bundle: PrepaidBundle }
  | { kind: 'custom'; amountCents: number }

export type PurchaseResult = {
  payment_status: string
  purchase_id?: string
  payment_intent_client_secret?: string
}

export type PurchaseStatus = {
  purchase_id: string
  status: string
  stripe_payment_intent_client_secret: string | null
}

export type TaxPreview = {
  tax_minor_units: number
  tax_rate_pct: number
  tax_label: string | null
}

// Failures that only go to the debug log: ones with a message for the user, ones
// that are not HTTP errors, and expected network errors
const isExpectedFailure = (error: unknown): boolean =>
  isExpectedNetworkError(
    error,
    e => getUserFacingErrorMessage(e) !== null || !isAxiosError(e),
  )

// Monthly spend limit set when extra usage is turned on, in cents
const DEFAULT_SPEND_LIMIT_CENTS = 2000
// Presets offered when the server lists no bundles. They have no id, so buying
// one of them buys that amount as a custom purchase
export const FALLBACK_BUNDLES: PrepaidBundle[] = [2500, 5000, 7500, 15000].map(
  amount => ({
    id: '',
    credit_minor_units: amount,
    price_minor_units: amount,
    discount_minor_units: 0,
    local_credit_minor_units: amount,
    local_price_minor_units: amount,
  }),
)

// Bundle presets served while mocking: [amount in cents, discount percent]
const MOCK_BUNDLES = {
  default: buildMockBundles([
    [2500, 0],
    [5000, 0],
    [7500, 0],
    [15000, 0],
  ]),
  discounted: buildMockBundles([
    [5000, 10],
    [25000, 20],
    [100000, 30],
  ]),
}

/** The API's own message when it marks the error as fit for users. */
export function getUserFacingErrorMessage(error: unknown): string | null {
  if (!isAxiosError(error)) return null
  const data = error.response?.data
  const apiError = data?.error
  if (apiError?.details?.error_visibility !== 'user_facing') return null
  return apiError.message ?? null
}

export async function enableExtraUsage(): Promise<boolean> {
  const mock = getMockExtraUsage()
  if (mock) {
    mock.isEnabled = true
    await sleep(300)
    logFeatureOk('api_overage_enable')
    return true
  }
  try {
    const billing = await firstPartyApi.post(
      '/api/oauth/organizations/:orgUUID/setup_overage_billing',
      { org_monthly_spend_limit: DEFAULT_SPEND_LIMIT_CENTS },
      { auth: 'teleport-org', timeout: 30000 },
    )
    if (!billing.ok) {
      throw new Error(`setup_overage_billing unavailable: ${billing.reason}`)
    }
    const limit = await firstPartyApi.put(
      '/api/oauth/organizations/:orgUUID/overage_spend_limit',
      { is_enabled: true },
      { auth: 'teleport-org' },
    )
    if (!limit.ok) {
      throw new Error(`overage_spend_limit unavailable: ${limit.reason}`)
    }
    logFeatureOk('api_overage_enable')
    return true
  } catch (error) {
    if (isExpectedFailure(error)) {
      logForDebugging(`overage setup failed: ${errorMessage(error)}`, { level: 'error' })
    } else {
      logError(error)
    }
    logFeatureBad('api_overage_enable', 'request_failed')
    return false
  }
}

/**
 * Sets the monthly spend limit; null means unlimited. The result carries the
 * time the org stays disabled until and the credits used this month, as the
 * server reports them.
 */
export async function updateSpendLimit(
  limitCents: number | null,
  currency: string,
): Promise<{
  ok: boolean
  disabledUntil: string | null
  usedCredits: number | null
}> {
  const mock = getMockExtraUsage()
  if (mock) {
    mock.spendLimitCents = limitCents
    await sleep(300)
    logFeatureOk('api_spend_limit_update')
    return { ok: true, disabledUntil: null, usedCredits: mock.usedCents ?? 0 }
  }
  try {
    const result = await firstPartyApi.put<{
      disabled_until?: string | null
      used_credits?: number | null
    }>(
      '/api/oauth/organizations/:orgUUID/overage_spend_limit',
      { is_enabled: true, monthly_credit_limit: limitCents, currency },
      { auth: 'teleport-org' },
    )
    if (!result.ok) {
      throw new Error(`overage_spend_limit unavailable: ${result.reason}`)
    }
    logFeatureOk('api_spend_limit_update')
    return {
      ok: true,
      disabledUntil: result.data?.disabled_until ?? null,
      usedCredits: result.data?.used_credits ?? null,
    }
  } catch (error) {
    if (isExpectedFailure(error)) {
      logForDebugging(`updateSpendLimit failed: ${errorMessage(error)}`, { level: 'error' })
    } else {
      logError(error)
    }
    logFeatureBad('api_spend_limit_update', 'request_failed')
    return { ok: false, disabledUntil: null, usedCredits: null }
  }
}

export async function updateAutoReload(
  enabled: boolean,
  thresholdCents: number | undefined,
  reloadToCents: number | undefined,
  currency: string,
): Promise<boolean> {
  const mock = getMockExtraUsage()
  if (mock) {
    mock.autoReload = enabled
    await sleep(300)
    logFeatureOk('api_auto_reload_update')
    return true
  }
  try {
    const result = await firstPartyApi.put(
      '/api/oauth/organizations/:orgUUID/contracts/auto_reload_settings',
      {
        enabled,
        ...(thresholdCents !== undefined && {
          threshold_in_minor_units: thresholdCents,
        }),
        ...(reloadToCents !== undefined && {
          reload_to_in_minor_units: reloadToCents,
        }),
        currency,
      },
      { auth: 'teleport-org', timeout: 30000 },
    )
    if (!result.ok) {
      throw new Error(`auto_reload_settings unavailable: ${result.reason}`)
    }
    logFeatureOk('api_auto_reload_update')
    return true
  } catch (error) {
    if (isExpectedFailure(error)) {
      logForDebugging(`auto_reload_settings update failed: ${errorMessage(error)}`, { level: 'error' })
    } else {
      logError(error)
    }
    logFeatureBad('api_auto_reload_update', 'request_failed')
    return false
  }
}

export async function fetchPrepaidBalance(): Promise<PrepaidBalance | null> {
  const mock = getMockExtraUsage()
  if (mock) {
    logFeatureOk('api_prepaid_balance_fetch')
    return {
      amount: mock.balanceCents,
      currency: mock.currency,
      auto_reload_settings: { enabled: mock.autoReload },
    }
  }
  try {
    const result = await firstPartyApi.get<PrepaidBalance>(
      '/api/oauth/organizations/:orgUUID/prepaid/credits',
      { auth: 'teleport-org', timeout: 5000 },
    )
    if (!result.ok) {
      throw new Error(`prepaid/credits unavailable: ${result.reason}`)
    }
    logFeatureOk('api_prepaid_balance_fetch')
    return result.data
  } catch (error) {
    if (isExpectedFailure(error)) {
      logForDebugging(`prepaid balance fetch failed: ${errorMessage(error)}`, { level: 'error' })
    } else {
      logError(error)
    }
    logFeatureBad('api_prepaid_balance_fetch', 'request_failed')
    return null
  }
}

function buildMockBundles(tiers: [number, number][]): PrepaidBundle[] {
  return tiers.map(([amount, discountPercent], index) => {
    const discount = Math.round((amount * discountPercent) / 100)
    return {
      id: `mock-${index}`,
      credit_minor_units: amount,
      price_minor_units: amount - discount,
      discount_minor_units: discount,
      local_credit_minor_units: amount,
      local_price_minor_units: amount - discount,
    }
  })
}

export async function getAvailableBundles(): Promise<PrepaidBundles | null> {
  const mock = getMockExtraUsage()
  if (mock) {
    logFeatureOk('api_bundles_fetch')
    return {
      bundles: MOCK_BUNDLES[mock.bundlePreset ?? 'default'],
      bundle_paid_this_month_minor_units: 0,
      bundle_monthly_cap_minor_units: null,
      purchases_reset_at: new Date().toISOString(),
      currency: mock.currency,
      stripe_product_id: 'prod_mock',
    }
  }
  try {
    const result = await firstPartyApi.get<PrepaidBundles>(
      '/api/oauth/organizations/:orgUUID/prepaid/bundles',
      { auth: 'teleport-org', timeout: 5000 },
    )
    if (!result.ok) {
      throw new Error(`prepaid/bundles unavailable: ${result.reason}`)
    }
    logFeatureOk('api_bundles_fetch')
    return result.data
  } catch (error) {
    if (isAxiosError(error) && error.response?.status === 404) {
      logFeatureOk('api_bundles_fetch')
      return null
    }
    if (isExpectedFailure(error)) {
      logForDebugging(`getAvailableBundles failed: ${errorMessage(error)}`, {
        level: 'error',
      })
    } else {
      logError(error)
    }
    logFeatureSad('api_bundles_fetch', 'request_failed')
    return null
  }
}

export async function fetchPaymentMethod(): Promise<PaymentMethod | null> {
  return withFeatureHealth('api_payment_method_fetch', async () => {
    const mock = getMockExtraUsage()
    if (mock) return mock.paymentMethod
    const result = await firstPartyApi.get<PaymentMethod | null>(
      '/api/oauth/organizations/:orgUUID/payment_method',
      { auth: 'teleport-org', timeout: 5000 },
    )
    if (!result.ok) {
      throw new Error(`payment_method unavailable: ${result.reason}`)
    }
    return result.data ?? null
  })
}

export async function purchaseCredits(
  input: PurchaseInput,
): Promise<PurchaseResult> {
  return withFeatureHealth('api_credits_purchase', async () => {
    const mock = getMockExtraUsage()
    if (mock) {
      await sleep(500)
      if (mock.purchaseOutcome === '3ds') {
        return {
          payment_status: 'requires_action',
          payment_intent_client_secret: 'pi_mock_secret',
        }
      }
      if (mock.purchaseOutcome === 'poll') {
        mock.pollCount = 0
        return {
          payment_status: 'pending_invoice',
          purchase_id: 'mock-purchase-id',
        }
      }
      mock.balanceCents +=
        input.kind === 'bundle'
          ? input.bundle.credit_minor_units
          : input.amountCents
      return { payment_status: 'success' }
    }
    const body =
      input.kind === 'bundle'
        ? {
            amount: input.bundle.credit_minor_units,
            bundle_id: input.bundle.id,
            expected_price_minor_units: input.bundle.price_minor_units,
          }
        : { amount: input.amountCents }
    const result = await firstPartyApi.post<PurchaseResult>(
      '/api/oauth/organizations/:orgUUID/contracts/prepaid/credits',
      body,
      { auth: 'teleport-org', timeout: 30000 },
    )
    if (!result.ok) {
      throw new Error(
        `prepaid/credits purchase unavailable: ${result.reason}`,
      )
    }
    return result.data
  })
}

export async function previewTax(
  amountCents: number,
  currency: string,
  productId: string | undefined,
): Promise<TaxPreview | null> {
  const mock = getMockExtraUsage()
  if (mock) {
    if (mock.taxBps === undefined) {
      logFeatureSad('api_purchase_tax_preview', 'no_rate')
      return null
    }
    await sleep(200)
    logFeatureOk('api_purchase_tax_preview')
    return {
      tax_minor_units: Math.round((amountCents * mock.taxBps) / 10000),
      tax_rate_pct: mock.taxBps / 100,
      tax_label: mock.taxLabel ?? null,
    }
  }
  if (!productId) {
    logFeatureSad('api_purchase_tax_preview', 'no_product_id')
    return null
  }
  try {
    const result = await firstPartyApi.post<{
      tax_rate?: number | null
      tax_label?: string | null
    }>(
      '/api/oauth/organizations/:orgUUID/billing/tax_rate',
      { product_id: productId, price: amountCents, currency },
      { auth: 'teleport-org', timeout: 5000 },
    )
    if (!result.ok) {
      throw new Error(`billing/tax_rate unavailable: ${result.reason}`)
    }
    const rate = result.data.tax_rate
    if (rate == null) {
      logFeatureSad('api_purchase_tax_preview', 'no_rate')
      return null
    }
    logFeatureOk('api_purchase_tax_preview')
    return {
      tax_minor_units: Math.round((amountCents * rate) / 100),
      tax_rate_pct: rate,
      tax_label: result.data.tax_label ?? null,
    }
  } catch (error) {
    logForDebugging(`tax_rate preview unavailable: ${error}`)
    logFeatureBad('api_purchase_tax_preview', 'request_failed')
    return null
  }
}

export async function fetchPurchaseStatus(
  purchaseId: string,
): Promise<PurchaseStatus> {
  const mock = getMockExtraUsage()
  if (mock) {
    mock.pollCount = (mock.pollCount ?? 0) + 1
    const status = mock.pollCount >= 2 ? 'paid' : 'pending'
    return {
      purchase_id: purchaseId,
      status,
      stripe_payment_intent_client_secret: null,
    }
  }
  const result = await firstPartyApi.get<PurchaseStatus>(
    `/api/oauth/organizations/:orgUUID/prepaid/commits/${purchaseId}`,
    { auth: 'teleport-org' },
  )
  if (!result.ok) {
    throw new Error(`prepaid/commits status unavailable: ${result.reason}`)
  }
  return result.data
}
